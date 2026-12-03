import { access, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

import { sessionsDb } from '@/modules/database/index.js';
import { antigravityDesktopHome } from '@/modules/providers/list/antigravity/antigravity-settings.service.js';
import { antigravitySessionStore } from '@/modules/providers/list/antigravity/antigravity-sessions.provider.js';
import { AppError, readObjectRecord, readOptionalString } from '@/shared/index.js';
import type {
  AntigravitySwarmMember,
  AntigravitySwarmMemberMessage,
  AntigravitySwarmMemberStatus,
  AntigravitySwarmOverview,
  AntigravitySwarmPost,
  AntigravitySwarmQueryResult,
  AntigravitySwarmSnapshot,
} from '@/shared/index.js';

const CONVERSATION_ID_RE = /^[A-Za-z0-9_-]{4,128}$/;
const MAX_BOARD_BYTES = 2 * 1024 * 1024;
const MAX_MEMBERS_BYTES = 512 * 1024;
const MAX_TRANSCRIPT_BYTES = 1 * 1024 * 1024;
const MAX_VIEW_BYTES = 64 * 1024;
const MAX_POSTS_RETURNED = 300;
const MAX_MEMBER_MESSAGES = 80;

type SwarmRoot = {
  source: 'sdk' | 'desktop';
  brainRoot: string;
  swarmDir: string;
};

type RawMemberEntry = {
  conversation_id?: string;
  model?: string;
  role?: string;
  wake_mode?: string;
  wait_since?: number;
  last_read_seq?: number;
  killed?: boolean;
  channels?: string[];
};

type TranscriptSummary = {
  status: AntigravitySwarmMemberStatus;
  stepCount: number;
  lastActivity?: string;
  lastError?: string;
};

function isSafeConversationId(value: string | undefined | null): value is string {
  return typeof value === 'string' && CONVERSATION_ID_RE.test(value);
}

async function fileExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function readBoundedText(filePath: string, maxBytes: number): Promise<string | null> {
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size > maxBytes) return null;
    return await readFile(filePath, 'utf8');
  } catch {
    return null;
  }
}

/** Checks whether a Codey SDK Antigravity session already has a native swarm directory on disk. */
export async function hasAntigravitySdkSwarm(stateDir: string, sdkConversationId: string): Promise<boolean> {
  if (!isSafeConversationId(sdkConversationId)) return false;
  const swarmDir = path.join(stateDir, 'app', 'brain', sdkConversationId, '.system_generated', 'swarm');
  return (await fileExists(path.join(swarmDir, 'members.json')))
    || (await fileExists(path.join(swarmDir, 'board.jsonl')));
}

/** Extracts `@name`, `@all`, and `@#channel` mentions from a board post. */
export function extractSwarmMentions(text: string): string[] {
  const mentions: string[] = [];
  const seen = new Set<string>();
  const re = /(?:^|[^A-Za-z0-9_.-])@(#?[A-Za-z0-9][A-Za-z0-9_-]*)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const token = match[1].toLowerCase();
    if (!seen.has(token)) {
      seen.add(token);
      mentions.push(token);
    }
  }
  return mentions;
}

function summarizeTranscript(raw: string | null, rawMember: RawMemberEntry): TranscriptSummary {
  if (rawMember.killed) {
    return { status: 'killed', stepCount: 0 };
  }
  if (!raw) {
    const wakeMode = readOptionalString(rawMember.wake_mode) ?? '';
    return {
      status: wakeMode === 'stopped' ? 'stopped' : 'waiting',
      stepCount: 0,
    };
  }

  const lines = raw.split('\n').filter(line => line.trim().length > 0);
  let stepCount = 0;
  let lastStep: Record<string, unknown> | null = null;
  let lastActivity: string | undefined;
  let lastError: string | undefined;

  for (const line of lines) {
    try {
      const parsed = readObjectRecord(JSON.parse(line));
      if (!parsed) continue;
      stepCount += 1;
      lastStep = parsed;
      const type = readOptionalString(parsed.type) ?? '';
      const status = readOptionalString(parsed.status) ?? '';
      const content = readOptionalString(parsed.content) ?? '';
      const toolCalls = Array.isArray(parsed.tool_calls) ? parsed.tool_calls : [];

      if (status === 'ERROR' || type === 'ERROR_MESSAGE') {
        lastError = content.slice(0, 200) || 'Step failed';
      } else if (type === 'PLANNER_RESPONSE') {
        if (toolCalls.length > 0) {
          const names = toolCalls
            .map(entry => readOptionalString(readObjectRecord(entry)?.name))
            .filter((name): name is string => Boolean(name));
          if (names.length > 0) {
            lastActivity = `Running ${names.join(', ')}`;
          }
        } else if (content.trim()) {
          lastActivity = content.replace(/\s+/g, ' ').trim().slice(0, 140);
        }
        if (status === 'DONE') {
          lastError = undefined;
        }
      }
    } catch {
      // Ignore malformed/partial trailing line while the writer is appending.
    }
  }

  if (!lastStep) {
    return { status: 'waiting', stepCount: 0 };
  }

  const lastType = readOptionalString(lastStep.type) ?? '';
  const lastStatus = readOptionalString(lastStep.status) ?? '';
  const lastToolCalls = Array.isArray(lastStep.tool_calls) ? lastStep.tool_calls : [];

  let derived: AntigravitySwarmMemberStatus = 'working';
  if (lastStatus === 'DONE' || lastStatus === 'ERROR' || lastStatus === 'CANCELED') {
    if (lastType === 'PLANNER_RESPONSE' && lastToolCalls.length === 0) {
      derived = 'waiting';
    } else if (lastType === 'ERROR_MESSAGE') {
      derived = 'waiting';
    } else if (lastToolCalls.some(entry => readOptionalString(readObjectRecord(entry)?.name) === 'swarm_wait')) {
      derived = 'waiting';
    } else if (lastType === 'TOOL_RESPONSE' && readOptionalString(lastStep.tool_name) === 'swarm_wait') {
      derived = 'waiting';
    } else if (lastType === 'USER_INPUT') {
      derived = 'working';
    } else {
      // Fall back to wake_mode hint when the final step is a completed non-planner step.
      derived = rawMember.wake_mode === 'stopped' ? 'stopped' : 'waiting';
    }
  }

  return { status: derived, stepCount, lastActivity, lastError };
}

function parseMemberTranscriptMessages(raw: string | null): AntigravitySwarmMemberMessage[] {
  if (!raw) return [];
  const messages: AntigravitySwarmMemberMessage[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = readObjectRecord(JSON.parse(line));
      if (!parsed) continue;
      const stepIndex = Number(parsed.step_index ?? messages.length);
      const source = readOptionalString(parsed.source) ?? 'SYSTEM';
      const type = readOptionalString(parsed.type) ?? 'TEXT';
      const status = readOptionalString(parsed.status) ?? 'DONE';
      const createdAt = readOptionalString(parsed.created_at);
      const content = readOptionalString(parsed.content) ?? '';
      const rawToolCalls = Array.isArray(parsed.tool_calls) ? parsed.tool_calls : [];
      const toolNames = rawToolCalls
        .map(entry => readOptionalString(readObjectRecord(entry)?.name))
        .filter((name): name is string => Boolean(name));
      if (!content.trim() && toolNames.length === 0) continue;
      messages.push({
        stepIndex: Number.isFinite(stepIndex) ? stepIndex : messages.length,
        source,
        type,
        status,
        ...(createdAt ? { createdAt } : {}),
        content: content.slice(0, 4000),
        ...(toolNames.length > 0 ? { toolNames } : {}),
      });
    } catch {
      // Skip partial JSONL line.
    }
  }
  return messages.slice(-MAX_MEMBER_MESSAGES);
}

function parseOverview(raw: string | null): AntigravitySwarmOverview | null {
  if (!raw) return null;
  try {
    const parsed = readObjectRecord(JSON.parse(raw));
    if (!parsed) return null;
    const phaseRec = readObjectRecord(parsed.phase);
    const workstreams = Array.isArray(parsed.workstreams)
      ? parsed.workstreams
        .map(item => readObjectRecord(item))
        .filter((item): item is Record<string, unknown> => Boolean(item))
        .slice(0, 40)
        .map((item, idx) => ({
          id: readOptionalString(item.id) ?? `ws-${idx}`,
          title: readOptionalString(item.title) ?? 'Workstream',
          owners: Array.isArray(item.owners)
            ? item.owners.filter((owner): owner is string => typeof owner === 'string').slice(0, 12)
            : undefined,
          state: readOptionalString(item.state) ?? 'active',
          note: readOptionalString(item.note)?.slice(0, 400),
        }))
      : undefined;
    const attention = Array.isArray(parsed.attention)
      ? parsed.attention
        .map(item => readObjectRecord(item))
        .filter((item): item is Record<string, unknown> => Boolean(item))
        .slice(0, 20)
        .map((item, idx) => ({
          id: readOptionalString(item.id) ?? `att-${idx}`,
          kind: readOptionalString(item.kind) ?? 'fyi',
          severity: readOptionalString(item.severity) ?? 'low',
          title: readOptionalString(item.title) ?? '',
          why: readOptionalString(item.why)?.slice(0, 400),
        }))
        .filter(item => Boolean(item.title))
      : undefined;
    const headline = readOptionalString(parsed.headline)?.slice(0, 400);
    const phaseLabel = readOptionalString(phaseRec?.label);
    if (!headline && !phaseLabel && !workstreams?.length && !attention?.length) return null;
    return {
      ...(headline ? { headline } : {}),
      ...(phaseLabel
        ? {
            phase: {
              label: phaseLabel,
              ...(typeof phaseRec?.index === 'number' ? { index: phaseRec.index } : {}),
              ...(typeof phaseRec?.total === 'number' ? { total: phaseRec.total } : {}),
            },
          }
        : {}),
      ...(workstreams?.length ? { workstreams } : {}),
      ...(attention?.length ? { attention } : {}),
    };
  } catch {
    return null;
  }
}

async function readSwarmFromRoot(root: SwarmRoot): Promise<{
  snapshot: AntigravitySwarmSnapshot;
  memberConversationIds: Map<string, string>;
} | null> {
  const membersRaw = await readBoundedText(path.join(root.swarmDir, 'members.json'), MAX_MEMBERS_BYTES);
  const boardRaw = await readBoundedText(path.join(root.swarmDir, 'board.jsonl'), MAX_BOARD_BYTES);
  if (!membersRaw && !boardRaw) return null;

  let title = '';
  const rawMembers = new Map<string, RawMemberEntry>();
  if (membersRaw) {
    try {
      const parsed = readObjectRecord(JSON.parse(membersRaw));
      title = readOptionalString(parsed?.title) ?? '';
      const membersObj = readObjectRecord(parsed?.members);
      if (membersObj) {
        for (const [name, entry] of Object.entries(membersObj)) {
          const rec = readObjectRecord(entry);
          if (!rec) continue;
          rawMembers.set(name, {
            conversation_id: readOptionalString(rec.conversation_id),
            model: readOptionalString(rec.model),
            role: readOptionalString(rec.role),
            wake_mode: readOptionalString(rec.wake_mode),
            wait_since: typeof rec.wait_since === 'number' ? rec.wait_since : undefined,
            last_read_seq: typeof rec.last_read_seq === 'number' ? rec.last_read_seq : undefined,
            killed: rec.killed === true,
            channels: Array.isArray(rec.channels)
              ? rec.channels.filter((ch): ch is string => typeof ch === 'string')
              : undefined,
          });
        }
      }
    } catch {
      // Ignore malformed members.json mid-write.
    }
  }

  const allPosts: AntigravitySwarmPost[] = [];
  const channelSet = new Set<string>();
  let boardHead = 0;
  if (boardRaw) {
    for (const line of boardRaw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed = readObjectRecord(JSON.parse(line));
        if (!parsed) continue;
        const seq = Number(parsed.seq ?? allPosts.length + 1);
        if (Number.isFinite(seq) && seq > boardHead) boardHead = seq;
        const agent = readOptionalString(parsed.agent) ?? 'unknown';
        const text = readOptionalString(parsed.text) ?? '';
        const time = readOptionalString(parsed.time) ?? '';
        const kind = readOptionalString(parsed.kind);
        const channel = readOptionalString(parsed.channel);
        if (channel) channelSet.add(channel);
        allPosts.push({
          seq: Number.isFinite(seq) ? seq : allPosts.length + 1,
          agent,
          text,
          time,
          ...(kind ? { kind } : {}),
          ...(channel ? { channel } : {}),
          mentions: extractSwarmMentions(text),
        });
      } catch {
        // Ignore partial trailing JSONL line.
      }
    }
  }

  const members: AntigravitySwarmMember[] = [];
  const memberConversationIds = new Map<string, string>();
  for (const [name, entry] of rawMembers) {
    const convId = entry.conversation_id;
    let transcriptRaw: string | null = null;
    if (isSafeConversationId(convId)) {
      memberConversationIds.set(name, convId);
      const transcriptFile = path.join(root.brainRoot, convId, '.system_generated', 'logs', 'transcript.jsonl');
      transcriptRaw = await readBoundedText(transcriptFile, MAX_TRANSCRIPT_BYTES);
    }
    const summary = summarizeTranscript(transcriptRaw, entry);
    const lastReadSeq = typeof entry.last_read_seq === 'number' && Number.isFinite(entry.last_read_seq)
      ? entry.last_read_seq
      : 0;
    members.push({
      name,
      role: entry.role || (name === 'coordinator' ? 'coordinator' : 'worker'),
      model: entry.model || '',
      status: summary.status,
      wakeMode: entry.wake_mode || 'mentions',
      lastReadSeq,
      unreadCount: Math.max(0, boardHead - lastReadSeq),
      killed: entry.killed === true,
      stepCount: summary.stepCount,
      ...(summary.lastActivity ? { lastActivity: summary.lastActivity } : {}),
      ...(summary.lastError ? { lastError: summary.lastError } : {}),
      ...(entry.channels?.length ? { channels: entry.channels } : {}),
    });
  }

  // Coordinator first, then active workers, then waiting/stopped, then killed.
  const statusRank: Record<AntigravitySwarmMemberStatus, number> = {
    working: 0,
    waiting: 1,
    stopped: 2,
    killed: 3,
  };
  members.sort((a, b) => {
    if (a.role === 'coordinator' && b.role !== 'coordinator') return -1;
    if (b.role === 'coordinator' && a.role !== 'coordinator') return 1;
    const rankDiff = statusRank[a.status] - statusRank[b.status];
    if (rankDiff !== 0) return rankDiff;
    return a.name.localeCompare(b.name);
  });

  const viewRaw = await readBoundedText(path.join(root.swarmDir, 'view.json'), MAX_VIEW_BYTES);
  const overview = parseOverview(viewRaw);

  return {
    snapshot: {
      title,
      source: root.source,
      boardHead,
      channels: channelSet.size > 0 ? ['main', ...[...channelSet].filter(ch => ch !== 'main').sort()] : [],
      members,
      posts: allPosts.slice(-MAX_POSTS_RETURNED),
      ...(overview ? { overview } : {}),
    },
    memberConversationIds,
  };
}

type SwarmServiceDependencies = {
  getSession(id: string): { provider: string; provider_session_id: string | null } | null | undefined;
  readSdkMeta(nativeId: string): Promise<{ sdkConversationId?: string } | null>;
  sdkSessionDir(nativeId: string): string;
  desktopHome(): string;
};

/**
 * Reads live Antigravity native swarm state (`members.json`, `board.jsonl`,
 * member transcripts, and optional `view.json`) for both Codey SDK sessions
 * and observed Antigravity Desktop sessions.
 */
export function createAntigravitySwarmService(dependencies: SwarmServiceDependencies = {
  getSession: (id) => sessionsDb.getSessionById(id),
  readSdkMeta: (nativeId) => antigravitySessionStore.read(nativeId),
  sdkSessionDir: (nativeId) => antigravitySessionStore.directory(nativeId),
  desktopHome: () => antigravityDesktopHome(),
}) {
  async function resolveSwarmRoot(sessionId: string): Promise<SwarmRoot | null> {
    const row = dependencies.getSession(sessionId);
    if (!row) {
      throw new AppError('The requested Codey session was not found.', {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }
    if (row.provider !== 'antigravity') {
      throw new AppError('/swarm is only available for Google Antigravity sessions.', {
        code: 'SWARM_PROVIDER_UNSUPPORTED',
        statusCode: 400,
      });
    }
    const nativeId = row.provider_session_id;
    if (!isSafeConversationId(nativeId)) return null;

    const meta = await dependencies.readSdkMeta(nativeId);
    const sdkConvId = isSafeConversationId(meta?.sdkConversationId) ? meta.sdkConversationId : nativeId;
    const sdkBrainRoot = path.join(dependencies.sdkSessionDir(nativeId), 'sdk', 'app', 'brain');
    const sdkSwarmDir = path.join(sdkBrainRoot, sdkConvId, '.system_generated', 'swarm');
    if (await fileExists(path.join(sdkSwarmDir, 'members.json')) || await fileExists(path.join(sdkSwarmDir, 'board.jsonl'))) {
      return { source: 'sdk', brainRoot: sdkBrainRoot, swarmDir: sdkSwarmDir };
    }

    const desktopBrainRoot = path.join(dependencies.desktopHome(), 'brain');
    const desktopSwarmDir = path.join(desktopBrainRoot, nativeId, '.system_generated', 'swarm');
    if (await fileExists(path.join(desktopSwarmDir, 'members.json')) || await fileExists(path.join(desktopSwarmDir, 'board.jsonl'))) {
      return { source: 'desktop', brainRoot: desktopBrainRoot, swarmDir: desktopSwarmDir };
    }

    return null;
  }

  return {
    async query(sessionId: string | null, memberName?: string): Promise<AntigravitySwarmQueryResult> {
      if (!sessionId) return { swarm: null };
      const root = await resolveSwarmRoot(sessionId);
      if (!root) return { swarm: null };
      const loaded = await readSwarmFromRoot(root);
      if (!loaded) return { swarm: null };

      if (!memberName) {
        return { swarm: loaded.snapshot };
      }

      const convId = loaded.memberConversationIds.get(memberName);
      if (!convId || !isSafeConversationId(convId)) {
        return { swarm: loaded.snapshot, memberName, memberMessages: [] };
      }

      const transcriptFile = path.join(root.brainRoot, convId, '.system_generated', 'logs', 'transcript.jsonl');
      const raw = await readBoundedText(transcriptFile, MAX_TRANSCRIPT_BYTES);
      return {
        swarm: loaded.snapshot,
        memberName,
        memberMessages: parseMemberTranscriptMessages(raw),
      };
    },
  };
}

export const antigravitySwarmService = createAntigravitySwarmService();

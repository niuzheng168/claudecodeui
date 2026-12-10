import { randomUUID } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { appendFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { memoryArchiveDb, sessionsDb } from '@/modules/database/index.js';
import {
  antigravityDesktopClient,
  type AntigravityDesktopClient,
} from '@/modules/providers/list/antigravity/antigravity-desktop.client.js';
import {
  desktopTranscriptPath,
  extractConversationIdFromDesktopTranscript,
  hasDesktopConversation,
  isDesktopTranscriptPath,
  listDesktopConversations,
  readDesktopConversationSummary,
  readDesktopTranscriptMessages,
  type DesktopConversationSummary,
} from '@/modules/providers/list/antigravity/antigravity-desktop-store.service.js';
import {
  antigravityDesktopHome,
  antigravityDesktopProjectsDir,
  antigravityHome,
} from '@/modules/providers/list/antigravity/antigravity-settings.service.js';
import {
  attachAntigravitySubagents,
  isAntigravityConversationId,
  readAntigravitySubagent,
  readBrainTranscriptRows,
  readInvokingTrajectory,
} from '@/modules/providers/list/antigravity/antigravity-subagents.service.js';
import { readAntigravityTokenUsage } from '@/modules/providers/list/antigravity/antigravity-usage.service.js';
import { applyDiscoveredSessionParent } from '@/modules/providers/services/session-lineage.service.js';
import {
  normalizeSessionName, pageSubagentTranscript, prepareTranscriptMessages, readObjectRecord, sliceTailPage,
} from '@/shared/index.js';
import type {
  FetchHistoryOptions, FetchHistoryResult, IProviderSessions, IProviderSessionSynchronizer,
  NormalizedMessage, SubagentTranscript, SubagentTranscriptPageRequest,
} from '@/shared/index.js';

export type SessionMetadata = {
  id: string;
  projectPath: string;
  title: string;
  createdAt: string;
  model: string;
  sdkConversationId?: string;
  forkedFromNativeId?: string;
  detachedFromDesktopId?: string;
};

const SESSION_ID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;

const directory = (id: string): string => {
  if (!SESSION_ID.test(id)) throw new Error('Invalid Antigravity conversation ID.');
  return path.join(antigravityHome(), 'sessions', id);
};

/** Runtime and history adapters share the journal beside the SDK's native state. */
export const antigravitySessionStore = {
  directory,
  transcript: (id: string) => path.join(directory(id), 'messages.jsonl'),
  async read(id: string): Promise<SessionMetadata | null> {
    try {
      const value = JSON.parse(await readFile(path.join(directory(id), 'metadata.json'), 'utf8')) as SessionMetadata;
      if (value.id !== id || !path.isAbsolute(value.projectPath)) throw new Error('Invalid Antigravity session metadata.');
      if (value.sdkConversationId !== undefined && (typeof value.sdkConversationId !== 'string' || !SESSION_ID.test(value.sdkConversationId))) {
        throw new Error('Invalid Antigravity session metadata.');
      }
      if (value.forkedFromNativeId !== undefined && (typeof value.forkedFromNativeId !== 'string' || !SESSION_ID.test(value.forkedFromNativeId))) {
        throw new Error('Invalid Antigravity session metadata.');
      }
      if (value.detachedFromDesktopId !== undefined && (typeof value.detachedFromDesktopId !== 'string' || !SESSION_ID.test(value.detachedFromDesktopId))) {
        throw new Error('Invalid Antigravity session metadata.');
      }
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  },
  async create(metadata: SessionMetadata): Promise<void> {
    const root = directory(metadata.id);
    await mkdir(root, { recursive: true, mode: 0o700 });
    await writeFile(path.join(root, 'metadata.json'), JSON.stringify(metadata) + '\n', { mode: 0o600, flag: 'wx' });
    await writeFile(this.transcript(metadata.id), '', { mode: 0o600, flag: 'wx' });
  },
  async append(id: string, message: NormalizedMessage): Promise<void> {
    await appendFile(this.transcript(id), JSON.stringify(message) + '\n', { mode: 0o600 });
  },
  async setModel(id: string, model: string): Promise<void> {
    const metadata = await this.read(id);
    if (!metadata || metadata.model === model) return;
    const target = path.join(directory(id), 'metadata.json');
    const temporary = `${target}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify({ ...metadata, model }) + '\n', { mode: 0o600 });
    await rename(temporary, target);
  },
  async setTitle(id: string, title: string): Promise<void> {
    const metadata = await this.read(id);
    if (!metadata || metadata.title === title) return;
    const target = path.join(directory(id), 'metadata.json');
    const temporary = `${target}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify({ ...metadata, title }) + '\n', { mode: 0o600 });
    await rename(temporary, target);
  },
  async messages(id: string): Promise<NormalizedMessage[]> {
    let content: string;
    try { content = await readFile(this.transcript(id), 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const messages: NormalizedMessage[] = [];
    let start = 0;
    while (start < content.length) {
      const nl = content.indexOf('\n', start);
      const end = nl === -1 ? content.length : nl;
      const line = end > start && content.charCodeAt(end - 1) === 13
        ? content.slice(start, end - 1)
        : content.slice(start, end);
      start = nl === -1 ? content.length : nl + 1;
      if (!line) continue;
      try {
        const value = readObjectRecord(JSON.parse(line));
        if (value?.provider === 'antigravity' && typeof value.id === 'string' && typeof value.kind === 'string') {
          messages.push(value as NormalizedMessage);
        }
      } catch {
        // A crash can leave one partial final append.
      }
    }
    return messages;
  },
};

/**
 * Resolves the stat-validated transcript file (`messages.jsonl` for SDK sessions
 * or `transcript_full.jsonl` for Desktop sessions) so `sessionHistoryCache` and
 * `sessionHistorySnapshots` can cache Antigravity histories like Claude/Codex.
 */
export async function resolveAntigravityTranscriptPath(
  providerSessionId: string,
  recordedPath?: string | null,
): Promise<string | null> {
  if (recordedPath) return recordedPath;
  if (!SESSION_ID.test(providerSessionId)) return null;
  const sdkTranscript = antigravitySessionStore.transcript(providerSessionId);
  if (await stat(sdkTranscript).then(() => true, () => false)) {
    return sdkTranscript;
  }
  const desktopTranscript = desktopTranscriptPath(providerSessionId);
  if (await stat(desktopTranscript).then(() => true, () => false)) {
    return desktopTranscript;
  }
  return null;
}

/**
 * Returns whether an Antigravity transcript message can serve as a fork point.
 * User prompts, non-empty assistant replies, and compaction summaries map cleanly
 * to trajectory steps; internal tool/thinking/error rows do not carry fork controls.
 */
function isAntigravityForkAnchorable(message: NormalizedMessage): boolean {
  if (message.kind !== 'text' || typeof message.id !== 'string' || !message.id) return false;
  if (message.role === 'user') return true;
  if (message.role === 'assistant') {
    return Boolean(message.isCompactSummary) || String(message.content ?? '').trim().length > 0;
  }
  return false;
}

/**
 * Attaches standalone `tool_result` rows onto their matching `tool_use` rows,
 * ensures anchorable messages carry `forkAnchorId`, and runs the shared transcript
 * pass (`prepareTranscriptMessages`) so Antigravity pages never double-count tool
 * calls/results, never split a call from its result across page boundaries, and cap
 * oversized tool outputs.
 */
function attachToolResultsAndPrepare(messages: NormalizedMessage[]): NormalizedMessage[] {
  const toolResultById = new Map<string, NormalizedMessage>();
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    if (message.kind === 'tool_result' && message.toolId) {
      toolResultById.set(message.toolId, message);
    }
  }
  const attached: NormalizedMessage[] = new Array(messages.length);
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    if (message.kind === 'tool_use' && message.toolId && !message.toolResult) {
      const result = toolResultById.get(message.toolId);
      if (result) {
        const rawContent = result.content ?? result.toolResult?.content;
        attached[i] = {
          ...message,
          toolResult: {
            content: typeof rawContent === 'string'
              ? rawContent
              : rawContent == null ? '' : JSON.stringify(rawContent),
            isError: Boolean(result.isError ?? result.toolResult?.isError),
            ...(result.toolResult?.toolUseResult !== undefined
              ? { toolUseResult: result.toolResult.toolUseResult }
              : {}),
          },
        };
        continue;
      }
    }
    const forkAnchorId = message.forkAnchorId ?? (isAntigravityForkAnchorable(message) ? message.id : undefined);
    attached[i] = forkAnchorId && forkAnchorId !== message.forkAnchorId
      ? { ...message, forkAnchorId }
      : { ...message };
  }
  return prepareTranscriptMessages(attached);
}

/**
 * Synchronizes one Antigravity Desktop conversation summary into Codey's
 * `sessions` table, preserving explicit Codey user renames and carrying
 * Desktop's archive/unarchive transitions into Codey.
 */
function upsertDesktopConversation(
  summary: DesktopConversationSummary,
): { sessionId: string; changed: boolean; archivedChanged?: boolean } | null {
  if (sessionsDb.isProviderSessionSuperseded(summary.id, 'antigravity')) {
    return null;
  }
  const existing = sessionsDb.getSessionByProviderSessionId(summary.id)
    ?? sessionsDb.getSessionById(summary.id);
  if (existing?.is_ephemeral) {
    return null;
  }

  // Never clobber a Codey-owned SDK session if one shares the same ID.
  if (existing?.jsonl_path && !isDesktopTranscriptPath(existing.jsonl_path)) {
    return null;
  }

  const desiredName = existing?.custom_name_source === 'user'
    ? (existing.custom_name ?? normalizeSessionName(summary.title, 'Antigravity Session'))
    : normalizeSessionName(summary.title, existing?.custom_name || 'Antigravity Session');

  // Record native archive state in memoryArchiveDb when enabled, matching Claude Desktop sync.
  if (process.env.CODEY_PORTAL_CLIENT_MODULE && memoryArchiveDb.started()) {
    memoryArchiveDb.observeNative(
      'antigravity', summary.id, summary.archived, !existing, undefined, summary.updatedAt, false,
    );
  }

  // If the session is already indexed with identical metadata, only reconcile archive drift.
  if (existing
    && existing.updated_at === summary.updatedAt
    && existing.custom_name === desiredName
    && existing.jsonl_path === summary.transcriptPath
    && existing.project_path === summary.projectPath) {
    const existingArchived = Boolean(existing.isArchived);
    if (existingArchived !== summary.archived) {
      sessionsDb.updateSessionIsArchived(existing.session_id, summary.archived);
      return { sessionId: existing.session_id, changed: !summary.archived, archivedChanged: summary.archived };
    }
    return { sessionId: existing.session_id, changed: false };
  }

  const appSessionId = sessionsDb.createSession(
    summary.id,
    'antigravity',
    summary.projectPath,
    desiredName,
    summary.createdAt,
    summary.updatedAt,
    summary.transcriptPath,
  );

  // `createSession` inserts active (isArchived=0) or reactivates on newer updated_at;
  // synchronize Desktop's authoritative archived flag immediately afterwards.
  const afterRow = sessionsDb.getSessionById(appSessionId);
  const currentArchived = Boolean(afterRow?.isArchived);
  let archivedChanged: boolean | undefined;
  if (currentArchived !== summary.archived) {
    sessionsDb.updateSessionIsArchived(appSessionId, summary.archived);
    archivedChanged = summary.archived;
  }

  return { sessionId: appSessionId, changed: true, archivedChanged };
}

let desktopSyncInFlight: Promise<{ known: Set<string>; changed: string[]; archived: string[] }> | null = null;

/**
 * Polls Antigravity Desktop conversations (both `conversation_summaries.db` and
 * the running `ConversationService`) and reconciles metadata, titles, and
 * archive status into Codey's database.
 */
export async function synchronizeAntigravityDesktopSessions(options: {
  desktopHome?: string;
  projectsDir?: string;
  client?: AntigravityDesktopClient;
} = {}): Promise<{ known: Set<string>; changed: string[]; archived: string[] }> {
  const isDefault = !options.desktopHome && !options.projectsDir && !options.client;
  if (isDefault && desktopSyncInFlight) return desktopSyncInFlight;

  const run = async () => {
    const known = new Set<string>();
    const changed: string[] = [];
    const archived: string[] = [];
    const summaries = await listDesktopConversations(options);
    for (const summary of summaries) {
      known.add(summary.id);
      const result = upsertDesktopConversation(summary);
      if (!result) continue;
      if (result.archivedChanged === true) {
        archived.push(result.sessionId);
      } else if (result.changed || result.archivedChanged === false) {
        changed.push(result.sessionId);
      }
    }
    return { known, changed, archived };
  };

  if (!isDefault) return run();
  desktopSyncInFlight = run().finally(() => { desktopSyncInFlight = null; });
  return desktopSyncInFlight;
}

/**
 * Turns `invoke_subagent` calls into subagent cards before the transcript
 * pass. A trajectory that cannot be read leaves the calls as plain tool rows
 * rather than failing the history read.
 */
async function attachSubagentsSafely(
  messages: NormalizedMessage[],
  brain: { brainRoot: string; conversationId: string },
): Promise<void> {
  try {
    await attachAntigravitySubagents(messages, brain);
  } catch (error) {
    console.warn('[Antigravity] Could not read the agents a conversation invoked:', error instanceof Error ? error.message : String(error));
  }
}

/** Registry history facet; IDs remain stable across live updates and page reloads. */
export class AntigravitySessionsProvider implements IProviderSessions {
  constructor(private readonly desktopClient: AntigravityDesktopClient = antigravityDesktopClient) {}

  async deletePersistedSession(providerSessionId: string): Promise<boolean> {
    const root = directory(providerSessionId);
    const hasSdkDir = await stat(root).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    });
    if (hasSdkDir) {
      await rm(root, { recursive: true, force: true });
      return true;
    }

    // For a Desktop-owned conversation, delegate permanent deletion to the
    // documented ConversationService/DeleteConversation RPC rather than
    // removing SQLite files out from under language_server.
    if (await hasDesktopConversation(providerSessionId)) {
      return this.desktopClient.deleteConversation(providerSessionId);
    }
    return false;
  }

  normalizeMessage(raw: unknown, sessionId: string | null): NormalizedMessage[] {
    const value = readObjectRecord(raw);
    if (value?.provider !== 'antigravity' || typeof value.kind !== 'string' || typeof value.id !== 'string') return [];
    return [{ ...value, sessionId: sessionId ?? value.sessionId ?? '' } as NormalizedMessage];
  }

  async fetchHistory(sessionId: string, options: FetchHistoryOptions = {}): Promise<FetchHistoryResult> {
    const row = sessionsDb.getSessionById(sessionId);
    const nativeId = row?.provider_session_id ?? options.providerSessionId ?? sessionId;
    let metadata: SessionMetadata | null | undefined;
    const isDesktop = isDesktopTranscriptPath(row?.jsonl_path)
      || (!(metadata = await antigravitySessionStore.read(nativeId)) && await hasDesktopConversation(nativeId));

    if (isDesktop) {
      const transcript = row?.jsonl_path && isDesktopTranscriptPath(row.jsonl_path)
        ? row.jsonl_path
        : desktopTranscriptPath(nativeId);
      const parsed = await readDesktopTranscriptMessages(transcript, sessionId);
      const tokenUsage = await readAntigravityTokenUsage(nativeId, transcript, {
        model: row?.model ?? parsed.latestModel,
        precomputedNativeUsage: parsed.nativeUsage,
      }).catch(() => undefined);
      await attachSubagentsSafely(parsed.messages, { brainRoot: path.join(antigravityDesktopHome(), 'brain'), conversationId: nativeId });
      const messages = attachToolResultsAndPrepare(parsed.messages);
      const limit = options.limit === undefined ? 50 : options.limit;
      const offset = options.offset ?? 0;
      const { page, hasMore } = sliceTailPage(messages, limit, offset);
      return { messages: page, total: messages.length, hasMore, offset, limit, tokenUsage };
    }

    const [journal, resolvedMetadata] = await Promise.all([
      antigravitySessionStore.messages(nativeId),
      metadata !== undefined ? Promise.resolve(metadata) : antigravitySessionStore.read(nativeId),
    ]);
    const tokenUsage = await readAntigravityTokenUsage(nativeId, antigravitySessionStore.transcript(nativeId),
      { messages: journal, model: row?.model ?? resolvedMetadata?.model, sdkConversationId: resolvedMetadata?.sdkConversationId }).catch(() => undefined);
    const nonStatus: NormalizedMessage[] = [];
    for (let i = 0; i < journal.length; i += 1) {
      const message = journal[i];
      if (message.kind !== 'status') {
        nonStatus.push(message.sessionId === sessionId ? message : { ...message, sessionId });
      }
    }
    await attachSubagentsSafely(nonStatus, {
      brainRoot: path.join(directory(nativeId), 'sdk', 'app', 'brain'),
      conversationId: resolvedMetadata?.sdkConversationId ?? nativeId,
    });
    const messages = attachToolResultsAndPrepare(nonStatus);
    const limit = options.limit === undefined ? 50 : options.limit;
    const offset = options.offset ?? 0;
    const { page, hasMore } = sliceTailPage(messages, limit, offset);
    return { messages: page, total: messages.length, hasMore, offset, limit, tokenUsage };
  }

  /**
   * Reads one page of an agent `invoke_subagent` started — or one such an
   * agent started in turn — from its own trajectory. A Codey SDK session keeps
   * its agents' brains beside its own; Desktop keeps every conversation's in
   * one root, so there the agent must trace back to this conversation through
   * the conversations that invoked it.
   */
  async readSubagentTranscript(
    sessionId: string,
    agentId: string,
    page: SubagentTranscriptPageRequest,
  ): Promise<SubagentTranscript | null> {
    const row = sessionsDb.getSessionById(sessionId);
    if (!row || !isAntigravityConversationId(agentId)) return null;
    const nativeId = row.provider_session_id ?? sessionId;
    const metadata = isDesktopTranscriptPath(row.jsonl_path) ? null : await antigravitySessionStore.read(nativeId).catch(() => null);
    const isDesktop = !metadata;
    const brainRoot = isDesktop
      ? path.join(antigravityDesktopHome(), 'brain')
      : path.join(directory(nativeId), 'sdk', 'app', 'brain');
    const rootConversationId = metadata?.sdkConversationId ?? nativeId;
    if (agentId === rootConversationId) return null;

    // The agent's report, and the role it was listed under, are in the
    // trajectory of the conversation that invoked it.
    const agent = await readAntigravitySubagent(brainRoot, agentId);
    if (!agent) return null;
    let invoker = agent.invoker;
    if (isDesktop) {
      for (let depth = 0; invoker !== rootConversationId; depth += 1) {
        if (!invoker || depth >= 8) return null;
        invoker = (await readAntigravitySubagent(brainRoot, invoker))?.invoker;
      }
    }
    const invoking = agent.invoker ? await readBrainTranscriptRows(brainRoot, agent.invoker) : null;
    const listing = invoking ? readInvokingTrajectory(invoking.rows) : null;
    const reported = listing?.replies.has(agentId) ?? false;
    const status = reported && agent.status !== 'failed' ? 'completed' : agent.status;
    const description = listing?.roles.get(agentId) ?? agent.prompt?.split('\n', 1)[0]?.trim().slice(0, 80);

    return {
      agentId,
      status,
      ...pageSubagentTranscript(agent.activity, page),
      ...(agent.prompt ? { prompt: agent.prompt } : {}),
      ...(description ? { description } : {}),
      ...(agent.model ? { model: agent.model } : {}),
    };
  }
}

/**
 * Registry/watcher index both Codey-owned SDK journals and Antigravity Desktop
 * conversations (read-only on Desktop's `~/.gemini/antigravity` storage).
 */
export class AntigravitySessionSynchronizer implements IProviderSessionSynchronizer {
  constructor(
    private readonly desktopOptions: {
      desktopHome?: string;
      projectsDir?: string;
      client?: AntigravityDesktopClient;
    } = {},
  ) {}

  async synchronize(since?: Date): Promise<number> {
    let count = 0;

    // 1. Codey-owned SDK sessions under `~/.local/share/codey-antigravity/sessions`.
    let entries: Dirent[];
    try { entries = await readdir(path.join(antigravityHome(), 'sessions'), { withFileTypes: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      entries = [];
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !SESSION_ID.test(entry.name)) continue;
      const file = antigravitySessionStore.transcript(entry.name);
      try {
        if (since && (await stat(file)).mtime < since) continue;
        if (await this.synchronizeFile(file)) count++;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }

    // 2. Antigravity Desktop conversations under `~/.gemini/antigravity`.
    try {
      const desktop = await synchronizeAntigravityDesktopSessions(this.desktopOptions);
      count += desktop.changed.length;
    } catch (error) {
      console.warn('[Antigravity] Desktop session synchronization failed:', error instanceof Error ? error.message : String(error));
    }

    return count;
  }

  async synchronizeFile(file: string): Promise<string | null> {
    // Desktop `transcript_full.jsonl` update
    const desktopHome = this.desktopOptions.desktopHome ?? antigravityDesktopHome();
    const desktopId = extractConversationIdFromDesktopTranscript(file, desktopHome);
    if (desktopId) {
      const summary = await readDesktopConversationSummary(desktopId, {
        desktopHome,
        projectsDir: this.desktopOptions.projectsDir ?? antigravityDesktopProjectsDir(),
        client: this.desktopOptions.client ?? antigravityDesktopClient,
      });
      if (!summary) return null;
      const result = upsertDesktopConversation(summary);
      return result?.sessionId ?? null;
    }

    // Codey-owned SDK `messages.jsonl` update
    if (path.basename(file) !== 'messages.jsonl') return null;
    const id = path.basename(path.dirname(file));
    if (!SESSION_ID.test(id) || path.resolve(file) !== antigravitySessionStore.transcript(id)) return null;
    const metadata = await antigravitySessionStore.read(id);
    const info = await stat(file);
    if (!metadata || info.size === 0) return null;
    const appSessionId = sessionsDb.createSession(id, 'antigravity', metadata.projectPath, metadata.title,
      metadata.createdAt, info.mtime.toISOString(), file);
    await applyDiscoveredSessionParent(appSessionId, 'antigravity', id, metadata.forkedFromNativeId);
    return appSessionId;
  }
}

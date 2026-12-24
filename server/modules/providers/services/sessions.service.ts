import { randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';

import { getConnection, getDatabasePath, projectsDb, sessionDraftsDb, sessionPinsDb, sessionsDb, memoryArchiveDb } from '@/modules/database/index.js';
import { broadcastSessionUpserted, broadcastSessionsArchived, chatRunRegistry } from '@/modules/websocket/index.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { codexAppServer } from '@/modules/providers/list/codex/codex-app-server.client.js';
import { readCodexHistoryMode } from '@/modules/providers/list/codex/codex-thread-storage.repository.js';
import {
  antigravityDesktopClient,
  type AntigravityDesktopClient,
} from '@/modules/providers/list/antigravity/antigravity-desktop.client.js';
import {
  hasDesktopConversation,
  isDesktopTranscriptPath,
  listBusyAntigravityDesktopSessions,
  readDesktopConversationSummary,
} from '@/modules/providers/list/antigravity/antigravity-desktop-store.service.js';
import { materializeAntigravityDesktopSessionForSdk } from '@/modules/providers/list/antigravity/antigravity-fork.provider.js';
import {
  antigravitySessionStore,
  resolveAntigravityTranscriptPath,
} from '@/modules/providers/list/antigravity/antigravity-sessions.provider.js';
import { listForeignCopilotTurns } from '@/modules/providers/list/copilot/copilot-foreign-turns.service.js';
import { listBusyClaudeCliSessions } from '@/modules/providers/services/claude-cli-liveness.service.js';
import { readForeignClaudeBackgroundWork } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import { locateForeignSessionTranscript } from '@/modules/providers/list/claude/claude-session-owner.service.js';
import { codexThreadStatus } from '@/modules/providers/list/codex/codex-thread-status.service.js';
import { providerCapabilitiesService } from '@/modules/providers/services/provider-capabilities.service.js';
import { sessionHistoryCache } from '@/modules/providers/services/session-history-cache.service.js';
import { sessionHistorySnapshots } from '@/modules/providers/services/session-history-snapshots.service.js';
import { nativeHistoryPages } from '@/modules/providers/services/native-history-pages.service.js';
import type {
  BackgroundTaskOutput,
  BackgroundTaskSummary,
  ChildSessionSummary,
  ClearedContextSegment,
  FetchHistoryOptions,
  FetchHistoryResult,
  LLMProvider,
  NormalizedMessage,
  ScheduledTaskSummary,
  SubagentTranscript,
  SubagentTranscriptPageRequest,
  WorkflowAgentActivity,
} from '@/shared/index.js';
import { AppError, createNormalizedMessage, sliceTailPage } from '@/shared/index.js';

/**
 * One session the running-sessions poll reports as busy.
 *
 * A chat run in progress is listed as before. A session whose turn has ended
 * but whose background tasks are still outstanding, or which has tasks
 * scheduled to wake it later (`scheduled`), is listed with `background: true`
 * and `canInterrupt: false`: the composer stays usable (the runtime accepts a
 * new turn while the work runs) and there is no run to abort — a task is
 * stopped by id through `chat.stop-task` instead. `tasks` and `scheduled` ride
 * along on both kinds whenever the session has any.
 *
 * A turn driven outside CloudCLI — the Claude CLI in the Shell view, the
 * Codex app or a terminal `codex` through the local Codex daemon, or a
 * terminal the user opened themselves — is listed the same way, with
 * `canInterrupt: false` because there is no run here to abort, and a
 * `statusText` saying where the work is happening.
 */
type RunningSessionEntry = {
  sessionId: string;
  provider: LLMProvider;
  startedAt: number;
  lastSeq: number;
  background?: true;
  canInterrupt?: false;
  statusText?: string;
  tasks?: BackgroundTaskSummary[];
  /** Tasks the session scheduled for itself, which will start turns of their own. */
  scheduled?: ScheduledTaskSummary[];
  /** The session waits for its user to answer a question or permission prompt. */
  waitingForUser?: true;
  /** What it waits for, when CloudCLI holds the prompt: a question (AskUserQuestion) or anything else to allow. */
  waitingKind?: 'permission' | 'question';
};

type CreateAppSessionResult = {
  sessionId: string;
  provider: LLMProvider;
  projectPath: string;
  sessionName: string;
  parentSessionId: string | null;
};

type CreateSideChatResult = CreateAppSessionResult & {
  ephemeral: true;
  inheritedMessageCount: number;
  lastInheritedMessageId: string | null;
};

type DestroySideChatResult = {
  sessionId: string;
  destroyed: boolean;
  deletedFromDisk: boolean;
};

type DetachDesktopSessionResult = {
  sessionId: string;
  providerSessionId: string | null;
  desktopOwned: false;
  alreadyDetached: boolean;
};

type ArchivedSessionListItem = {
  sessionId: string;
  provider: LLMProvider;
  projectId: string | null;
  projectPath: string | null;
  projectDisplayName: string;
  sessionTitle: string;
  createdAt: string | null;
  updatedAt: string | null;
  lastActivity: string | null;
  isProjectArchived: boolean;
  parentSessionId: string | null;
  desktopOwned?: boolean;
};

type RecentSessionListItem = Pick<
  ArchivedSessionListItem,
  'sessionId' | 'provider' | 'projectId' | 'projectDisplayName' | 'sessionTitle' | 'lastActivity' | 'parentSessionId' | 'desktopOwned'
>;

type PinnedSessionListItem = RecentSessionListItem & {
  forkedFromSessionId: string | null;
  forkAncestors: ReturnType<typeof sessionsDb.getForkAncestors>;
};

type RecentSessionsPage = {
  conversations: RecentSessionListItem[];
  total: number;
  hasMore: boolean;
};

type SessionDetails = {
  /** Canonical app-facing session id (may differ from the looked-up id when a provider-native id was given). */
  sessionId: string;
  provider: LLMProvider;
  summary: string;
  createdAt: string | null;
  updatedAt: string | null;
  lastActivity: string | null;
  isArchived: boolean;
  parentSessionId: string | null;
  desktopOwned?: boolean;
  project: {
    projectId: string;
    path: string;
    fullPath: string;
    displayName: string;
    isStarred: boolean;
    isArchived: boolean;
  } | null;
};

const MAX_CLOUDCLI_SESSION_NAME_WORDS = 4;
const detachDesktopInFlight = new Map<string, Promise<DetachDesktopSessionResult>>();

function isAntigravityDesktopOwned(session: { provider: string; jsonl_path?: string | null }): boolean {
  return session.provider === 'antigravity' && isDesktopTranscriptPath(session.jsonl_path);
}

function buildCloudCliSessionName(initialMessage: string): string {
  const words = initialMessage.trim().split(/\s+/).filter(Boolean);
  return words.slice(0, MAX_CLOUDCLI_SESSION_NAME_WORDS).join(' ') || 'Untitled Session';
}

/**
 * Removes one file if it exists.
 */
async function removeFileIfExists(filePath: string): Promise<boolean> {
  try {
    await fsp.unlink(filePath);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

/**
 * Archive rows need a stable project label even when the owning project is not
 * part of the active sidebar payload. This lightweight resolver keeps the
 * archive API self-contained while still matching the project's stored display
 * name when one exists.
 */
function resolveProjectDisplayName(
  projectPath: string | null,
  customProjectName: string | null | undefined,
): string {
  const trimmedCustomName = typeof customProjectName === 'string' ? customProjectName.trim() : '';
  if (trimmedCustomName.length > 0) {
    return trimmedCustomName;
  }

  if (!projectPath) {
    return 'Unknown Project';
  }

  return path.basename(projectPath) || projectPath;
}

/**
 * Whether a session's conversation, current or edited away from, is a native
 * Codex thread. Codex keeps those in its own databases and still reads their
 * JSONL, so unlinking it would leave the thread behind without its history:
 * permanent deletion belongs to the Codex app.
 */
async function hasNativeCodexThread(session: {
  session_id: string;
  provider: string;
  provider_session_id: string | null;
}): Promise<boolean> {
  if (session.provider !== 'codex') {
    return false;
  }
  const threadIds = new Set([
    ...(session.provider_session_id ? [session.provider_session_id] : []),
    ...sessionsDb.getSupersededProviderSessionIds(session.session_id, 'codex'),
  ]);
  for (const threadId of threadIds) {
    const mode = await readCodexHistoryMode(threadId);
    if (mode && mode !== 'legacy') {
      return true;
    }
  }
  return false;
}

/**
 * Application service for provider-backed session message operations.
 *
 * Callers pass a provider id and this service resolves the concrete provider
 * class, keeping normalization/history call sites decoupled from implementation
 * file layout.
 */
/**
 * Reads one earlier part of a conversation — a provider transcript the
 * session's context was cleared off — as the rows shown above the marker.
 *
 * The part never changes again, so it is cached under a key of its own next
 * to the session's live transcript. Its rows lose their transcript anchors:
 * an anchor is what "edit this message" and "fork from here" address, and
 * neither can reach a transcript the session no longer runs on.
 */
async function readClearedContextSegment(
  sessionId: string,
  provider: LLMProvider,
  projectPath: string,
  segment: ClearedContextSegment,
): Promise<NormalizedMessage[]> {
  const providerSessions = providerRegistry.resolveProvider(provider).sessions;
  const loadFull = () => providerSessions.fetchHistory(sessionId, {
    limit: null,
    offset: 0,
    projectPath,
    providerSessionId: segment.providerSessionId,
    transcriptPath: segment.jsonlPath ?? undefined,
  });

  // A reader that parses a per-session file cannot find this part without its
  // path — it would fall back to the session's current transcript and read
  // the wrong conversation. The path is missing only for a session cleared
  // before the indexer saw its file, and only until the indexer does.
  const readsTranscriptFile = provider === 'claude' || provider === 'codex' || provider === 'copilot';
  const full = readsTranscriptFile && !segment.jsonlPath
    ? null
    : await sessionHistoryCache.getFullHistory({
      sessionId: `${sessionId}\u0000${segment.providerSessionId}`,
      transcriptPath: segment.jsonlPath,
      loadFull,
    }) ?? await loadFull();

  const messages: NormalizedMessage[] = (full?.messages ?? [])
    .map((message) => ({ ...message, transcriptAnchorId: undefined }));
  messages.push(createNormalizedMessage({
    // Stable across reads, so the client can tell it already has this row.
    id: `context_cleared_${segment.providerSessionId}`,
    sessionId,
    timestamp: segment.clearedAt,
    provider,
    kind: 'text',
    role: 'assistant',
    content: 'Context cleared',
    contextCleared: true,
  }));
  return messages;
}

/**
 * Reads a page of the transcript a session is running on now — its whole
 * history, unless its context was cleared, in which case only what has run
 * since the last clear.
 */
async function readCurrentContextHistory(
  session: { session_id: string; provider: string; provider_session_id: string | null; project_path: string | null; jsonl_path: string | null },
  options: Pick<FetchHistoryOptions, 'limit' | 'offset' | 'snapshotId' | 'before' | 'after' | 'syncCursor' | 'beforeCursor'> = {},
): Promise<FetchHistoryResult> {
  const sessionId = session.session_id;
  const requestedLimit = options.limit ?? null;
  const requestedOffset = options.offset ?? 0;

  // App-created sessions that never produced a provider transcript yet
  // (e.g. first message still streaming) simply have no history.
  if (!session.provider_session_id) {
    return {
      messages: [],
      total: 0,
      hasMore: false,
      offset: requestedOffset,
      limit: requestedLimit,
    };
  }

  const provider = session.provider as LLMProvider;
  const providerSessions = providerRegistry.resolveProvider(provider).sessions;
  const providerSessionId = session.provider_session_id;
  const projectPath = session.project_path ?? '';

  // Claude and Codex history readers parse `jsonl_path` itself, so a page
  // can be sliced from the stat-validated full-transcript cache instead of
  // re-parsing the whole file per request. Cursor and OpenCode read their
  // messages from elsewhere (store.db / shared SQLite), so that file's stat
  // says nothing about their history — they stay on the direct path.
  const codexMode = provider === 'codex' ? await readCodexHistoryMode(providerSessionId) : null;
  const nativeCodexHistory = Boolean(codexMode && codexMode !== 'legacy');
  if (nativeCodexHistory) {
    const source = JSON.stringify([getDatabasePath(), sessionId, provider, providerSessionId, projectPath, session.jsonl_path]);
    if (options.syncCursor?.startsWith('np.') || options.beforeCursor
      || (requestedLimit !== null && requestedLimit >= 2 && requestedLimit <= 100
        && requestedOffset === 0 && !options.snapshotId && !options.after && !options.before)) {
      return nativeHistoryPages.page({
        source,
        options,
        load: nativePage => providerSessions.fetchHistory(sessionId, {
          projectPath, providerSessionId, nativePage, limit: requestedLimit, offset: 0,
        }),
      });
    }
    // Resolve the current database mapping before trusting a cached handle.
    // A cursor from another project/node mapping is never a fallback.
    const result = await sessionHistorySnapshots.page({
      ...options,
      source,
      load: () => providerSessions.fetchHistory(sessionId, {
        limit: null, offset: 0, projectPath, providerSessionId,
      }),
      loadAfter: async (anchor, limit) => {
        const afterPosition = anchor.nativePosition;
        if (!afterPosition?.itemId || afterPosition.cursor === undefined) return null;
        return providerSessions.fetchHistory(sessionId, {
          limit, offset: 0, projectPath, providerSessionId, afterPosition,
        });
      },
    });
    return {
      ...result,
      messages: result.messages.map(message => ({ ...message, sessionId })),
    };
  }

  // An exported JSONL is not the native history's invalidation signal.
  // Otherwise a desktop turn could remain invisible until that export
  // changes, even though the daemon already returned the newer messages.
  const transcriptPath = provider === 'claude' || (provider === 'codex' && !nativeCodexHistory)
    ? session.jsonl_path
    : provider === 'antigravity'
      ? await resolveAntigravityTranscriptPath(providerSessionId, session.jsonl_path)
      : provider === 'copilot'
        ? session.jsonl_path
        : null;
  const fullHistory = await sessionHistoryCache.getFullHistory({
    sessionId,
    transcriptPath,
    loadFull: () => providerSessions.fetchHistory(sessionId, {
      limit: null,
      offset: 0,
      projectPath,
      providerSessionId,
    }),
  });

  let result: FetchHistoryResult;
  if (fullHistory) {
    result = await sessionHistorySnapshots.page({
      ...options,
      source: JSON.stringify([getDatabasePath(), sessionId, provider, providerSessionId, projectPath, transcriptPath ?? session.jsonl_path]),
      load: async () => fullHistory,
    });
  } else {
    result = await providerSessions.fetchHistory(sessionId, {
      limit: requestedLimit,
      offset: requestedOffset,
      projectPath,
      providerSessionId,
    });
  }

  return {
    ...result,
    messages: result.messages.map((message) => ({
      ...message,
      sessionId,
    })),
  };
}

export const sessionsService = {
  /**
   * Lists provider ids that can load session history and normalize live messages.
   */
  listProviderIds(): LLMProvider[] {
    return providerRegistry.listProviders().map((provider) => provider.id);
  },

  /**
   * Returns app-facing ids for provider runs that are currently processing,
   * plus every session whose background work outlived its turn. An entry with
   * `waitingForUser` is held on a question or permission prompt; the Codey
   * Workbench colours those sessions differently from ones at work.
   *
   * This is intentionally status-only: callers that only need sidebar activity
   * indicators should not attach to chat streams or request replayed messages.
   */
  async listRunningSessions(): Promise<RunningSessionEntry[]> {
    const entries: RunningSessionEntry[] = chatRunRegistry.listRunningRuns();
    const runningById = new Map(entries.map((entry) => [entry.sessionId, entry]));

    for (const provider of providerRegistry.listProviders()) {
      for (const { sessionId, tasks, scheduled } of provider.runtime.listBackgroundWork?.() ?? []) {
        const work = {
          ...(tasks.length > 0 ? { tasks } : {}),
          ...(scheduled?.length ? { scheduled } : {}),
        };
        if (!work.tasks && !work.scheduled) {
          continue;
        }
        const running = runningById.get(sessionId);
        if (running) {
          Object.assign(running, work);
          continue;
        }
        entries.push({
          sessionId,
          provider: provider.id,
          startedAt: Math.min(...tasks.map((task) => task.startedAt), ...(scheduled ?? []).map((task) => task.since)),
          // The completed run stays in the registry for a while, and a client
          // that subscribes with its lastSeq replays the tail it missed.
          lastSeq: chatRunRegistry.getRun(sessionId)?.lastSeq ?? 0,
          background: true,
          canInterrupt: false,
          ...work,
        });
        // A client keeps the last entry it reads for a session, so a second
        // one claiming a turn would hide the tasks.
        runningById.set(sessionId, entries[entries.length - 1]);
      }
    }

    // The chat-run registry only knows about turns CloudCLI drives itself, so
    // without this a session working under the Claude CLI — including one
    // CloudCLI spawned for its own Shell view — looks idle. A session already
    // listed above keeps its richer entry.
    for (const live of await listBusyClaudeCliSessions()) {
      const session = sessionsDb.getSessionByProviderSessionId(live.providerSessionId);
      if (!session || runningById.has(session.session_id)) {
        continue;
      }

      const transcriptPath = session.jsonl_path
        ?? await locateForeignSessionTranscript(live.providerSessionId, session.project_path);
      const foreignBackground = transcriptPath
        ? await readForeignClaudeBackgroundWork(transcriptPath, live.providerSessionId, live.startedAt)
        : null;
      const tasks = foreignBackground?.tasks ?? [];
      const backgroundOnly = !live.waitingForUser && tasks.length > 0 && Boolean(foreignBackground?.parentTurnEnded);

      entries.push({
        sessionId: session.session_id,
        provider: session.provider as LLMProvider,
        startedAt: backgroundOnly ? Math.min(...tasks.map((task) => task.startedAt)) : live.startedAt,
        lastSeq: chatRunRegistry.getRun(session.session_id)?.lastSeq ?? 0,
        // There is no run here to abort: the turn belongs to a CLI process
        // CloudCLI does not own, so it can be reported but not interrupted.
        canInterrupt: false,
        ...(backgroundOnly
          ? { background: true as const }
          : { statusText: live.waitingForUser ? 'Waiting for input in the Claude CLI' : 'Running in the Claude CLI' }),
        ...(tasks.length > 0 ? { tasks } : {}),
        ...(live.waitingForUser ? { waitingForUser: true as const } : {}),
      });
      runningById.set(session.session_id, entries[entries.length - 1]);
    }

    // Likewise a Codex thread the local daemon runs for another client. A turn
    // CloudCLI drives there is listed above already; the daemon still says
    // when it waits on an approval or a question.
    for (const thread of codexThreadStatus.busyThreads()) {
      const session = sessionsDb.getSessionByProviderSessionId(thread.threadId);
      if (!session || session.provider !== 'codex') {
        continue;
      }
      const listed = runningById.get(session.session_id);
      if (listed) {
        if (thread.waitingKind && !listed.waitingForUser) {
          Object.assign(listed, { waitingForUser: true as const, waitingKind: thread.waitingKind });
        }
        continue;
      }

      entries.push({
        sessionId: session.session_id,
        provider: 'codex',
        startedAt: thread.startedAt,
        lastSeq: chatRunRegistry.getRun(session.session_id)?.lastSeq ?? 0,
        canInterrupt: false,
        statusText: thread.waitingKind ? 'Waiting for input in the Codex app' : 'Running in the Codex app',
        ...(thread.waitingKind ? { waitingForUser: true as const, waitingKind: thread.waitingKind } : {}),
      });
      runningById.set(session.session_id, entries[entries.length - 1]);
    }

    // Likewise an Antigravity Desktop conversation running in the local language server.
    for (const desktop of await listBusyAntigravityDesktopSessions()) {
      const session = sessionsDb.getSessionByProviderSessionId(desktop.providerSessionId);
      if (
        !session
        || session.provider !== 'antigravity'
        || !isDesktopTranscriptPath(session.jsonl_path)
        || runningById.has(session.session_id)
      ) {
        continue;
      }
      entries.push({
        sessionId: session.session_id,
        provider: 'antigravity',
        startedAt: desktop.startedAt,
        lastSeq: chatRunRegistry.getRun(session.session_id)?.lastSeq ?? 0,
        canInterrupt: false,
        statusText: 'Running in Antigravity Desktop',
      });
      runningById.set(session.session_id, entries[entries.length - 1]);
    }

    // Likewise a conversation Copilot's own terminal is working on.
    for (const turn of await listForeignCopilotTurns()) {
      const session = sessionsDb.getSessionByProviderSessionId(turn.nativeId);
      if (!session || session.provider !== 'copilot' || runningById.has(session.session_id)) {
        continue;
      }
      entries.push({
        sessionId: session.session_id,
        provider: 'copilot',
        startedAt: turn.startedAt,
        lastSeq: chatRunRegistry.getRun(session.session_id)?.lastSeq ?? 0,
        canInterrupt: false,
        statusText: 'Running in the Copilot CLI',
      });
      runningById.set(session.session_id, entries[entries.length - 1]);
    }

    // A prompt can also hold a background agent after its turn ended.
    const providers = new Map(providerRegistry.listProviders().map((provider) => [provider.id, provider]));
    for (const entry of entries) {
      const pending = (providers.get(entry.provider)?.runtime.permissions?.listPending(entry.sessionId) ?? []) as Array<{ toolName?: unknown }>;
      if (pending.length > 0) {
        entry.waitingForUser = true;
        entry.waitingKind = pending.some((request) => request.toolName === 'AskUserQuestion') ? 'question' : 'permission';
      }
    }

    return entries;
  },

  /**
   * Returns the active conversation feed in true global activity order.
   */
  listRecentSessions(limit: number, offset: number): RecentSessionsPage {
    const page = sessionsDb.getRecentSessionsPage(limit, offset);
    const projectCache = new Map<string, ReturnType<typeof projectsDb.getProjectPath>>();
    const conversations = page.sessions.map((session) => {
      const projectPath = session.project_path?.trim() ? session.project_path : null;
      let project = null;

      if (projectPath) {
        if (!projectCache.has(projectPath)) {
          projectCache.set(projectPath, projectsDb.getProjectPath(projectPath));
        }
        project = projectCache.get(projectPath) ?? null;
      }

      return {
        sessionId: session.session_id,
        provider: session.provider as LLMProvider,
        projectId: project?.project_id ?? null,
        projectDisplayName: resolveProjectDisplayName(projectPath, project?.custom_project_name),
        sessionTitle: session.custom_name?.trim() || session.session_id,
        lastActivity: session.updated_at ?? session.created_at ?? null,
        parentSessionId: session.parent_session_id ?? null,
        ...(isAntigravityDesktopOwned(session) ? { desktopOwned: true } : {}),
      };
    });

    return {
      conversations,
      total: page.total,
      hasMore: offset + conversations.length < page.total,
    };
  },

  /** The sidebar's Projects and Conversations views use the same per-user pin list. */
  listPinnedSessions(userId: number): PinnedSessionListItem[] {
    return sessionPinsDb.list(userId).map((session) => {
      const timestamp = session.last_activity;
      const normalizedTimestamp = timestamp && /^\d{4}-\d{2}-\d{2} \d{2}:/.test(timestamp)
        ? `${timestamp.replace(' ', 'T')}Z`
        : timestamp;
      return {
        sessionId: session.session_id,
        provider: session.provider,
        projectId: session.project_id,
        projectDisplayName: resolveProjectDisplayName(session.project_path, session.custom_project_name),
        sessionTitle: session.custom_name?.trim() || session.session_id,
        lastActivity: normalizedTimestamp,
        parentSessionId: session.parent_session_id ?? null,
        forkedFromSessionId: session.forked_from_session_id,
        forkAncestors: session.forked_from_session_id ? sessionsDb.getForkAncestors(session.session_id) : [],
        ...(isAntigravityDesktopOwned(session) ? { desktopOwned: true } : {}),
      };
    });
  },

  /** Pinning is idempotent and never changes session activity or project starring. */
  setSessionPinned(userId: number, sessionId: string, isPinned: boolean): PinnedSessionListItem[] {
    if (isPinned) {
      const session = sessionsDb.getSessionById(sessionId);
      if (!session) {
        throw new AppError('Session was not found.', { code: 'SESSION_NOT_FOUND', statusCode: 404 });
      }
      const project = session.project_path ? projectsDb.getProjectPath(session.project_path) : null;
      if (session.isArchived || project?.isArchived) {
        throw new AppError('Restore the archived session or project before pinning.', {
          code: 'SESSION_ARCHIVED', statusCode: 409,
        });
      }
    }
    sessionPinsDb.setPinned(userId, sessionId, isPinned);
    return this.listPinnedSessions(userId);
  },

  /**
   * Resolves the provider-native session id a runtime needs for resume.
   *
   * Callers hand provider runtimes the stable app session id; the provider
   * CLIs/SDKs only understand their own native id, which lives on the session
   * row. Ids without a row are assumed to be provider-native already (direct
   * API callers that reference sessions the watcher has not indexed yet).
   */
  resolveProviderSessionId(sessionId: string | null | undefined): string | null {
    if (!sessionId) {
      return null;
    }

    const session = sessionsDb.getSessionById(sessionId);
    return session ? session.provider_session_id : sessionId;
  },

  /**
   * Normalizes one provider-native event into frontend session message events.
   */
  normalizeMessage(
    providerName: string,
    raw: unknown,
    sessionId: string | null,
  ): NormalizedMessage[] {
    return providerRegistry.resolveProvider(providerName).sessions.normalizeMessage(raw, sessionId);
  },

  /**
   * Allocates a stable app-facing session id before any provider run happens.
   *
   * This is the entry point of the session gateway: the frontend calls this
   * (via `POST /api/providers/sessions`) when the user starts a brand-new
   * chat, navigates to the returned id immediately, and the id never changes
   * for the lifetime of the conversation. The provider-native id is mapped to
   * this row later, when the provider runtime announces it mid-run. Its title
   * comes directly from the first visible CloudCLI message and is limited to
   * four whole words before any provider-owned storage exists.
   */
  createAppSession(
    provider: LLMProvider,
    projectPath: string,
    initialMessage: string,
    options: { parentSessionId?: string | null } = {},
  ): CreateAppSessionResult {
    const normalizedProjectPath = projectPath.trim();
    if (!normalizedProjectPath) {
      throw new AppError('projectPath is required.', {
        code: 'PROJECT_PATH_REQUIRED',
        statusCode: 400,
      });
    }

    const sessionId = randomUUID();
    const sessionName = buildCloudCliSessionName(initialMessage);
    sessionsDb.createAppSession(sessionId, provider, normalizedProjectPath, sessionName, options.parentSessionId);
    const created = sessionsDb.getSessionById(sessionId);

    return {
      sessionId,
      provider,
      projectPath: normalizedProjectPath,
      sessionName,
      parentSessionId: created?.parent_session_id ?? null,
    };
  },

  /**
   * Branches a session into an independent one containing its conversation up
   * to `upToAnchorId` (the whole thing when omitted).
   *
   * The source is left completely untouched — this is the "try two approaches"
   * action, not a destructive one.
   */
  async forkSessionById(
    sessionId: string,
    options: { upToAnchorId?: string; title?: string } = {},
  ): Promise<CreateAppSessionResult> {
    const source = sessionsDb.getSessionById(sessionId);
    if (!source) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const provider = source.provider as LLMProvider;
    const fork = providerRegistry.resolveProvider(provider).fork;
    if (!fork) {
      throw new AppError(`Sessions cannot be forked for provider "${provider}".`, {
        code: 'FORK_NOT_SUPPORTED',
        statusCode: 409,
      });
    }

    // A session that has never run has no transcript to copy, so there is
    // nothing a fork of it could resume from.
    const nativeCodex = provider === 'codex' && source.provider_session_id
      ? await readCodexHistoryMode(source.provider_session_id) : null;
    if (!source.provider_session_id || (!source.jsonl_path && (!nativeCodex || nativeCodex === 'legacy'))) {
      throw new AppError('This session has not produced a transcript yet.', {
        code: 'FORK_SOURCE_NOT_READY',
        statusCode: 409,
      });
    }

    const sessionName = options.title?.trim()
      || `${source.custom_name?.trim() || 'Session'} (fork)`;

    const forked = await fork.forkSession({
      providerSessionId: source.provider_session_id,
      jsonlPath: source.jsonl_path ?? '',
      projectPath: source.project_path ?? '',
      upToAnchorId: options.upToAnchorId,
      title: sessionName,
    });

    const forkSessionId = randomUUID();
    sessionsDb.createForkedSession({
      sessionId: forkSessionId,
      provider,
      projectPath: source.project_path ?? '',
      customName: sessionName,
      customNameSource: options.title?.trim() ? 'user' : 'auto',
      providerSessionId: forked.providerSessionId,
      jsonlPath: forked.jsonlPath,
      forkedFromSessionId: sessionId,
      // A fork that silently dropped to the catalog default would answer
      // differently from the conversation it was branched from.
      model: source.model,
      effort: source.effort,
      permissionMode: source.permission_mode,
    });

    await broadcastSessionUpserted(forkSessionId);

    return {
      sessionId: forkSessionId,
      provider,
      projectPath: source.project_path ?? '',
      sessionName,
      parentSessionId: sessionId,
    };
  },

  /**
   * Opens a throwaway, multi-turn side chat forked from `sessionId`.
   *
   * Unlike a normal fork:
   * - Marked `is_ephemeral = 1`, so it never appears in sidebars, recent lists,
   *   archives, search, Workbench, project memory, or Portal activity reports.
   * - Never broadcasts `session_upserted`.
   * - Always forks the whole source conversation (no `upToAnchorId`), which
   *   works uniformly across Claude, Codex, and Antigravity and preserves
   *   prompt-cache prefix hits.
   * - Captures the inherited message boundary so the UI can collapse pre-fork
   *   messages cleanly and show only new side-chat turns by default.
   */
  async createSideChatSession(
    sourceSessionId: string,
    options: { title?: string } = {},
  ): Promise<CreateSideChatResult> {
    const source = sessionsDb.getSessionById(sourceSessionId);
    if (!source) {
      throw new AppError(`Session "${sourceSessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }
    if (source.is_ephemeral) {
      throw new AppError('Cannot open a side chat from another side chat.', {
        code: 'SIDE_CHAT_NESTING_UNSUPPORTED',
        statusCode: 409,
      });
    }

    const provider = source.provider as LLMProvider;
    const fork = providerRegistry.resolveProvider(provider).fork;
    if (!fork) {
      throw new AppError(`Side chat is not supported for provider "${provider}".`, {
        code: 'SIDE_CHAT_NOT_SUPPORTED',
        statusCode: 409,
      });
    }

    const nativeCodex = provider === 'codex' && source.provider_session_id
      ? await readCodexHistoryMode(source.provider_session_id) : null;
    if (!source.provider_session_id || (!source.jsonl_path && (!nativeCodex || nativeCodex === 'legacy'))) {
      throw new AppError('Send at least one message before starting a side chat.', {
        code: 'FORK_SOURCE_NOT_READY',
        statusCode: 409,
      });
    }

    const sessionName = options.title?.trim()
      || `${source.custom_name?.trim() || 'Session'} (side chat)`;

    const forked = await fork.forkSession({
      providerSessionId: source.provider_session_id,
      jsonlPath: source.jsonl_path ?? '',
      projectPath: source.project_path ?? '',
      title: sessionName,
    });

    const sideChatSessionId = randomUUID();
    sessionsDb.createForkedSession({
      sessionId: sideChatSessionId,
      provider,
      projectPath: source.project_path ?? '',
      customName: sessionName,
      customNameSource: 'auto',
      providerSessionId: forked.providerSessionId,
      jsonlPath: forked.jsonlPath,
      forkedFromSessionId: sourceSessionId,
      model: source.model,
      effort: source.effort,
      isEphemeral: true,
    });

    // Capture the inherited transcript tip so the side-chat UI can collapse
    // pre-fork history immediately on first render.
    let inheritedMessageCount = 0;
    let lastInheritedMessageId: string | null = null;
    try {
      const history = await this.fetchHistory(sideChatSessionId, { limit: 10, offset: 0 });
      inheritedMessageCount = history.total;
      const lastMsg = history.messages[history.messages.length - 1];
      lastInheritedMessageId = typeof lastMsg?.id === 'string' ? lastMsg.id : null;
    } catch {
      // Non-fatal: the frontend falls back to snapshotting the initial history boundary.
    }

    return {
      sessionId: sideChatSessionId,
      provider,
      projectPath: source.project_path ?? '',
      sessionName,
      parentSessionId: sourceSessionId,
      ephemeral: true,
      inheritedMessageCount,
      lastInheritedMessageId,
    };
  },

  /**
   * Destroys one throwaway side-chat session ("burn after reading"):
   * aborts any active run or idle resident runtime process, deletes disk
   * artifacts (or marks native Codex threads superseded + best-effort archive),
   * cleans up drafts, and removes the database row.
   *
   * Refuses non-ephemeral sessions so this endpoint can never delete a regular
   * conversation. Idempotent when the side chat was already destroyed.
   */
  async destroySideChatSession(sideChatSessionId: string): Promise<DestroySideChatResult> {
    const session = sessionsDb.getSessionById(sideChatSessionId);
    if (!session) {
      return {
        sessionId: sideChatSessionId,
        destroyed: false,
        deletedFromDisk: false,
      };
    }

    if (!session.is_ephemeral) {
      throw new AppError(`Session "${sideChatSessionId}" is not an ephemeral side chat.`, {
        code: 'NOT_AN_EPHEMERAL_SESSION',
        statusCode: 400,
      });
    }

    const provider = session.provider as LLMProvider;
    const runtime = providerRegistry.listProviders().find((entry) => entry.id === provider)?.runtime;
    const activeRun = chatRunRegistry.getRun(sideChatSessionId);
    const runtimeTargetId = activeRun?.providerSessionId ?? session.provider_session_id ?? sideChatSessionId;

    // Abort any running turn and retire any resident idle process (e.g. Claude SDK).
    try {
      await runtime?.abort(runtimeTargetId);
      if (runtimeTargetId !== sideChatSessionId) {
        await runtime?.abort(sideChatSessionId);
      }
    } catch {
      // Best-effort abort before cleanup.
    }
    if (chatRunRegistry.isProcessing(sideChatSessionId)) {
      chatRunRegistry.completeRun(sideChatSessionId, { exitCode: 1, aborted: true });
    }

    let deletedFromDisk = false;
    const isNativeCodex = await hasNativeCodexThread(session);

    if (isNativeCodex) {
      // Never unlink a native Codex rollout directly; mark superseded so
      // synchronizers and memory-archive ignore it, and ask Codex to archive
      // the throwaway thread on a best-effort basis.
      if (session.provider_session_id) {
        await codexAppServer.archiveThreadBestEffort(session.provider_session_id);
      }
    } else {
      const adapter = providerRegistry.listProviders().find((entry) => entry.id === provider)?.sessions;
      if (adapter?.deletePersistedSession && session.provider_session_id) {
        try {
          deletedFromDisk = (await adapter.deletePersistedSession(session.provider_session_id)) || deletedFromDisk;
        } catch {
          // Continue removing remaining transcripts and DB row.
        }
      }
      const transcripts = [
        ...(session.jsonl_path ? [session.jsonl_path] : []),
        ...sessionsDb.getSupersededTranscriptPaths(sideChatSessionId),
      ];
      for (const transcript of transcripts) {
        try {
          deletedFromDisk = (await removeFileIfExists(transcript)) || deletedFromDisk;
        } catch {
          // Best-effort disk removal.
        }
      }
    }

    // Its tokens were spent for the session it was opened from.
    if (session.forked_from_session_id) {
      const providerSessionIds = new Set(sessionsDb.getSupersededProviderSessionIds(sideChatSessionId, provider));
      if (session.provider_session_id) providerSessionIds.add(session.provider_session_id);
      for (const id of providerSessionIds) sessionsDb.recordSideWork(id, session.forked_from_session_id);
    }

    if (provider !== 'codex' || !isNativeCodex) {
      sessionsDb.clearSupersededProviderSessions(sideChatSessionId);
    }
    sessionDraftsDb.deleteDraftsForScope(sideChatSessionId);
    sessionsDb.deleteSessionById(sideChatSessionId);

    if (provider === 'codex' && session.provider_session_id) {
      sessionsDb.markProviderSessionSuperseded({
        providerSessionId: session.provider_session_id,
        provider: 'codex',
        sessionId: sideChatSessionId,
        jsonlPath: null,
      });
    }

    return {
      sessionId: sideChatSessionId,
      destroyed: true,
      deletedFromDisk,
    };
  },

  /**
   * Purges orphaned ephemeral side-chat sessions (e.g. left behind after a
   * browser tab crash or server restart). Active runs are left untouched.
   */
  async cleanupOrphanedEphemeralSessions(projectPath?: string): Promise<number> {
    const ephemerals = sessionsDb.getEphemeralSessions(projectPath);
    let cleaned = 0;
    for (const row of ephemerals) {
      if (chatRunRegistry.isProcessing(row.session_id)) {
        continue;
      }
      try {
        const result = await this.destroySideChatSession(row.session_id);
        if (result.destroyed) {
          cleaned += 1;
        }
      } catch {
        // Never block startup or project deletion on a single orphan cleanup failure.
      }
    }
    return cleaned;
  },

  /**
   * Resolves the provider-native id only for an explicit user copy action.
   * Normal session payloads continue to expose only the stable app id.
   */
  getProviderSessionId(sessionId: string): string {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    if (!session.provider_session_id) {
      throw new AppError('This session ID is not available yet.', {
        code: 'PROVIDER_SESSION_ID_NOT_AVAILABLE',
        statusCode: 409,
      });
    }

    return session.provider_session_id;
  },

  /**
   * Fetches persisted history by app session id.
   *
   * Provider and provider-specific lookup hints are resolved from the indexed
   * session metadata in the database. The provider adapter receives the
   * provider-native session id (the one written into transcripts on disk),
   * and every returned message is remapped back to the app session id so
   * provider ids never reach the frontend.
   */
  /**
   * Resolves where a conversation must resume from so that one already-sent
   * message, and everything after it, is replaced.
   *
   * Returns `null` when the provider cannot do this at all, which is how the
   * chat gateway knows to refuse the request rather than silently sending the
   * edit as a new message at the end of the conversation.
   */
  async resolveEditAnchor(
    sessionId: string,
    anchorId: string,
  ): Promise<{ found: boolean; resumeThroughId: string | null } | null> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const sessions = providerRegistry.resolveProvider(session.provider as LLMProvider).sessions;
    if (!sessions.resolveEditAnchor) {
      return null;
    }

    return sessions.resolveEditAnchor(sessionId, anchorId);
  },

  /**
   * Whether editing a message on this session's provider means rewinding it on
   * disk first, rather than handing the anchor to the runtime as a resume
   * option.
   *
   * Answering this without doing anything is the point: the rewind moves the
   * session onto a different provider transcript and cannot be undone, so the
   * gateway has to know which shape the run takes before it commits to one.
   */
  providerRewindsForEdit(sessionId: string): boolean {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    return Boolean(providerRegistry.resolveProvider(session.provider as LLMProvider).sessions.rewindSession);
  },

  /**
   * Rewinds a session on disk so `keepThroughId` is the last row it holds.
   *
   * Only call this once the run is admitted — see `providerRewindsForEdit`.
   */
  async rewindSessionForEdit(sessionId: string, keepThroughId: string | null): Promise<void> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const sessions = providerRegistry.resolveProvider(session.provider as LLMProvider).sessions;
    await sessions.rewindSession?.(sessionId, keepThroughId);
  },

  /**
   * Clears a session's context. The session keeps its id, its name and its
   * whole visible history; the next message starts a new provider session, so
   * the model reads none of what came before.
   *
   * `cleared` is false when there was nothing to clear — the session has not
   * run since it was created or last cleared. Refused while the session is
   * working: a turn or background task still writing to the old transcript
   * would be answering into a context the user has already left.
   */
  async clearSessionContext(sessionId: string): Promise<{ sessionId: string; cleared: boolean }> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const provider = session.provider as LLMProvider;
    if (!providerCapabilitiesService.getProviderCapabilities(provider)?.supportsContextClearing) {
      throw new AppError(`Context cannot be cleared for provider "${provider}".`, {
        code: 'CONTEXT_CLEAR_NOT_SUPPORTED',
        statusCode: 409,
      });
    }

    const hasBackgroundWork = (providerRegistry.resolveProvider(provider).runtime.listBackgroundWork?.() ?? [])
      .some((entry) => entry.sessionId === sessionId);
    if (chatRunRegistry.isProcessing(sessionId) || hasBackgroundWork) {
      throw new AppError('Wait for the session to finish, or stop it, before clearing its context.', {
        code: 'SESSION_BUSY',
        statusCode: 409,
      });
    }

    // A session cleared seconds after a turn may not have been indexed yet,
    // and the transcript path is what the earlier conversation is read back
    // through. Index what was written since the session began, so the path is
    // on the row before the row lets go of it. Best effort: the indexer also
    // records the path when it meets the file later.
    if (session.provider_session_id && !session.jsonl_path) {
      try {
        await providerRegistry.resolveProvider(provider).sessionSynchronizer
          .synchronize(new Date(session.created_at));
      } catch (error) {
        console.warn(`[Sessions] Could not index session ${sessionId} before clearing its context:`, error);
      }
    }

    const cleared = sessionsDb.clearProviderSessionContext(sessionId);
    if (cleared) {
      // The cached transcript is the one the session just left.
      sessionHistoryCache.invalidate(sessionId);
      await broadcastSessionUpserted(sessionId);
    }

    return { sessionId, cleared };
  },

  async fetchHistory(
    sessionId: string,
    options: Pick<FetchHistoryOptions, 'limit' | 'offset' | 'snapshotId' | 'before' | 'after' | 'syncCursor' | 'beforeCursor'> = {},
  ): Promise<FetchHistoryResult> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const provider = session.provider as LLMProvider;
    const projectPath = session.project_path ?? '';
    const requestedLimit = options.limit ?? null;
    const requestedOffset = options.offset ?? 0;

    // A session whose context was cleared reads as one conversation: every
    // earlier part, each closed by its marker, then whatever has run since.
    const clearedSegments = sessionsDb.getClearedContextSegments(sessionId);
    if (clearedSegments.length > 0) {
      const messages: NormalizedMessage[] = [];
      for (const segment of clearedSegments) {
        messages.push(...await readClearedContextSegment(sessionId, provider, projectPath, segment));
      }

      // Nothing has run since the last clear until the next run announces its
      // provider session, and an explicit null usage says so — leaving it out
      // would let the client keep showing the cleared context's numbers.
      let tokenUsage: unknown = null;
      if (session.provider_session_id) {
        const current = await readCurrentContextHistory(session, { limit: null, offset: 0 });
        messages.push(...current.messages);
        tokenUsage = current.tokenUsage;
      }

      const { page, hasMore } = sliceTailPage(messages, requestedLimit, Math.max(0, requestedOffset));
      return {
        messages: page.map((message) => ({ ...message, sessionId })),
        total: messages.length,
        hasMore,
        offset: requestedOffset,
        limit: requestedLimit,
        tokenUsage,
      };
    }

    return readCurrentContextHistory(session, options);
  },

  /**
   * Reads what one agent of a workflow run did, for the card that opened it.
   *
   * Not found covers both a provider that spawns no workflow agents and a run
   * that left no transcript for this agent: either way there is nothing to
   * show, and the card says so in one line.
   */
  async readWorkflowAgentActivity(sessionId: string, runId: string, agentId: string): Promise<WorkflowAgentActivity> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const sessions = providerRegistry.resolveProvider(session.provider as LLMProvider).sessions;
    const activity = await sessions.readWorkflowAgentActivity?.(sessionId, runId, agentId);
    if (!activity) {
      throw new AppError(`Workflow agent "${agentId}" was not found.`, {
        code: 'WORKFLOW_AGENT_NOT_FOUND',
        statusCode: 404,
      });
    }

    return activity;
  },

  /**
   * Reads one page of a subagent's full transcript for the viewer that opened
   * it. Not found covers a provider whose agents keep no transcript of their
   * own as well as an id the session never spawned: either way the viewer
   * falls back to the preview the card already has.
   */
  async readSubagentTranscript(
    sessionId: string,
    agentId: string,
    page: SubagentTranscriptPageRequest,
  ): Promise<SubagentTranscript> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const sessions = providerRegistry.resolveProvider(session.provider as LLMProvider).sessions;
    const transcript = await sessions.readSubagentTranscript?.(sessionId, agentId, page);
    if (!transcript) {
      throw new AppError(`Subagent "${agentId}" was not found.`, {
        code: 'SUBAGENT_NOT_FOUND',
        statusCode: 404,
      });
    }

    return transcript;
  },

  /**
   * Reads the tail of a backgrounded command's output for the viewer that
   * follows it. The file is resolved by the provider from the session's own
   * transcript; nothing the caller sends names a path.
   */
  async readBackgroundTaskOutput(sessionId: string, taskId: string, tailBytes: number): Promise<BackgroundTaskOutput> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const sessions = providerRegistry.resolveProvider(session.provider as LLMProvider).sessions;
    const output = await sessions.readBackgroundTaskOutput?.(sessionId, taskId, { tailBytes });
    if (!output) {
      throw new AppError(`Background task "${taskId}" has no output to show.`, {
        code: 'BACKGROUND_TASK_OUTPUT_NOT_FOUND',
        statusCode: 404,
      });
    }

    return output;
  },

  /**
   * Resolves one session (by app id, falling back to the provider-native id)
   * to its metadata plus the owning project.
   *
   * This backs deep links like `/session/:sessionId`: the frontend's paginated
   * project payloads only carry each project's first session page, so a
   * session opened directly by URL may not be present client-side at all —
   * this lookup is the authoritative way to learn which project owns it.
   */
  getSessionDetailsById(sessionId: string): SessionDetails {
    const session =
      sessionsDb.getSessionById(sessionId) ?? sessionsDb.getSessionByProviderSessionId(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const projectPath = session.project_path?.trim() ? session.project_path : null;
    const project = projectPath ? projectsDb.getProjectPath(projectPath) : null;

    return {
      sessionId: session.session_id,
      provider: session.provider as LLMProvider,
      summary: session.custom_name?.trim() || '',
      createdAt: session.created_at ?? null,
      updatedAt: session.updated_at ?? null,
      lastActivity: session.updated_at ?? session.created_at ?? null,
      isArchived: Boolean(session.isArchived),
      parentSessionId: session.parent_session_id ?? null,
      ...(isAntigravityDesktopOwned(session) ? { desktopOwned: true } : {}),
      project: project && projectPath
        ? {
            projectId: project.project_id,
            path: projectPath,
            fullPath: projectPath,
            displayName: resolveProjectDisplayName(projectPath, project.custom_project_name),
            isStarred: Boolean(project.isStarred),
            isArchived: Boolean(project.isArchived),
          }
        : null,
    };
  },

  /**
   * The sessions started under one session, for the workspace header's
   * background-work list: a PR drive's worker, a session another one created.
   * The client learns which of them are busy from the running-sessions poll.
   */
  listChildSessions(sessionId: string): ChildSessionSummary[] {
    const session = sessionsDb.getSessionById(sessionId) ?? sessionsDb.getSessionByProviderSessionId(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    return sessionsDb.listChildSessions(session.session_id).map((child) => ({
      sessionId: child.session_id,
      provider: child.provider as LLMProvider,
      summary: child.custom_name?.trim() || '',
      createdAt: child.created_at ?? null,
      lastActivity: child.updated_at ?? child.created_at ?? null,
    }));
  },

  /**
   * Detaches a child session from its parent so it becomes an independent
   * top-level session and is not re-attached by future native scans.
   */
  async detachSessionById(sessionId: string): Promise<{ sessionId: string; parentSessionId: null }> {
    const session =
      sessionsDb.getSessionById(sessionId) ?? sessionsDb.getSessionByProviderSessionId(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    sessionsDb.detachSession(session.session_id);
    await broadcastSessionUpserted(session.session_id);

    return {
      sessionId: session.session_id,
      parentSessionId: null,
    };
  },

  /**
   * Takes over an Antigravity Desktop conversation in place so Codey can
   * continue it directly via its bundled SDK without forking a second session.
   *
   * Desktop's live `~/.gemini/antigravity` files are left untouched and its
   * conversation ID is recorded in `superseded_provider_sessions` with
   * `reason = 'detached_desktop'` so Desktop polling neither duplicates nor
   * resurrects it, while keeping the canonical Codey `session_id`, title,
   * project placement, pins, and open tabs intact.
   */
  async detachDesktopSessionById(
    sessionId: string,
    options: {
      desktopHome?: string;
      projectsDir?: string;
      client?: AntigravityDesktopClient;
    } = {},
  ): Promise<DetachDesktopSessionResult> {
    const initial =
      sessionsDb.getSessionById(sessionId) ?? sessionsDb.getSessionByProviderSessionId(sessionId);
    if (!initial) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    if (initial.provider !== 'antigravity' || initial.is_ephemeral) {
      throw new AppError('Only Antigravity Desktop sessions can be detached from Desktop.', {
        code: 'DESKTOP_DETACH_UNSUPPORTED',
        statusCode: 409,
      });
    }

    const canonicalId = initial.session_id;
    const existingFlight = detachDesktopInFlight.get(canonicalId);
    if (existingFlight) {
      return existingFlight;
    }

    const work = (async (): Promise<DetachDesktopSessionResult> => {
      const session = sessionsDb.getSessionById(canonicalId);
      if (!session) {
        throw new AppError(`Session "${sessionId}" was not found.`, {
          code: 'SESSION_NOT_FOUND',
          statusCode: 404,
        });
      }

      const nativeId = session.provider_session_id;
      const hasSdkMetadata = Boolean(
        nativeId && (await antigravitySessionStore.read(nativeId).catch(() => null)),
      );
      const isDesktopOwned = Boolean(nativeId)
        && !hasSdkMetadata
        && (
          isDesktopTranscriptPath(session.jsonl_path, options.desktopHome)
          || (await hasDesktopConversation(nativeId!, options.desktopHome))
        );

      if (!isDesktopOwned) {
        return {
          sessionId: session.session_id,
          providerSessionId: session.provider_session_id ?? null,
          desktopOwned: false,
          alreadyDetached: true,
        };
      }

      if (chatRunRegistry.isProcessing(session.session_id)) {
        throw new AppError('Stop this session before detaching it from Antigravity Desktop.', {
          code: 'SESSION_BUSY',
          statusCode: 409,
        });
      }

      const desktopSummary = await readDesktopConversationSummary(nativeId!, {
        desktopHome: options.desktopHome,
        projectsDir: options.projectsDir,
        client: options.client,
      }).catch(() => null);
      if (desktopSummary?.running) {
        throw new AppError(
          'Wait for Antigravity Desktop to finish its current turn before detaching this session.',
          {
            code: 'SESSION_BUSY',
            statusCode: 409,
          },
        );
      }

      const materialized = await materializeAntigravityDesktopSessionForSdk({
        desktopConversationId: nativeId!,
        jsonlPath: session.jsonl_path,
        projectPath: session.project_path,
        title: session.custom_name,
        createdAt: session.created_at,
        mode: 'detach',
        desktopHome: options.desktopHome,
        projectsDir: options.projectsDir,
        client: options.client,
      });

      const transcriptStat = await fsp.stat(materialized.jsonlPath).catch(() => null);
      const transcriptMs = transcriptStat?.mtimeMs ?? Date.now();
      const existingUpdatedMs = session.updated_at ? Date.parse(session.updated_at) : Number.NaN;
      const repointedAt = new Date(
        Number.isFinite(existingUpdatedMs) ? Math.max(transcriptMs, existingUpdatedMs) : transcriptMs,
      ).toISOString();

      const db = getConnection();
      try {
        db.transaction(() => {
          sessionsDb.markProviderSessionSuperseded({
            providerSessionId: nativeId!,
            provider: 'antigravity',
            sessionId: session.session_id,
            jsonlPath: null,
            reason: 'detached_desktop',
          });
          sessionsDb.repointSessionToProviderSession(session.session_id, {
            providerSessionId: materialized.providerSessionId,
            jsonlPath: materialized.jsonlPath,
            updatedAt: repointedAt,
          });
          if (!session.model && materialized.detectedModel) {
            sessionsDb.setSessionModel(session.session_id, materialized.detectedModel);
          }
          if (!session.effort && materialized.detectedEffort) {
            sessionsDb.setSessionEffort(session.session_id, materialized.detectedEffort);
          }
        })();
      } catch (error) {
        await fsp.rm(antigravitySessionStore.directory(materialized.providerSessionId), {
          recursive: true,
          force: true,
        }).catch(() => undefined);
        throw error;
      }

      sessionHistoryCache.invalidate(session.session_id);
      await broadcastSessionUpserted(session.session_id);

      return {
        sessionId: session.session_id,
        providerSessionId: materialized.providerSessionId,
        desktopOwned: false,
        alreadyDetached: false,
      };
    })().finally(() => {
      detachDesktopInFlight.delete(canonicalId);
    });

    detachDesktopInFlight.set(canonicalId, work);
    return work;
  },

  /**
   * Returns archived sessions with enough project metadata for the sidebar to
   * group, filter, open, and restore them without a per-row follow-up query.
   */
  listArchivedSessions(): ArchivedSessionListItem[] {
    const archivedSessions = sessionsDb.getArchivedSessions();
    const projectCache = new Map<string, ReturnType<typeof projectsDb.getProjectPath>>();

    return archivedSessions.map((session) => {
      const projectPath = session.project_path?.trim() ? session.project_path : null;
      let project = null;

      if (projectPath) {
        if (!projectCache.has(projectPath)) {
          projectCache.set(projectPath, projectsDb.getProjectPath(projectPath));
        }
        project = projectCache.get(projectPath) ?? null;
      }

      return {
        sessionId: session.session_id,
        provider: session.provider as LLMProvider,
        projectId: project?.project_id ?? null,
        projectPath,
        projectDisplayName: resolveProjectDisplayName(projectPath, project?.custom_project_name),
        sessionTitle: session.custom_name?.trim() || session.session_id,
        createdAt: session.created_at ?? null,
        updatedAt: session.updated_at ?? null,
        lastActivity: session.updated_at ?? session.created_at ?? null,
        isProjectArchived: Boolean(project?.isArchived),
        parentSessionId: session.parent_session_id ?? null,
        ...(isAntigravityDesktopOwned(session) ? { desktopOwned: true } : {}),
      };
    });
  },

  /**
   * Archives or permanently deletes one persisted session row by id.
   *
   * Soft-delete mirrors the project behavior by toggling `isArchived` so the
   * row disappears from active lists but remains restorable. Archiving a parent
   * session archives its active descendant child sessions together atomically.
   * Force-delete optionally removes the transcript file before deleting the
   * database row.
   */
  /**
   * How many of these sessions hold native Codex history, which only the Codex
   * app can delete. Projects calls this before removing a project's
   * transcripts, so it can refuse before anything is gone.
   */
  async countNativeCodexSessions(sessions: Array<{
    session_id: string;
    provider: string;
    provider_session_id: string | null;
  }>): Promise<number> {
    let count = 0;
    for (const session of sessions) {
      if (await hasNativeCodexThread(session)) {
        count += 1;
      }
    }
    return count;
  },

  async deleteOrArchiveSessionById(
    sessionId: string,
    options: {
      force?: boolean;
      deletedFromDisk?: boolean;
      skipMemory?: boolean;
    } = {},
  ): Promise<{
    sessionId: string;
    action: 'archived' | 'deleted';
    deletedFromDisk: boolean;
    archivedSessionIds?: string[];
    memorySkipped?: true;
  }> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    if (!options.force) {
      if (session.is_ephemeral) {
        const destroyed = await this.destroySideChatSession(session.session_id);
        return {
          sessionId: session.session_id,
          action: 'deleted',
          deletedFromDisk: destroyed.deletedFromDisk,
        };
      }
      const descendants = sessionsDb.getDescendantSessionIds(session.session_id, { activeOnly: true });
      const runningDescendant = descendants.find((targetId) => chatRunRegistry.isProcessing(targetId));
      if (runningDescendant) {
        throw new AppError('Stop running child sessions before archiving this session.', {
          code: 'SESSION_BUSY',
          statusCode: 409,
        });
      }
      const archivedSessionIds = [session.session_id, ...descendants];
      const db = getConnection();
      db.transaction(() => {
        for (const targetId of archivedSessionIds) {
          if (options.skipMemory) memoryArchiveDb.archiveWithoutMemory(targetId);
          else sessionsDb.updateSessionIsArchived(targetId, true);
        }
      })();
      broadcastSessionsArchived(archivedSessionIds);
      // Mirror archive transitions back to Antigravity Desktop for Desktop-owned sessions.
      for (const targetId of archivedSessionIds) {
        const target = sessionsDb.getSessionById(targetId);
        if (target?.provider === 'antigravity'
          && target.provider_session_id
          && isDesktopTranscriptPath(target.jsonl_path)) {
          await antigravityDesktopClient.updateConversation(target.provider_session_id, { archived: true }).catch(() => undefined);
        }
      }
      return {
        sessionId: session.session_id,
        action: 'archived',
        deletedFromDisk: false,
        archivedSessionIds,
        ...(options.skipMemory ? { memorySkipped: true as const } : {}),
      };
    }

    if (options.force && session.is_ephemeral) {
      const destroyed = await this.destroySideChatSession(session.session_id);
      return {
        sessionId: session.session_id,
        action: 'deleted',
        deletedFromDisk: destroyed.deletedFromDisk,
      };
    }

    if (options.deletedFromDisk && await hasNativeCodexThread(session)) {
      throw new AppError('Permanently delete this native session in Codex app. Deleting its JSONL export does not delete its history safely.', {
        code: 'CODEX_NATIVE_DELETE_UNSUPPORTED',
        statusCode: 409,
      });
    }

    const isAntigravityDesktopSession = session.provider === 'antigravity'
      && Boolean(session.provider_session_id)
      && isDesktopTranscriptPath(session.jsonl_path);

    let removedFromDisk = false;
    if (options.deletedFromDisk) {
      const adapter = providerRegistry.listProviders().find(provider => provider.id === session.provider)?.sessions;
      if (adapter?.deletePersistedSession && session.provider_session_id) {
        if (chatRunRegistry.isProcessing(sessionId)) {
          throw new AppError('Stop this session before deleting its SDK state.', {
            code: 'SESSION_BUSY', statusCode: 409,
          });
        }
        removedFromDisk = await adapter.deletePersistedSession(session.provider_session_id);
      }
      // Never unlink a live Antigravity Desktop transcript_full.jsonl directly;
      // permanent deletion for Desktop sessions is performed via DeleteConversation above.
      if (!isAntigravityDesktopSession) {
        // Every file the conversation has lived in, not just the one the row
        // points at now: editing a message on a provider that rewinds by
        // branching moves the session onto a copy and leaves the earlier
        // transcript behind. Deleting only the current one would leave the
        // replaced turns on disk, and unreachable through the app.
        const transcripts = [
          ...(session.jsonl_path ? [session.jsonl_path] : []),
          ...sessionsDb.getSupersededTranscriptPaths(sessionId),
        ];
        for (const transcript of transcripts) {
          removedFromDisk = (await removeFileIfExists(transcript)) || removedFromDisk;
        }
      }
    }

    if ((session.provider !== 'codex' && !isAntigravityDesktopSession) || options.deletedFromDisk) {
      sessionsDb.clearSupersededProviderSessions(sessionId);
    }
    const deleted = sessionsDb.deleteSessionById(sessionId);
    if (!deleted) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }
    if ((session.provider === 'codex' || isAntigravityDesktopSession) && session.provider_session_id) {
      // Native discovery polls the authoritative index. Keep a local exclusion
      // after a user deletes this Codey row, or it would reappear on the next
      // poll (or if Desktop wasn't running during permanent delete).
      sessionsDb.markProviderSessionSuperseded({
        providerSessionId: session.provider_session_id,
        provider: session.provider, sessionId, jsonlPath: null,
      });
    }

    return {
      sessionId,
      action: 'deleted',
      deletedFromDisk: removedFromDisk,
    };
  },

  /**
   * Restores one archived session back into the active sidebar lists.
   */
  restoreSessionById(sessionId: string): { sessionId: string; isArchived: false } {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    sessionsDb.updateSessionIsArchived(sessionId, false);
    if (session.provider === 'antigravity'
      && session.provider_session_id
      && isDesktopTranscriptPath(session.jsonl_path)) {
      void antigravityDesktopClient.updateConversation(session.provider_session_id, { archived: false }).catch(() => undefined);
    }
    return { sessionId, isArchived: false };
  },

  /**
   * Renames one session by id without requiring the caller to pass provider.
   */
  renameSessionById(sessionId: string, summary: string): { sessionId: string; summary: string } {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    sessionsDb.updateSessionCustomName(sessionId, summary);
    if (session.provider === 'antigravity'
      && session.provider_session_id
      && isDesktopTranscriptPath(session.jsonl_path)) {
      void antigravityDesktopClient.updateConversation(session.provider_session_id, { title: summary }).catch(() => undefined);
    }
    return { sessionId, summary };
  },
};

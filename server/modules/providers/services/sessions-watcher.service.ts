import os from 'node:os';
import path from 'node:path';
import { promises as fsPromises } from 'node:fs';

import chokidar, { type FSWatcher } from 'chokidar';

import { sessionsDb } from '@/modules/database/index.js';
import { sessionHistoryCache } from '@/modules/providers/services/session-history-cache.service.js';
import { sessionSynchronizerService } from '@/modules/providers/services/session-synchronizer.service.js';
import {
  passOnClaudeDesktopArchive,
  synchronizeClaudeDesktopArchive,
} from '@/modules/providers/list/claude/claude-desktop-archive.service.js';
import { retireClaudeProcessesOpenedElsewhere } from '@/modules/providers/list/claude/claude-runtime.provider.js';
import { readForeignRegistrationSessionId } from '@/modules/providers/list/claude/claude-session-owner.service.js';
import { synchronizeCodexDaemonSessions, synchronizeCodexSessionIndex } from '@/modules/providers/list/codex/codex-session-synchronizer.provider.js';
import { synchronizeAntigravityDesktopSessions } from '@/modules/providers/list/antigravity/antigravity-sessions.provider.js';
import { broadcastSessionsArchived, broadcastSessionUpsertedBatch } from '@/modules/websocket/index.js';
import { copilotSessionsRoot } from '@/modules/providers/list/copilot/copilot-settings.service.js';
import { resolveCodexHomeDirectory } from '@/shared/index.js';
import { antigravityDesktopHome, antigravityHome } from '@/modules/providers/list/antigravity/antigravity-settings.service.js';
import type { LLMProvider } from '@/shared/index.js';

type WatcherEventType = 'add' | 'change';

const PROVIDER_WATCH_PATHS: Array<{ provider: LLMProvider; rootPath: string }> = [
  { provider: 'antigravity', rootPath: path.join(antigravityHome(), 'sessions') },
  {
    provider: 'claude',
    rootPath: path.join(os.homedir(), '.claude', 'projects'),
  },
  {
    provider: 'cursor',
    rootPath: path.join(os.homedir(), '.cursor', 'projects'),
  },
  {
    provider: 'codex',
    rootPath: path.join(resolveCodexHomeDirectory(), 'sessions'),
  },
  {
    provider: 'opencode',
    rootPath: path.join(os.homedir(), '.local', 'share', 'opencode'),
  },
  { provider: 'copilot', rootPath: copilotSessionsRoot() },
];

/**
 * What the watcher never descends into or reports. These used to be glob
 * strings, which chokidar v4 no longer understands: it takes a path, a RegExp
 * or a function, so the globs matched nothing and every file under every
 * provider root was watched and, with polling, stat()ed every interval (#1156).
 */
const IGNORED_DIRECTORY_NAMES = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  // Claude writes a subagent's transcript and large tool outputs here. The
  // synchronizer skips them already (#880); ignoring them here keeps the
  // watcher from walking them at all.
  'subagents',
  'tool-results',
]);
const IGNORED_FILE_NAMES = new Set(['.DS_Store']);
const IGNORED_FILE_SUFFIXES = ['.tmp', '.swp'];

/**
 * Builds chokidar's `ignored` matcher for one watch root.
 *
 * Only the part of the path below `rootPath` is checked, so a home directory
 * that happens to sit under `/build` or `/dist` cannot hide a whole provider.
 *
 * Exported for the providers module's tests, which run it against chokidar on
 * a real directory tree.
 */
export function createWatcherIgnoredMatcher(rootPath: string): (filePath: string) => boolean {
  return (filePath: string) => {
    const relativePath = path.relative(rootPath, filePath);
    // Outside the root is `..` as a whole component, or an absolute result
    // (another drive on Windows). A child called `..archive` is still inside.
    const isOutsideRoot = relativePath === '..'
      || relativePath.startsWith(`..${path.sep}`)
      || path.isAbsolute(relativePath);
    if (!relativePath || isOutsideRoot) {
      return false;
    }

    const segments = relativePath.split(path.sep);
    const baseName = segments[segments.length - 1];
    if (IGNORED_FILE_NAMES.has(baseName) || IGNORED_FILE_SUFFIXES.some((suffix) => baseName.endsWith(suffix))) {
      return true;
    }

    // Only Google's own binary SDK state is excluded, not folders called "sdk"
    // in the other providers' trees.
    const isGoogleState = path.resolve(rootPath) === path.join(antigravityHome(), 'sessions')
      && segments[1] === 'sdk';
    // Beside its transcript, Copilot keeps each session's files, checkpoints and file snapshots.
    const isCopilotState = path.resolve(rootPath) === copilotSessionsRoot()
      && segments.length > 1 && segments[1] !== 'events.jsonl';
    return isGoogleState || isCopilotState || segments.some((segment) => IGNORED_DIRECTORY_NAMES.has(segment));
  };
}

const PROJECTS_UPDATE_DEBOUNCE_MS = 500;
const PROJECTS_UPDATE_MAX_WAIT_MS = 2_000;
// How often Claude Desktop's session records on this computer are checked for archives.
const CLAUDE_DESKTOP_ARCHIVE_POLL_MS = 10_000;

const watchers: FSWatcher[] = [];
let codexIndexPoll: ReturnType<typeof setInterval> | null = null;
let antigravityDesktopPoll: ReturnType<typeof setInterval> | null = null;
let claudeDesktopArchivePoll: ReturnType<typeof setInterval> | null = null;
let claudeDesktopArchivePass: Promise<void> | null = null;

type PendingWatcherUpdate = {
  providers: Set<LLMProvider>;
  changeTypes: Set<WatcherEventType>;
  /**
   * Provider-native session ids reported by the synchronizers. They are
   * translated back to app-facing session rows at flush time, because the
   * transcript file names on disk only ever contain provider ids.
   */
  updatedSessionIds: Set<string>;
};

let pendingWatcherUpdate: PendingWatcherUpdate | null = null;
let pendingWatcherUpdateStartedAt: number | null = null;
let pendingWatcherFlushTimer: ReturnType<typeof setTimeout> | null = null;
let watcherRefreshInFlight = false;
let watcherRescheduleAfterRefresh = false;

/**
 * Filters watcher events to provider-specific session artifact file types.
 */
function isWatcherTargetFile(provider: LLMProvider, filePath: string): boolean {
  if (provider === 'opencode') {
    return path.basename(filePath) === 'opencode.db';
  }

  return filePath.endsWith('.jsonl');
}

function clearPendingWatcherFlushTimer(): void {
  if (pendingWatcherFlushTimer) {
    clearTimeout(pendingWatcherFlushTimer);
    pendingWatcherFlushTimer = null;
  }
}

function schedulePendingWatcherFlush(): void {
  if (!pendingWatcherUpdate) {
    return;
  }

  const now = Date.now();
  if (pendingWatcherUpdateStartedAt === null) {
    pendingWatcherUpdateStartedAt = now;
  }

  const elapsed = now - pendingWatcherUpdateStartedAt;
  const remainingMaxWait = Math.max(0, PROJECTS_UPDATE_MAX_WAIT_MS - elapsed);
  const delay = Math.min(PROJECTS_UPDATE_DEBOUNCE_MS, remainingMaxWait);

  clearPendingWatcherFlushTimer();
  pendingWatcherFlushTimer = setTimeout(() => {
    void flushPendingWatcherUpdate();
  }, delay);
}

function queuePendingWatcherUpdate(
  eventType: WatcherEventType,
  provider: LLMProvider,
  updatedSessionId: string | null
): void {
  if (!pendingWatcherUpdate) {
    pendingWatcherUpdate = {
      providers: new Set<LLMProvider>(),
      changeTypes: new Set<WatcherEventType>(),
      updatedSessionIds: new Set<string>(),
    };
  }

  pendingWatcherUpdate.providers.add(provider);
  pendingWatcherUpdate.changeTypes.add(eventType);
  if (updatedSessionId) {
    pendingWatcherUpdate.updatedSessionIds.add(updatedSessionId);
  }

  schedulePendingWatcherFlush();
}

async function flushPendingWatcherUpdate(): Promise<void> {
  clearPendingWatcherFlushTimer();

  if (!pendingWatcherUpdate) {
    return;
  }

  if (watcherRefreshInFlight) {
    watcherRescheduleAfterRefresh = true;
    return;
  }

  const queuedUpdate = pendingWatcherUpdate;
  pendingWatcherUpdate = null;
  pendingWatcherUpdateStartedAt = null;
  watcherRefreshInFlight = true;

  try {
    // Per-session deltas instead of full project snapshots: an upsert of one
    // session can never clobber unrelated client state, so the frontend needs
    // no "suppress updates while a run is active" protection logic.
    await broadcastSessionUpsertedBatch(queuedUpdate.updatedSessionIds);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Session watcher refresh failed while broadcasting session_upserted', { error: message });
  } finally {
    watcherRefreshInFlight = false;

    if (pendingWatcherUpdate || watcherRescheduleAfterRefresh) {
      watcherRescheduleAfterRefresh = false;
      schedulePendingWatcherFlush();
    }
  }
}

/**
 * Handles file watcher updates and triggers provider file-level synchronization.
 */
async function onUpdate(
  eventType: WatcherEventType,
  filePath: string,
  provider: LLMProvider
): Promise<void> {
  if (!isWatcherTargetFile(provider, filePath)) {
    return;
  }

  try {
    if (provider === 'codex'
      && path.resolve(filePath) === path.join(resolveCodexHomeDirectory(), 'session_index.jsonl')) {
      for (const sessionId of await synchronizeCodexSessionIndex()) {
        queuePendingWatcherUpdate(eventType, provider, sessionId);
      }
      return;
    }
    const result = await sessionSynchronizerService.synchronizeProviderFile(provider, filePath);
    if (!result.indexed) {
      return;
    }

    console.log(`Session synchronization triggered by ${eventType} event for provider "${provider}"`, {
      filePath,
      sessionId: result.sessionId,
    });
    queuePendingWatcherUpdate(eventType, provider, result.sessionId);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Session watcher sync failed for provider "${provider}"`, {
      eventType,
      filePath,
      error: message,
    });
  }
}

const claudeRegistrationSessionByFile = new Map<string, string>();

function invalidateForeignClaudeHistory(providerSessionId: string): void {
  sessionHistoryCache.invalidate(providerSessionId);
  const appSession = sessionsDb.getSessionByProviderSessionId(providerSessionId);
  if (appSession && appSession.session_id !== providerSessionId) {
    sessionHistoryCache.invalidate(appSession.session_id);
  }
}

/**
 * Handles a Claude Code process registration that was written or rewritten.
 * Claude Desktop and terminal processes rewrite theirs as they start, begin a
 * turn and end one, so the session is refreshed at once instead of on the
 * transcript poll: an open tab picks up the turn and follows it (the Claude
 * runtime's prepareObservation), and cached history re-evaluates whether any
 * background agents are still running. An idle process Codey kept for the
 * session is retired, since the session now continues elsewhere.
 */
async function onClaudeRegistration(filePath: string): Promise<void> {
  const providerSessionId = await readForeignRegistrationSessionId(filePath);
  const previousSessionId = claudeRegistrationSessionByFile.get(filePath);
  if (!providerSessionId) {
    if (previousSessionId) {
      claudeRegistrationSessionByFile.delete(filePath);
      invalidateForeignClaudeHistory(previousSessionId);
      queuePendingWatcherUpdate('change', 'claude', previousSessionId);
    }
    return;
  }
  if (previousSessionId && previousSessionId !== providerSessionId) {
    invalidateForeignClaudeHistory(previousSessionId);
    queuePendingWatcherUpdate('change', 'claude', previousSessionId);
  }
  claudeRegistrationSessionByFile.set(filePath, providerSessionId);
  invalidateForeignClaudeHistory(providerSessionId);
  retireClaudeProcessesOpenedElsewhere(providerSessionId);
  queuePendingWatcherUpdate('change', 'claude', providerSessionId);
}

/**
 * Handles a removed Claude Code process registration (`<pid>.json` unlinked on
 * exit). Invalidates the cached transcript so unreported background tasks drop
 * from `running` to `stopped` immediately.
 */
function onClaudeRegistrationUnlink(filePath: string): void {
  const providerSessionId = claudeRegistrationSessionByFile.get(filePath);
  if (!providerSessionId) {
    return;
  }
  claudeRegistrationSessionByFile.delete(filePath);
  invalidateForeignClaudeHistory(providerSessionId);
  queuePendingWatcherUpdate('change', 'claude', providerSessionId);
}

/**
 * One pass of the Claude Desktop archive sync: carries what Desktop archived
 * or restored since the last pass into this computer's index, then passes on
 * the changes to sessions Desktop runs on other machines. A pass still under
 * way when the next is due is not started again.
 */
function synchronizeClaudeDesktopArchiveOnce(): Promise<void> {
  claudeDesktopArchivePass ??= (async () => {
    try {
      const { passOn } = await synchronizeClaudeDesktopArchive();
      await passOnClaudeDesktopArchive({ immediately: passOn });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn('[Claude] Claude Desktop archive sync failed:', message);
    }
  })().finally(() => {
    claudeDesktopArchivePass = null;
  });
  return claudeDesktopArchivePass;
}

/**
 * Watches the registrations Claude Code processes keep in
 * `~/.claude/sessions/<pid>.json`. The directory holds one small file per
 * running process, so it is watched through file system events, not polled.
 */
async function watchClaudeRegistrations(): Promise<void> {
  const directory = path.join(os.homedir(), '.claude', 'sessions');
  try {
    await fsPromises.mkdir(directory, { recursive: true });
    // Seed existing registrations quietly so a process that was already up
    // before Codey started still invalidates history when it later exits.
    try {
      const existing = await fsPromises.readdir(directory);
      await Promise.all(existing.map(async (name) => {
        const filePath = path.join(directory, name);
        const providerSessionId = await readForeignRegistrationSessionId(filePath);
        if (providerSessionId) {
          claudeRegistrationSessionByFile.set(filePath, providerSessionId);
        }
      }));
    } catch {
      // Best-effort initial seed.
    }
    const watcher = chokidar.watch(directory, {
      persistent: true,
      ignoreInitial: true,
      depth: 0,
    });
    watcher
      .on('add', (filePath: string) => { void onClaudeRegistration(filePath); })
      .on('change', (filePath: string) => { void onClaudeRegistration(filePath); })
      .on('unlink', (filePath: string) => { onClaudeRegistrationUnlink(filePath); })
      .on('error', (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        console.error('Claude registration watcher error', { error: message });
      });
    watchers.push(watcher);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Failed to watch Claude Code registrations', { directory, error: message });
  }
}

/**
 * Used by the server bootstrap to start provider watchers and initial DB synchronization.
 */
export async function initializeSessionsWatcher(): Promise<void> {
  console.log('Setting up session watchers');

  const initialSync = await sessionSynchronizerService.synchronizeSessions();
  console.log('Initial session synchronization complete', {
    processedByProvider: initialSync.processedByProvider,
    prunedOrphans: initialSync.prunedOrphans,
    failures: initialSync.failures,
  });

  // Paginated desktop threads need not create/change a JSONL at all. Keep
  // their native index visible without resuming threads or acquiring writers.
  if (!codexIndexPoll) {
    codexIndexPoll = setInterval(() => {
      void synchronizeCodexDaemonSessions()
        .then(({ changed }) => broadcastSessionUpsertedBatch(changed))
        .catch((error: unknown) => console.warn('[Codex] Desktop index refresh failed:', error instanceof Error ? error.message : String(error)));
    }, 6_000);
    codexIndexPoll.unref();
  }

  // Antigravity Desktop conversations live in `~/.gemini/antigravity` and are
  // indexed from `conversation_summaries.db` + `ConversationService`. Poll
  // periodically so new sessions, renames, and archive transitions appear in
  // Codey without interfering with Desktop's live language_server.
  if (!antigravityDesktopPoll) {
    antigravityDesktopPoll = setInterval(() => {
      void synchronizeAntigravityDesktopSessions()
        .then(({ changed, archived }) => {
          if (archived.length > 0) broadcastSessionsArchived(archived);
          if (changed.length > 0) return broadcastSessionUpsertedBatch(changed);
          return undefined;
        })
        .catch((error: unknown) => console.warn('[Antigravity] Desktop index refresh failed:', error instanceof Error ? error.message : String(error)));
    }, 6_000);
    antigravityDesktopPoll.unref();
  }

  // Claude Desktop's archive lives in its own files on the computer it runs on.
  if (!claudeDesktopArchivePoll) {
    void synchronizeClaudeDesktopArchiveOnce();
    claudeDesktopArchivePoll = setInterval(() => {
      void synchronizeClaudeDesktopArchiveOnce();
    }, CLAUDE_DESKTOP_ARCHIVE_POLL_MS);
    claudeDesktopArchivePoll.unref();
  }

  for (const { provider, rootPath } of PROVIDER_WATCH_PATHS) {
    try {
      await fsPromises.mkdir(rootPath, { recursive: true });

      const watchPaths = provider === 'codex'
        ? [rootPath, path.join(resolveCodexHomeDirectory(), 'session_index.jsonl')]
        : rootPath;
      const watcher = chokidar.watch(watchPaths, {
        ignored: createWatcherIgnoredMatcher(rootPath),
        persistent: true,
        ignoreInitial: true,
        followSymlinks: false,
        depth: 6,
        // Polling reaches filesystems that native events cannot: WSL's /mnt/c,
        // network shares, some container mounts. Where native events do work,
        // chokidar's own CHOKIDAR_USEPOLLING=false overrides this and a finished
        // turn reaches the sidebar at once instead of up to 6 s later.
        usePolling: true,
        interval: 6_000,
        binaryInterval: 6_000,
      });

      watcher
        .on('add', (filePath: string) => {
          void onUpdate('add', filePath, provider);
        })
        .on('change', (filePath: string) => {
          void onUpdate('change', filePath, provider);
        })
        .on('error', (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          console.error(`Session watcher error for provider "${provider}"`, { error: message });
        });

      watchers.push(watcher);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Failed to initialize session watcher for provider "${provider}"`, {
        rootPath,
        error: message,
      });
    }
  }

  await watchClaudeRegistrations();
  await watchAntigravityDesktopBrain();
}

/**
 * Watches Antigravity Desktop's brain transcripts (`~/.gemini/antigravity/brain/<uuid>/.system_generated/logs/transcript_full.jsonl`)
 * only when `~/.gemini/antigravity/brain` already exists on this host, so
 * headless nodes without Antigravity Desktop never create spurious `~/.gemini` directories.
 */
async function watchAntigravityDesktopBrain(): Promise<void> {
  const brainDir = path.join(antigravityDesktopHome(), 'brain');
  try {
    const info = await fsPromises.stat(brainDir);
    if (!info.isDirectory()) return;
  } catch {
    return;
  }

  try {
    const watcher = chokidar.watch(brainDir, {
      ignored: (filePath: string) => {
        const relativePath = path.relative(brainDir, filePath);
        if (!relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
          return false;
        }
        const segments = relativePath.split(path.sep);
        // Only descend into `<uuid>/.system_generated/logs/transcript_full.jsonl`.
        if (segments.length === 1) return !/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(segments[0]);
        if (segments.length === 2) return segments[1] !== '.system_generated';
        if (segments.length === 3) return segments[2] !== 'logs';
        if (segments.length === 4) return segments[3] !== 'transcript_full.jsonl';
        return true;
      },
      persistent: true,
      ignoreInitial: true,
      followSymlinks: false,
      depth: 4,
      usePolling: true,
      interval: 6_000,
      binaryInterval: 6_000,
    });

    watcher
      .on('add', (filePath: string) => { void onUpdate('add', filePath, 'antigravity'); })
      .on('change', (filePath: string) => { void onUpdate('change', filePath, 'antigravity'); })
      .on('error', (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        console.error('Antigravity Desktop brain watcher error', { error: message });
      });

    watchers.push(watcher);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Failed to watch Antigravity Desktop brain directory', { brainDir, error: message });
  }
}

/**
 * Used by server shutdown and provider tests to stop all session watchers.
 */
export async function closeSessionsWatcher(): Promise<void> {
  clearPendingWatcherFlushTimer();
  if (codexIndexPoll) clearInterval(codexIndexPoll);
  codexIndexPoll = null;
  if (antigravityDesktopPoll) clearInterval(antigravityDesktopPoll);
  antigravityDesktopPoll = null;
  if (claudeDesktopArchivePoll) clearInterval(claudeDesktopArchivePoll);
  claudeDesktopArchivePoll = null;

  await Promise.all(
    watchers.map(async (watcher) => {
      try {
        await watcher.close();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error('Failed to close session watcher', { error: message });
      }
    })
  );
  watchers.length = 0;
  claudeRegistrationSessionByFile.clear();
  pendingWatcherUpdate = null;
  pendingWatcherUpdateStartedAt = null;
  watcherRefreshInFlight = false;
  watcherRescheduleAfterRefresh = false;
}

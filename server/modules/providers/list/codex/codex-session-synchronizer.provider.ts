import path from 'node:path';
import { access, readFile } from 'node:fs/promises';

import { appConfigDb, sessionsDb } from '@/modules/database/index.js';
import { connectCodexNativeClient } from '@/modules/providers/list/codex/codex-native-client.service.js';
import {
  readCodexHistoryMode,
  readCodexThreadForkedFromId,
  readCodexThreadName,
} from '@/modules/providers/list/codex/codex-thread-storage.repository.js';
import { applyDiscoveredSessionParent } from '@/modules/providers/services/session-lineage.service.js';
import {
  buildLookupMap,
  extractFirstValidJsonlData,
  findFilesRecursivelyCreatedAfter,
  normalizeSessionName,
  readFileTimestamps,
  resolveCodexHomeDirectory,
} from '@/shared/index.js';
import type { IProviderSessionSynchronizer } from '@/shared/index.js';

type ParsedSession = {
  sessionId: string;
  projectPath: string;
  sessionName?: string;
  parentSessionId?: string;
};

const CODEX_PARENTS_INDEXED_KEY = 'codex_sessions_parents_indexed_v1';

let daemonSyncInFlight: Promise<{ known: Set<string>; changed: string[] }> | null = null;

function extractCodexParentFromMetaPayload(payload: Record<string, unknown> | undefined): string | undefined {
  if (!payload) return undefined;
  const forkedFromId = typeof payload.forked_from_id === 'string' ? payload.forked_from_id.trim() : '';
  if (forkedFromId) return forkedFromId;
  const historyBase = payload.history_base && typeof payload.history_base === 'object'
    ? payload.history_base as Record<string, unknown>
    : undefined;
  const baseThreadId = typeof historyBase?.thread_id === 'string' ? historyBase.thread_id.trim() : '';
  return baseThreadId || undefined;
}

function readCodexNameIndex(): Promise<Map<string, string>> {
  return buildLookupMap(
    path.join(resolveCodexHomeDirectory(), 'session_index.jsonl'), 'id', 'thread_name', 'last',
  );
}

async function refreshIndexedNames(nameMap: Map<string, string>, nativeIds = new Set<string>()): Promise<string[]> {
  const changed: string[] = [];
  for (const [providerId, indexedName] of nameMap) {
    if (nativeIds.has(providerId) || !indexedName.trim()) continue;
    const existing = sessionsDb.getSessionByProviderSessionId(providerId);
    if (!existing || existing.provider !== 'codex' || existing.isArchived || existing.is_ephemeral
      || existing.custom_name_source === 'user') continue;
    const name = normalizeSessionName(
      await readCodexThreadName(providerId) || indexedName, 'Untitled Codex Session',
    );
    if (sessionsDb.updateSessionSyncedName(existing.session_id, name)) changed.push(existing.session_id);
  }
  return changed;
}

/**
 * Used by the provider watcher for name-index-only changes. Renaming in Codex
 * need not touch a rollout or create a file past the discovery birthtime cursor.
 * Only existing active rows are refreshed; local renames and removed sessions
 * are never overwritten or re-created by this metadata-only path.
 */
export async function synchronizeCodexSessionIndex(): Promise<string[]> {
  return refreshIndexedNames(await readCodexNameIndex());
}

/**
 * Used by the Codex synchronizer and the provider watcher. Desktop threads may
 * exist in paginated storage before any JSONL is exported, so discover them
 * through the owning daemon or a native read-only stdio connection as well as
 * the legacy filesystem scan. All platforms use the same discovery path.
 */
export async function synchronizeCodexDaemonSessions(): Promise<{ known: Set<string>; changed: string[] }> {
  if (daemonSyncInFlight) return daemonSyncInFlight;
  daemonSyncInFlight = synchronizeDaemonIndex().finally(() => { daemonSyncInFlight = null; });
  return daemonSyncInFlight;
}

async function synchronizeDaemonIndex(): Promise<{ known: Set<string>; changed: string[] }> {
  const known = new Set<string>();
  const changed: string[] = [];
  const client = await connectCodexNativeClient();
  if (!client) return { known, changed };
  try {
    const nameMap = await readCodexNameIndex();
    let cursor: string | undefined;
    const seenCursors = new Set<string>();
    do {
      const result = await client.request('thread/list', {
        limit: 100,
        ...(cursor ? { cursor } : {}),
        sourceKinds: ['cli', 'vscode', 'exec', 'appServer'],
        archived: false,
        sortKey: 'updated_at',
        useStateDbOnly: true,
      });
      for (const thread of Array.isArray(result.data) ? result.data : []) {
        if (typeof thread?.id !== 'string' || typeof thread.cwd !== 'string' || !thread.cwd) continue;
        if (sessionsDb.isProviderSessionSuperseded(thread.id, 'codex')) continue;
        known.add(thread.id);
        const existing = sessionsDb.getSessionByProviderSessionId(thread.id);
        // Polling is not an instruction to undo the user's local archive or expose an ephemeral side chat.
        if (existing?.isArchived || existing?.is_ephemeral) continue;
        const nativeName = typeof thread.name === 'string' && thread.name.trim()
          ? thread.name : nameMap.get(thread.id);
        const name = existing?.custom_name_source === 'user'
          ? existing.custom_name ?? 'Untitled Codex Session'
          : normalizeSessionName(nativeName, existing?.custom_name || 'Untitled Codex Session');
        const createdAt = new Date(Number(thread.createdAt || 0) * 1000).toISOString();
        const updatedAt = new Date(Number(thread.updatedAt || thread.createdAt || 0) * 1000).toISOString();
        let transcriptPath: string | null = typeof thread.path === 'string' && thread.path ? thread.path : null;
        if (transcriptPath) {
          try { await access(transcriptPath); } catch { transcriptPath = null; }
        }
        // A removed legacy rollout can leave a stale state-db row behind.
        // Native paginated threads, unlike legacy ones, need no export.
        if (!transcriptPath && await readCodexHistoryMode(thread.id) === 'legacy') continue;
        const threadParentCandidate =
          (typeof thread.forkedFromId === 'string' && thread.forkedFromId.trim() ? thread.forkedFromId.trim() : null)
          ?? (typeof thread.forked_from_id === 'string' && thread.forked_from_id.trim() ? thread.forked_from_id.trim() : null);

        if (existing && existing.updated_at === updatedAt && existing.custom_name === name
          && existing.jsonl_path === transcriptPath && existing.project_path === thread.cwd && !existing.isArchived) {
          if (!existing.parent_session_id && existing.parent_detached !== 1) {
            const parentId = threadParentCandidate ?? await readCodexThreadForkedFromId(thread.id);
            if (await applyDiscoveredSessionParent(existing.session_id, 'codex', thread.id, parentId)) {
              changed.push(existing.session_id);
            }
          }
          continue;
        }
        const appSessionId = sessionsDb.createSession(
          thread.id, 'codex', thread.cwd, name, createdAt, updatedAt, transcriptPath,
        );
        const parentId = threadParentCandidate ?? await readCodexThreadForkedFromId(thread.id);
        await applyDiscoveredSessionParent(appSessionId, 'codex', thread.id, parentId);
        changed.push(appSessionId);
      }
      cursor = typeof result.nextCursor === 'string' ? result.nextCursor : undefined;
      if (cursor && seenCursors.has(cursor)) throw new Error('Codex repeated a thread-list cursor.');
      if (cursor) seenCursors.add(cursor);
    } while (cursor);
    if (client.ownsProcess) {
      const loaded = await client.request('thread/loaded/list', {});
      if (!Array.isArray(loaded.data) || loaded.data.length !== 0) {
        throw new Error('The native Codex index reader unexpectedly loaded a thread.');
      }
    }
    return { known, changed };
  } finally {
    await client.close();
  }
}

/**
 * Session indexer for Codex transcript artifacts.
 */
export class CodexSessionSynchronizer implements IProviderSessionSynchronizer {
  private readonly provider = 'codex' as const;
  private get codexHome(): string {
    return resolveCodexHomeDirectory();
  }

  /**
   * Scans ~/.codex/sessions and upserts discovered sessions into DB.
   */
  async synchronize(since?: Date): Promise<number> {
    let nativeIds = new Set<string>();
    try {
      nativeIds = (await synchronizeCodexDaemonSessions()).known;
    } catch (error) {
      // Preserve CLI-only discovery when a desktop daemon cannot be reached.
      // Its index is retried independently, without the JSONL birthtime cursor.
      console.warn('[Codex] Desktop session discovery unavailable:', error instanceof Error ? error.message : String(error));
    }
    const nameMap = await readCodexNameIndex();
    await refreshIndexedNames(nameMap, nativeIds);
    const files = await findFilesRecursivelyCreatedAfter(
      path.join(this.codexHome, 'sessions'),
      '.jsonl',
      since ?? null
    );

    let processed = nativeIds.size;
    for (const filePath of files) {
      const parsed = await this.processSessionFile(filePath, nameMap);
      if (!parsed || nativeIds.has(parsed.sessionId)) {
        continue;
      }

      const timestamps = await readFileTimestamps(filePath);
      const appSessionId = sessionsDb.createSession(
        parsed.sessionId,
        this.provider,
        parsed.projectPath,
        parsed.sessionName,
        timestamps.createdAt,
        timestamps.updatedAt,
        filePath
      );
      await applyDiscoveredSessionParent(appSessionId, this.provider, parsed.sessionId, parsed.parentSessionId);
      processed += 1;
    }

    if (!appConfigDb.get(CODEX_PARENTS_INDEXED_KEY)) {
      await this.backfillSessionParents();
      appConfigDb.set(CODEX_PARENTS_INDEXED_KEY, new Date().toISOString());
    }

    return processed;
  }

  /**
   * Parses and upserts one Codex session JSONL file.
   */
  async synchronizeFile(filePath: string): Promise<string | null> {
    if (!filePath.endsWith('.jsonl')) {
      return null;
    }

    const nameMap = await readCodexNameIndex();
    const parsed = await this.processSessionFile(filePath, nameMap);
    if (!parsed) {
      return null;
    }

    const timestamps = await readFileTimestamps(filePath);
    const appSessionId = sessionsDb.createSession(
      parsed.sessionId,
      this.provider,
      parsed.projectPath,
      parsed.sessionName,
      timestamps.createdAt,
      timestamps.updatedAt,
      filePath
    );
    await applyDiscoveredSessionParent(appSessionId, this.provider, parsed.sessionId, parsed.parentSessionId);
    return appSessionId;
  }

  /**
   * One-time backfill of `parent_session_id` for already-indexed Codex forks.
   */
  private async backfillSessionParents(): Promise<void> {
    for (const session of sessionsDb.getAllSessions()) {
      if (session.provider !== this.provider || session.parent_session_id || session.parent_detached === 1) {
        continue;
      }
      const nativeId = session.provider_session_id ?? session.session_id;
      let parentId: string | undefined;
      if (session.jsonl_path) {
        try {
          parentId = (await extractFirstValidJsonlData(session.jsonl_path, (rawData) => {
            const data = rawData as Record<string, unknown>;
            const payload = data.payload as Record<string, unknown> | undefined;
            if (typeof payload?.id !== 'string') return null;
            return { parentSessionId: extractCodexParentFromMetaPayload(payload) };
          }))?.parentSessionId;
        } catch {
          // Ignore missing/unreadable rollouts during backfill.
        }
      }
      if (!parentId) {
        parentId = await readCodexThreadForkedFromId(nativeId) ?? undefined;
      }
      await applyDiscoveredSessionParent(session.session_id, this.provider, nativeId, parentId);
    }
  }

  /**
   * Extracts session metadata from one Codex JSONL session file.
   */
  private async processSessionFile(
    filePath: string,
    nameMap: Map<string, string>
  ): Promise<ParsedSession | null> {
    const parsed = await extractFirstValidJsonlData(filePath, (rawData) => {
      const data = rawData as Record<string, unknown>;
      const payload = data.payload as Record<string, unknown> | undefined;
      const sessionId = typeof payload?.id === 'string' ? payload.id : undefined;
      const projectPath = typeof payload?.cwd === 'string' ? payload.cwd : undefined;

      if (!sessionId || !projectPath) {
        return null;
      }

      const parentSessionId = extractCodexParentFromMetaPayload(payload);

      return {
        sessionId,
        projectPath,
        ...(parentSessionId ? { parentSessionId } : {}),
        isSubagent: payload ? this.isSubagentSessionMeta(payload) : false,
      };
    });

    if (!parsed || parsed.isSubagent) {
      return null;
    }

    // A thread a session was edited off is left on disk on purpose, but it is
    // nobody's conversation any more. Re-indexing it would add a sidebar entry
    // for the version the user edited away from — and for a session that was
    // itself discovered from disk, whose app id is its original thread id, it
    // would hand the row back to that thread.
    if (sessionsDb.isProviderSessionSuperseded(parsed.sessionId, this.provider)) {
      return null;
    }

    // App-created sessions are keyed by an app id, so disk-discovered provider
    // ids must be resolved through the provider-id mapping first.
    const existingSession = sessionsDb.getSessionByProviderSessionId(parsed.sessionId)
      ?? sessionsDb.getSessionById(parsed.sessionId);
    if (existingSession?.isArchived) return null;
    const existingSessionName = existingSession?.custom_name;
    if (existingSession?.custom_name_source === 'user') {
      return {
        ...parsed,
        sessionName: existingSessionName ?? 'Untitled Codex Session',
      };
    }

    // A rollout change may race the daemon poll. Read native metadata first so
    // an older JSONL name cannot revert a name already updated by thread/list.
    let sessionName = await readCodexThreadName(parsed.sessionId)
      || nameMap.get(parsed.sessionId)?.trim();
    if (!sessionName && existingSessionName && existingSessionName !== 'Untitled Codex Session') {
      sessionName = existingSessionName;
    }
    if (!sessionName) {
      sessionName = await this.extractLastAgentMessageFromEnd(filePath);
    }

    return {
      ...parsed,
      sessionName: normalizeSessionName(sessionName, 'Untitled Codex Session'),
    };
  }

  /**
   * Returns true when a session_meta payload belongs to a Codex sub-agent
   * thread (Codex >=0.144 collaboration spawn_agent, review, compact, etc.).
   * Sub-agent rollouts live in the same sessions tree as user sessions, so
   * they must be skipped here to stay out of the sidebar — the Codex
   * equivalent of the Claude synchronizer's subagent transcript skip.
   * Top-level sessions carry thread_source "user" and a string source
   * ("exec"/"cli"); sub-agents carry thread_source "subagent" and an object
   * source keyed by "subagent".
   */
  private isSubagentSessionMeta(payload: Record<string, unknown>): boolean {
    if (payload.thread_source === 'subagent') {
      return true;
    }

    const source = payload.source;
    return typeof source === 'object' && source !== null && 'subagent' in source;
  }

  private async extractLastAgentMessageFromEnd(filePath: string): Promise<string | undefined> {
    try {
      const content = await readFile(filePath, 'utf8');
      const lines = content.split(/\r?\n/);

      for (let index = lines.length - 1; index >= 0; index -= 1) {
        const line = lines[index]?.trim();
        if (!line) {
          continue;
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }

        const data = parsed as Record<string, unknown>;
        const eventType = typeof data.type === 'string' ? data.type : undefined;
        const payload = data.payload as Record<string, unknown> | undefined;
        const payloadType = typeof payload?.type === 'string' ? payload.type : undefined;
        const lastAgentMessage = typeof payload?.last_agent_message === 'string'
          ? payload.last_agent_message
          : undefined;

        if (eventType === 'event_msg' && payloadType === 'task_complete' && lastAgentMessage?.trim()) {
          return lastAgentMessage;
        }
      }
    } catch {
      // Ignore missing/unreadable files so sync can continue.
    }

    return undefined;
  }
}

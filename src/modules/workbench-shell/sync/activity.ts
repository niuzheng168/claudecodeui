import { seenRecordReads } from '@/modules/workbench-shell/model/overviewModel';
import {
  mergeSeenRecords,
  readSeenRecord,
  runningEntries,
  serializeSeenRecord,
  sessionKey,
  splitSessionKey,
} from '@/modules/workbench-shell/model/workbenchModel';
import type { RunningSessionEntry } from '@/modules/workbench-shell/model/workbenchModel';
import {
  LIST_CONCURRENCY,
  SEEN_STORAGE_KEY,
  errorStatus,
  readStored,
  runLimited,
  writeStored,
} from '@/modules/workbench-shell/sync/engineCore';
import type { EngineCore, PortalSession } from '@/modules/workbench-shell/sync/engineCore';

const ACTIVITY_TIMEOUT_MS = 10_000;
/** A machine whose turn just ended lists its sessions again (titles, times), at most this often. */
const ACTIVITY_RELOAD_MS = 10_000;
/** A session archived or deleted here stays out of the Portal's answers at most this long, while its machine tells the Portal. */
const PORTAL_HIDE_MS = 120_000;
/** While the user has a session open, when they had it open is also saved this often. */
const SEEN_HEARTBEAT_MS = 30_000;
const READS_BATCH = 500;
const CHANGES_BATCH = 200;
/** Read marks wait this long to go out together. */
const READS_DELAY_MS = 2_000;
/** The machines whose sessions this browser's own read record was already sent for. */
const READS_MIGRATED_KEY = 'codey.workbench.readsMigrated.v1';

export type Activity = {
  /** Reads what the machines reported to the Portal, then asks those that do not report which sessions are busy. */
  load: () => Promise<void>;
  /** Records which session is in front of the user, and that they saw the one they left. */
  trackViewing: () => void;
  markRead: (keys: readonly string[]) => void;
  /** Leaving the page is the last time the user saw what is on it. */
  leave: () => void;
  dispose: () => void;
};

type SessionChange = { nodeId: string; sessionId: string; provider?: string; change: string };

/** The provider a change names. With it the Portal also remembers an archived session no machine reported yet, so a late report does not bring it back. */
export function changeProvider(provider: string | undefined): { provider?: string } {
  return provider === 'claude' || provider === 'codex' || provider === 'copilot' ? { provider } : {};
}

/** Removes an archived or deleted session from the Portal's activity at once, and remembers why until the Portal drops it. */
export function hidePortalSession(core: EngineCore, key: string, status: 'archived' | 'deleted'): void {
  const { portal, pins, pinLookups, unwatched, unwatchedLookups } = core.state;
  const now = Date.now();
  portal.sessions = portal.sessions.filter((entry) => sessionKey(entry.nodeId, entry.sessionId) !== key);
  portal.byKey.delete(key);
  portal.hidden.set(key, now);
  portal.lookups.set(key, { status, at: now });
  const lookup = { status: status === 'deleted' ? 'missing' : 'archived', at: now } as const;
  if (pins.includes(key)) pinLookups.set(key, lookup);
  if (unwatched.includes(key)) unwatchedLookups.set(key, { ...lookup, title: unwatchedLookups.get(key)?.title ?? '' });
}

/** Tells the Portal what was archived, restored or deleted, so every page and device drops it right away. */
export async function reportPortalChanges(core: EngineCore, changes: readonly SessionChange[]): Promise<void> {
  const { portal } = core.state;
  if (!changes.length || portal.supported !== true || portal.changesSupported === false) return;
  for (let offset = 0; offset < changes.length; offset += CHANGES_BATCH) {
    try {
      await core.portalApi.activity.applyChanges(changes.slice(offset, offset + CHANGES_BATCH));
      portal.changesSupported = true;
    } catch (error) {
      if ([404, 405].includes(errorStatus(error) ?? 0)) portal.changesSupported = false;
      return;
    }
  }
}

/** What sessions are doing, and which of it the user has seen. */
export function createActivity(core: EngineCore, options: {
  loadMachine: (nodeId: string) => Promise<void>;
  lookUpActivitySessions: () => Promise<void>;
}): Activity {
  const { state, portalApi, store } = core;
  const { portal } = state;
  let polling = false;
  let readsTimer: ReturnType<typeof setTimeout> | null = null;

  const visible = () => typeof document === 'undefined' || document.visibilityState === 'visible';

  const reloadMachine = (nodeId: string) => {
    const now = Date.now();
    if (!core.nodeById(nodeId) || now - (state.running.reloadAt.get(nodeId) ?? 0) <= ACTIVITY_RELOAD_MS) return;
    state.running.reloadAt.set(nodeId, now);
    void options.loadMachine(nodeId);
  };

  /** Sends the read marks waiting to be saved; those that fail wait for the network, those refused are dropped. */
  const saveReads = async ({ leaving = false } = {}) => {
    if (readsTimer) clearTimeout(readsTimer);
    readsTimer = null;
    const pending = [...portal.reads];
    portal.reads.clear();
    for (let index = 0; index < pending.length; index += READS_BATCH) {
      const batch = pending.slice(index, index + READS_BATCH);
      const reads = batch.map(([key, at]) => ({ ...splitSessionKey(key), at }));
      try {
        // The request outlives the page it is sent from.
        if (leaving) void portalApi.activity.markReads(reads, { keepalive: true }).catch(() => {});
        else await portalApi.activity.markReads(reads);
      } catch (error) {
        const status = errorStatus(error);
        if (status && status < 500) continue;
        for (const [key, at] of batch) {
          if (!((portal.reads.get(key) ?? 0) >= at)) portal.reads.set(key, at);
        }
      }
    }
    if (portal.reads.size && !leaving && !readsTimer) readsTimer = setTimeout(() => void saveReads(), READS_DELAY_MS * 15);
  };

  /** Records on the Portal that the user had a session of a reporting machine open at `at`; marks go out together. */
  const markReadAt = (key: string, at: number) => {
    if (!portal.nodes.has(splitSessionKey(key).nodeId)) return;
    if (!((portal.reads.get(key) ?? 0) >= at)) portal.reads.set(key, at);
    if (!((portal.marks.get(key) ?? 0) >= at)) portal.marks.set(key, at);
    const entry = portal.byKey.get(key);
    if (entry && !((entry.readAt ?? 0) >= at)) entry.readAt = at;
    if (!readsTimer) readsTimer = setTimeout(() => void saveReads(), READS_DELAY_MS);
  };

  /** Saves when sessions were last open, together with what other Workbench pages saved. */
  const saveSeen = () => {
    state.seen = mergeSeenRecords(state.seen, readSeenRecord(readStored(SEEN_STORAGE_KEY), state.seen.since));
    writeStored(SEEN_STORAGE_KEY, serializeSeenRecord(state.seen));
  };

  /**
   * Sends this browser's own record of when sessions were last open, once for
   * each machine that starts reporting, so what was already seen is not news.
   */
  const migrateReads = () => {
    let migrated: Set<string>;
    try {
      migrated = new Set(JSON.parse(readStored(READS_MIGRATED_KEY) || '[]') as string[]);
    } catch {
      migrated = new Set();
    }
    const fresh = new Set([...portal.nodes.keys()].filter((nodeId) => !migrated.has(nodeId)));
    if (!fresh.size) return;
    for (const { nodeId, sessionId, at } of seenRecordReads(state.seen, fresh)) markReadAt(sessionKey(nodeId, sessionId), at);
    writeStored(READS_MIGRATED_KEY, JSON.stringify([...migrated, ...fresh]));
  };

  const loadPortal = async () => {
    if (portal.supported === false) return;
    let data: Record<string, unknown>;
    try {
      data = await portalApi.activity.get();
    } catch (error) {
      // Without its database the Portal has no such route.
      if ([404, 405].includes(errorStatus(error) ?? 0)) portal.supported = false;
      return;
    }
    if (!data || !Array.isArray(data.sessions)) {
      // An older Portal answers with a page.
      if (portal.supported === null) portal.supported = false;
      return;
    }
    const first = portal.supported !== true;
    const previous = portal.byKey;
    portal.supported = true;
    portal.nodes = new Map((Array.isArray(data.nodes) ? data.nodes as Array<Record<string, unknown>> : [])
      .filter((node) => typeof node?.nodeId === 'string')
      .map((node) => [String(node.nodeId), node as { online: boolean; reportedAt?: number; version?: string }]));
    const sessions = (data.sessions as PortalSession[])
      .filter((entry) => typeof entry?.nodeId === 'string' && typeof entry?.sessionId === 'string' && entry.sessionId);
    const listed = new Set(sessions.map((entry) => sessionKey(entry.nodeId, entry.sessionId)));
    const now = Date.now();
    for (const [key, at] of portal.hidden) {
      if (!listed.has(key) || now - at > PORTAL_HIDE_MS) portal.hidden.delete(key);
    }
    for (const [key, lookup] of portal.lookups) {
      if (!listed.has(key) && lookup.status !== 'loading') portal.lookups.delete(key);
    }
    portal.sessions = sessions.filter((entry) => {
      const key = sessionKey(entry.nodeId, entry.sessionId);
      const status = portal.lookups.get(key)?.status;
      return !portal.hidden.has(key) && status !== 'archived' && status !== 'deleted';
    });
    portal.byKey = new Map(portal.sessions.map((entry) => [sessionKey(entry.nodeId, entry.sessionId), entry]));
    for (const [key, at] of portal.marks) {
      const entry = portal.byKey.get(key);
      if (entry && !((entry.readAt ?? 0) >= at)) entry.readAt = at;
      else portal.marks.delete(key);
    }
    if (!first) {
      // A turn that ended moved its session's time, and may have named it.
      for (const entry of portal.sessions) {
        const before = previous.get(sessionKey(entry.nodeId, entry.sessionId));
        if ((entry.turnEndedAt ?? 0) > (before?.turnEndedAt ?? 0)) reloadMachine(entry.nodeId);
      }
    }
    migrateReads();
    void options.lookUpActivitySessions();
  };

  const loadRunning = async (nodeId: string) => {
    let entries: Map<string, RunningSessionEntry> | null = null;
    try {
      const result = await core.nodeRequest<{ data?: { sessions?: RunningSessionEntry[] } }>(
        nodeId, '/api/providers/sessions/running', { timeoutMs: ACTIVITY_TIMEOUT_MS },
      );
      entries = runningEntries(result?.data?.sessions);
    } catch {
      // A machine that does not answer says nothing about its sessions.
    }
    const previous = state.running.nodes.get(nodeId);
    state.running.nodes.set(nodeId, entries);
    if (!entries) return;
    const now = Date.now();
    for (const sessionId of entries.keys()) state.running.listedAt.set(sessionKey(nodeId, sessionId), now);
    if (previous && [...previous.keys()].some((sessionId) => !entries.has(sessionId))) reloadMachine(nodeId);
  };

  const trackViewing = () => {
    const { activeRoute: route, retainedSlots } = store.getState();
    // A machine's own page picks its session by itself, in its own sidebar.
    const sessionId = route.kind === 'session' ? route.sessionId
      : route.kind === 'machine' ? retainedSlots.find((slot) => slot.nodeId === route.nodeId)?.sessionId : null;
    const key = visible() && sessionId && 'nodeId' in route ? sessionKey(route.nodeId, sessionId) : '';
    const now = Date.now();
    const changed = key !== state.viewing.key;
    if (!changed && (!key || now - state.viewing.savedAt < SEEN_HEARTBEAT_MS)) return;
    for (const viewed of [state.viewing.key, key]) {
      if (!viewed) continue;
      state.seen.at.set(viewed, now);
      // The Portal hears when a session is opened and left, not every heartbeat.
      if (changed) markReadAt(viewed, now);
    }
    state.viewing = { key, savedAt: now };
    saveSeen();
    if (changed) core.render();
  };

  // Keeps when this record started, so a reload does not treat older turns as news.
  saveSeen();

  return {
    load: async () => {
      if (polling || !visible()) return;
      polling = true;
      try {
        await loadPortal();
        await runLimited(
          state.nodes.filter((node) => core.machine(node.id).status === 'ready' && !core.reportsToPortal(node.id)),
          LIST_CONCURRENCY,
          (node) => loadRunning(node.id),
        );
      } finally {
        polling = false;
      }
      for (const nodeId of state.running.nodes.keys()) {
        if (core.reportsToPortal(nodeId)) state.running.nodes.delete(nodeId);
      }
      // After the lists, so the session being looked at is not news to itself.
      trackViewing();
      core.render();
    },
    trackViewing,
    markRead: (keys) => {
      const now = Date.now();
      for (const key of keys) {
        state.seen.at.set(key, now);
        markReadAt(key, now);
      }
      saveSeen();
      void saveReads();
      core.render();
    },
    leave: () => {
      const { key } = state.viewing;
      if (key) {
        const now = Date.now();
        state.seen.at.set(key, now);
        saveSeen();
        markReadAt(key, now);
      }
      if (portal.reads.size) void saveReads({ leaving: true });
    },
    dispose: () => {
      if (readsTimer) clearTimeout(readsTimer);
      readsTimer = null;
    },
  };
}


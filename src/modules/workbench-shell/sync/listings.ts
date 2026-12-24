import {
  mergeListing,
  pathKey,
  projectDirectoryScopes,
  sessionKey,
  splitSessionKey,
} from '@/modules/workbench-shell/model/workbenchModel';
import type { NodeListedSession } from '@/modules/workbench-shell/model/workbenchModel';
import { changeProvider, hidePortalSession, reportPortalChanges } from '@/modules/workbench-shell/sync/activity';
import {
  LIST_CONCURRENCY,
  LIST_TIMEOUT_MS,
  SYNC_TIMEOUT_MS,
  errorCode,
  errorStatus,
  errorText,
  pagedSessions,
  providerOf,
  readListedProject,
  runLimited,
} from '@/modules/workbench-shell/sync/engineCore';
import type {
  EngineCore,
  EngineNode,
  ListedProject,
  PortalSession,
  SessionLookup,
} from '@/modules/workbench-shell/sync/engineCore';
import type { WorkbenchProject } from '@/modules/workbench-shell/store';
import { runsCopilotNatively } from '@/shared/utils';

/** Older remote-access modes are no longer reachable through the Portal. */
const PRIVATE_TUNNEL_MODES = ['devtunnel', 'frp', 'cloudflare'];
const SESSIONS_PER_PROJECT = 6;
const MORE_SESSIONS_PAGE = 20;
const SYNC_CONCURRENCY = 2;
const PLACEMENT_BATCH = 1000;
const PLACEMENT_DELAY_MS = 400;
/** A session no listing has makes its machine list again, at most this often. */
const UNKNOWN_SESSION_RELOAD_MS = 10_000;
/** A session found archived or gone is looked for again after this long. */
const LOOKUP_RETRY_MS = 5 * 60_000;
const ACTIVITY_LOOKUP_RETRY_MS = 60_000;
/** A 404 on an idle session means deleted only once it is past this. */
const DELETED_SESSION_GRACE_MS = 60_000;

type SessionDetails = {
  sessionId?: string;
  provider?: string;
  summary?: string;
  lastActivity?: string;
  createdAt?: string;
  isArchived?: boolean;
  desktopOwned?: boolean;
  parentSessionId?: string | null;
  project?: { projectId?: string; fullPath?: string; isArchived?: boolean } | null;
};

export type Listings = {
  loadNodes: () => Promise<void>;
  loadProjects: () => Promise<void>;
  loadMachine: (nodeId: string, options?: { sync?: boolean }) => Promise<void>;
  loadAllMachines: (options?: { sync?: boolean }) => Promise<void>;
  loadMoreSessions: (nodeId: string, nodeProjectId: string) => Promise<void>;
  adoptPins: (pins: unknown) => void;
  adoptUnwatched: (sessions: unknown) => void;
  lookUpPins: (nodeId: string) => Promise<void>;
  /** For the project page on screen (`null`: the sessions in no project); older sessions, so only when asked. */
  lookUpUnwatched: (projectId: string | null) => Promise<void>;
  lookUpActivitySessions: (nodeId?: string) => Promise<void>;
  /** Reads a session no listing has; false when it is archived, gone or its directory is not listed. Throws when its machine does not answer. */
  loadSession: (nodeId: string, sessionId: string) => Promise<boolean>;
  /** The machine of a session no listing has yet lists its sessions again. */
  noticeSession: (nodeId: string, sessionId: string) => void;
  dispose: () => void;
};

function readKeys(sessions: unknown): string[] {
  return (Array.isArray(sessions) ? sessions : [])
    .filter((entry): entry is { nodeId: string; sessionId: string } =>
      typeof entry?.nodeId === 'string' && typeof entry?.sessionId === 'string')
    .map((entry) => sessionKey(entry.nodeId, entry.sessionId));
}

function dropOthers(lookups: Map<string, SessionLookup>, keys: readonly string[]): void {
  for (const key of lookups.keys()) {
    if (!keys.includes(key)) lookups.delete(key);
  }
}

/** What the machines list and the Portal keeps about it: machines, projects, sessions and where each belongs. */
export function createListings(core: EngineCore): Listings {
  const { state, portalApi } = core;
  /** Sessions already reported since the directories last changed. */
  const placementAttempted = new Set<string>();
  let placementTimer: ReturnType<typeof setTimeout> | null = null;
  let unwatchedPage: string | null | undefined;

  const loadNodes = async () => {
    try {
      const data = await portalApi.nodes.list();
      state.nodes = (Array.isArray(data?.nodes) ? data.nodes : [])
        .filter((node): node is EngineNode => typeof node?.id === 'string' && typeof node?.path === 'string')
        .filter((node) => PRIVATE_TUNNEL_MODES.includes(String(node.networkMode)));
      state.nodesError = '';
    } catch (error) {
      // What was listed before is still right for a page that only lost the network.
      state.nodesError = errorText(error);
    }
    state.nodesLoaded = true;
    core.touchListings();
    core.render();
  };

  /**
   * Reports listed sessions that have no place yet but that a directory would
   * take in, so the Portal records them in their project; once recorded, a
   * directory added later to another project leaves them where they are.
   */
  const syncPlacements = async () => {
    const pending = core.sessionRows().flatMap((row) => {
      if (state.workbench.placements.has(row.key) || placementAttempted.has(row.key)) return [];
      if (!core.sessionProjectId(row)) return [];
      placementAttempted.add(row.key);
      const { root, time, ...facts } = core.placementFacts(row);
      return [{ ...facts, ...(root ? { root } : {}), ...(time ? { time } : {}) }];
    });
    for (let index = 0; index < pending.length; index += PLACEMENT_BATCH) {
      const batch = pending.slice(index, index + PLACEMENT_BATCH);
      try {
        const result = await portalApi.sessions.sync(batch);
        for (const row of result?.sessions ?? []) {
          state.workbench.placements.set(
            sessionKey(String(row.nodeId), String(row.sessionId)),
            typeof row.projectId === 'string' ? row.projectId : null,
          );
        }
      } catch {
        // Unrecorded sessions still show where the rule puts them; the next listing reports them again.
        for (const facts of batch) placementAttempted.delete(sessionKey(facts.nodeId, facts.sessionId));
      }
    }
    if (pending.length) core.render();
  };

  const schedulePlacements = () => {
    if (!state.workbench.supported || placementTimer) return;
    placementTimer = setTimeout(() => {
      placementTimer = null;
      void syncPlacements();
    }, PLACEMENT_DELAY_MS);
  };

  /**
   * Adds a session read on its own to its directory's sessions, marked as
   * outside the listing; false when its machine no longer lists that directory.
   */
  const addSession = (nodeId: string, details: SessionDetails): boolean => {
    const projects = state.machines.get(nodeId)?.projects ?? [];
    const project = projects.find((entry) => entry.projectId === details.project?.projectId)
      ?? projects.find((entry) => details.project?.fullPath && pathKey(entry.fullPath) === pathKey(details.project.fullPath));
    if (!project || !details.sessionId) return false;
    if (!project.sessions.some((session) => session.id === details.sessionId)) {
      const session: NodeListedSession = {
        id: details.sessionId,
        provider: details.provider,
        summary: details.summary ?? '',
        messageCount: 0,
        lastActivity: details.lastActivity ?? details.createdAt ?? '',
        ...(details.createdAt ? { createdAt: details.createdAt } : {}),
        ...(details.desktopOwned ? { desktopOwned: true } : {}),
        parentSessionId: details.parentSessionId ?? null,
        outsideListing: true,
      };
      project.sessions.push(session);
      core.touchListings();
    }
    return true;
  };

  const readSession = async (nodeId: string, sessionId: string): Promise<SessionDetails | null> =>
    (await core.nodeRequest<{ data?: SessionDetails }>(nodeId, `/api/providers/sessions/${encodeURIComponent(sessionId)}`))?.data ?? null;

  const lookUpSession = async (key: string, lookups: Map<string, SessionLookup>) => {
    const { nodeId, sessionId } = splitSessionKey(key);
    let status: SessionLookup['status'] | '' = 'failed';
    let error = '';
    let title = '';
    try {
      const details = await readSession(nodeId, sessionId);
      if (details?.sessionId === sessionId) title = String(details.summary ?? '').trim();
      if (details?.sessionId !== sessionId || !details.project) status = 'missing';
      else if (details.isArchived || details.project.isArchived || !addSession(nodeId, details)) status = 'archived';
      else status = '';
    } catch (caught) {
      if (errorStatus(caught) === 404) status = 'missing';
      else error = errorText(caught);
    }
    if (status) lookups.set(key, { status, title, error, at: Date.now() });
    else lookups.delete(key);
  };

  const isDue = (lookup: SessionLookup | undefined, now: number) =>
    !lookup || lookup.status === 'failed' || (lookup.status !== 'loading' && now - lookup.at > LOOKUP_RETRY_MS);

  /** Reads the pinned sessions of a listed machine that its listing does not reach, one request each. */
  const lookUpPins = async (nodeId: string) => {
    if (!state.machines.get(nodeId)?.projects) return;
    const now = Date.now();
    const due = state.pins.filter((key) => {
      const ref = splitSessionKey(key);
      return ref.nodeId === nodeId && !core.findSession(nodeId, ref.sessionId) && isDue(state.pinLookups.get(key), now);
    });
    if (!due.length) return;
    for (const key of due) state.pinLookups.set(key, { status: 'loading', at: now });
    await runLimited(due, LIST_CONCURRENCY, (key) => lookUpSession(key, state.pinLookups));
    core.render();
  };

  const lookUpUnwatched = async (projectId: string | null) => {
    unwatchedPage = projectId;
    const { placements } = state.workbench;
    const now = Date.now();
    const due = state.unwatched.filter((key) => {
      const { nodeId, sessionId } = splitSessionKey(key);
      if (!core.nodeById(nodeId) || !state.machines.get(nodeId)?.projects || core.findSession(nodeId, sessionId)) return false;
      if (placements.has(key) && placements.get(key) !== projectId) return false;
      return isDue(state.unwatchedLookups.get(key), now);
    });
    if (!due.length) return;
    for (const key of due) {
      state.unwatchedLookups.set(key, { status: 'loading', title: state.unwatchedLookups.get(key)?.title ?? '', at: now });
    }
    core.render();
    await runLimited(due, LIST_CONCURRENCY, (key) => lookUpSession(key, state.unwatchedLookups));
    core.render();
  };

  /**
   * Checks a machine's sessions the Portal knows but its listing does not
   * reach: older ones get their real title and project, archived or deleted
   * ones go away here and on the Portal.
   */
  const lookUpMachineActivity = async (nodeId: string) => {
    if (!state.machines.get(nodeId)?.projects) return;
    const { lookups } = state.portal;
    const now = Date.now();
    const due = state.portal.sessions.filter((entry) => {
      if (entry.nodeId !== nodeId) return false;
      const key = sessionKey(entry.nodeId, entry.sessionId);
      if (core.findSession(entry.nodeId, entry.sessionId)) {
        lookups.delete(key);
        return false;
      }
      const lookup = lookups.get(key);
      if (!lookup) return true;
      if (lookup.status === 'loading') return false;
      return now - lookup.at > (lookup.status === 'failed' ? ACTIVITY_LOOKUP_RETRY_MS : LOOKUP_RETRY_MS);
    });
    if (!due.length) return;
    for (const entry of due) lookups.set(sessionKey(entry.nodeId, entry.sessionId), { status: 'loading', at: now });
    const changes: Array<{ nodeId: string; sessionId: string; provider?: string; change: string }> = [];
    let changed = false;
    await runLimited(due, LIST_CONCURRENCY, async (entry: PortalSession) => {
      const key = sessionKey(entry.nodeId, entry.sessionId);
      let outcome: 'failed' | 'active' | 'archived' | 'deleted' = 'failed';
      let provider = entry.provider;
      try {
        const details = await readSession(nodeId, entry.sessionId);
        provider = details?.provider ?? provider;
        if (details?.isArchived || details?.project?.isArchived) outcome = 'archived';
        else if (details?.sessionId === entry.sessionId && details.project && addSession(nodeId, details)) outcome = 'active';
      } catch (caught) {
        const latestAt = Math.max(entry.since ?? 0, entry.lastActivity ?? 0, entry.turnEndedAt ?? 0);
        if (errorStatus(caught) === 404 && errorCode(caught) === 'SESSION_NOT_FOUND'
          && entry.state === 'idle' && now - latestAt >= DELETED_SESSION_GRACE_MS) outcome = 'deleted';
      }
      if (outcome === 'failed') {
        lookups.set(key, { status: 'failed', at: Date.now() });
        return;
      }
      changed = true;
      if (outcome === 'active') {
        lookups.delete(key);
        return;
      }
      hidePortalSession(core, key, outcome);
      changes.push({
        nodeId, sessionId: entry.sessionId, change: outcome,
        ...changeProvider(provider),
      });
    });
    if (changes.length) void reportPortalChanges(core, changes);
    if (changed) core.render();
  };

  const lookUpActivitySessions = async (nodeId?: string) => {
    await Promise.all((nodeId ? [nodeId] : state.nodes.map((node) => node.id)).map(lookUpMachineActivity));
  };

  /**
   * Asks a machine with Copilot sessions whether it runs Copilot itself: only
   * then can they be forked. A machine that does is not asked again; another is
   * with its next listing, as it may have been updated meanwhile.
   */
  const lookUpCopilot = async (nodeId: string) => {
    const machine = core.machine(nodeId);
    const hasCopilot = machine.projects?.some((project) => project.sessions.some((session) => providerOf(session) === 'copilot'));
    if (machine.copilotIsNative || !hasCopilot) return;
    const answer = await core.nodeRequest<{ data?: { providers?: Array<{ provider?: string; supportsSessionForking?: boolean }> } }>(
      nodeId, '/api/providers/capabilities',
    ).catch(() => null);
    const rows = Array.isArray(answer?.data?.providers) ? answer.data.providers : [];
    if (!runsCopilotNatively(rows.find((row) => row.provider === 'copilot'))) return;
    machine.copilotIsNative = true;
    core.render();
  };

  /**
   * `sync` asks the machine to rescan its transcripts first; without it the
   * session index is read as it is.
   */
  const loadMachine: Listings['loadMachine'] = async (nodeId, { sync = false } = {}) => {
    if (!core.nodeById(nodeId)) return;
    const machine = core.machine(nodeId);
    const sequence = (machine.sequence += 1);
    if (sync) machine.syncing = true;
    if (!machine.projects) machine.status = 'loading';
    core.render();
    try {
      const listed = await core.nodeRequest<unknown>(
        nodeId,
        `/api/projects?sessionsLimit=${SESSIONS_PER_PROJECT}${sync ? '' : '&skipSynchronization=1'}`,
        { timeoutMs: sync ? SYNC_TIMEOUT_MS : LIST_TIMEOUT_MS },
      );
      if (!Array.isArray(listed)) throw new Error('节点返回的项目列表格式不正确');
      // A slower, older request must not replace a newer listing.
      if (sequence === machine.sequence || !machine.projects) {
        machine.projects = mergeListing(machine.projects, listed.map(readListedProject)) as ListedProject[];
        core.touchListings();
      }
      machine.status = 'ready';
      machine.error = '';
      schedulePlacements();
      void lookUpPins(nodeId);
      if (unwatchedPage !== undefined) void lookUpUnwatched(unwatchedPage);
      void lookUpMachineActivity(nodeId);
      void lookUpCopilot(nodeId);
    } catch (error) {
      machine.error = errorText(error);
      if (!machine.projects) machine.status = 'error';
    } finally {
      if (sync) machine.syncing = false;
      core.render();
    }
  };

  return {
    loadNodes,
    loadProjects: async () => {
      try {
        const data = await portalApi.projects.list();
        const projects = (Array.isArray(data?.projects) ? data.projects as Array<Record<string, unknown>> : [])
          .filter((project) => typeof project?.id === 'string')
          .map((project) => ({
            ...project,
            name: String(project.name ?? project.id),
            directories: Array.isArray(project.directories) ? project.directories : [],
          }) as unknown as WorkbenchProject);
        state.workbench.projects = projects;
        state.workbench.directories = projects.flatMap((project) =>
          projectDirectoryScopes(project.directories as Array<{ nodeId: string; path: string }>)
            .map((directory) => ({ ...directory, projectId: project.id })));
        state.workbench.placements = new Map((Array.isArray(data?.sessions) ? data.sessions as Array<Record<string, unknown>> : [])
          .map((row) => [
            sessionKey(String(row.nodeId), String(row.sessionId)),
            typeof row.projectId === 'string' ? row.projectId : null,
          ]));
        state.orders = new Map(Object.entries((data?.order as Record<string, unknown>) ?? {})
          .filter((entry): entry is [string, string[]] =>
            Array.isArray(entry[1]) && entry[1].every((id) => typeof id === 'string')));
        adoptPins(data?.pins);
        adoptUnwatched(data?.unwatched);
        state.workbench.supported = true;
        state.workbench.error = '';
        // Directories may have changed: sessions reported before may now have a place.
        placementAttempted.clear();
        schedulePlacements();
      } catch (error) {
        if (errorStatus(error) === 404) state.workbench.supported = false;
        else state.workbench.error = errorText(error);
      }
      core.render();
    },
    loadMachine,
    loadAllMachines: async ({ sync = false } = {}) => {
      await runLimited(state.nodes, sync ? SYNC_CONCURRENCY : LIST_CONCURRENCY, (node) => loadMachine(node.id, { sync }));
    },
    loadMoreSessions: async (nodeId, nodeProjectId) => {
      const project = state.machines.get(nodeId)?.projects?.find((entry) => entry.projectId === nodeProjectId);
      if (!project?.hasMore || project.loadingMore) return;
      project.loadingMore = true;
      project.moreError = '';
      core.render();
      try {
        const page = await core.nodeRequest<{ sessions?: NodeListedSession[]; sessionMeta?: { hasMore?: boolean; total?: number } }>(
          nodeId,
          `/api/projects/${encodeURIComponent(nodeProjectId)}/sessions?limit=${MORE_SESSIONS_PAGE}&offset=${pagedSessions(project).length}`,
        );
        const known = new Map(project.sessions.map((session) => [session.id, session]));
        for (const session of Array.isArray(page?.sessions) ? page.sessions : []) {
          if (typeof session?.id !== 'string') continue;
          const listed = known.get(session.id);
          if (!listed) project.sessions.push(session);
          // A session read on its own is one of the pages from now on.
          else if (listed.outsideListing) Object.assign(listed, session, { outsideListing: false });
        }
        project.hasMore = Boolean(page?.sessionMeta?.hasMore);
        project.total = Number(page?.sessionMeta?.total ?? project.total) || project.total;
        core.touchListings();
        schedulePlacements();
      } catch (error) {
        project.moreError = errorText(error);
      } finally {
        project.loadingMore = false;
        core.render();
      }
    },
    adoptPins,
    adoptUnwatched,
    lookUpPins,
    lookUpUnwatched,
    lookUpActivitySessions,
    loadSession: async (nodeId, sessionId) => {
      const details = await readSession(nodeId, sessionId);
      const key = sessionKey(nodeId, sessionId);
      if (details?.isArchived || details?.project?.isArchived) {
        hidePortalSession(core, key, 'archived');
        void reportPortalChanges(core, [{
          nodeId, sessionId, change: 'archived',
          ...changeProvider(details.provider),
        }]);
        core.render();
        return false;
      }
      if (details?.sessionId !== sessionId || !details.project || !addSession(nodeId, details)) return false;
      // Its menu opens next, and says whether it can be forked.
      await lookUpCopilot(nodeId);
      core.render();
      return true;
    },
    noticeSession: (nodeId, sessionId) => {
      const machine = core.machine(nodeId);
      if (!machine.projects || core.findSession(nodeId, sessionId)) return;
      const now = Date.now();
      if (now - machine.reloadAt <= UNKNOWN_SESSION_RELOAD_MS) return;
      machine.reloadAt = now;
      void loadMachine(nodeId).then(async () => {
        // Older than its directory's listed page: read on its own, for its title and project.
        if (!core.findSession(nodeId, sessionId)) await readSession(nodeId, sessionId).then((details) => {
          if (details?.sessionId === sessionId && !details.isArchived && details.project && addSession(nodeId, details)) core.render();
        }).catch(() => {});
      });
    },
    dispose: () => {
      if (placementTimer) clearTimeout(placementTimer);
      placementTimer = null;
    },
  };

  function adoptPins(pins: unknown) {
    state.pins = readKeys(pins);
    dropOthers(state.pinLookups, state.pins);
    for (const node of state.nodes) void lookUpPins(node.id);
  }

  function adoptUnwatched(sessions: unknown) {
    state.unwatched = readKeys(sessions);
    dropOthers(state.unwatchedLookups, state.unwatched);
    if (unwatchedPage !== undefined) void lookUpUnwatched(unwatchedPage);
  }
}

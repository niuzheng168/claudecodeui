import type { WorkbenchActions } from '@/modules/workbench-shell/actions/types';
import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import { sessionKey } from '@/modules/workbench-shell/model/workbenchModel';
import { createActivity } from '@/modules/workbench-shell/sync/activity';
import { publishBoard } from '@/modules/workbench-shell/sync/boardView';
import {
  COLLAPSED_STORAGE_KEY,
  createEngineCore,
  errorText,
  readStored,
  writeStored,
} from '@/modules/workbench-shell/sync/engineCore';
import type { EngineCore } from '@/modules/workbench-shell/sync/engineCore';
import { createListActions } from '@/modules/workbench-shell/sync/listActions';
import { createListings } from '@/modules/workbench-shell/sync/listings';
import { createNewSessions } from '@/modules/workbench-shell/sync/newSession';
import { createProjectActions } from '@/modules/workbench-shell/sync/projectActions';
import { createSessionActions } from '@/modules/workbench-shell/sync/sessionActions';
import { createShareActions } from '@/modules/workbench-shell/sync/shareActions';
import type { WorkbenchRoute, WorkbenchStore } from '@/modules/workbench-shell/store';
import { requestWorkbenchDelivery } from '@/shared/codeyWorkbench';
import type { NodeTransportRegistry } from '@/shared/transport';
import type { ServerEvent } from '@/shared/types';

/** How often the machines are asked which sessions are busy, while the page is in view. */
const ACTIVITY_INTERVAL_MS = 5_000;
const REFRESH_INTERVAL_MS = 60_000;
/** A machine whose own events say something changed is asked about it after this long, once for several. */
const EVENT_DELAY_MS = 1_000;
const EVENT_RELOAD_MS = 10_000;

export type WorkbenchEngine = {
  actions: WorkbenchActions;
  /** Reads everything and keeps it up to date until the returned function is called. */
  start: () => () => void;
  /** Another of the places the new session's page offers. */
  chooseDirectory: (index: number) => Promise<void>;
  /** A workspace opened a session by itself; `startedIn` is the project a draft that is no longer on screen was for. */
  followSession: (nodeId: string, sessionId: string, startedIn?: string | null) => void;
  /** The settings page chose another main node. */
  adoptMainNode: (nodeId: string | null) => void;
  /** The project of a session no listing reaches (older, archived): see `EngineCore`. */
  unlistedProject: EngineCore['unlistedProject'];
  /** Puts pending changes on the page now. */
  flush: () => void;
};

export type WorkbenchEngineOptions = {
  store: WorkbenchStore;
  portalApi: PortalApiClient;
  registry: NodeTransportRegistry;
  navigate: (route: WorkbenchRoute, options?: { replace?: boolean }) => void;
  logout: () => Promise<void>;
  onUnauthorized?: () => void;
};

function readCollapsed(): Record<string, boolean> {
  try {
    const keys: unknown = JSON.parse(readStored(COLLAPSED_STORAGE_KEY) || '[]');
    return Object.fromEntries((Array.isArray(keys) ? keys : [])
      .filter((key): key is string => typeof key === 'string').map((key) => [key, true]));
  } catch {
    return {};
  }
}

/** The page the machine is needed for, if any. */
function routeNodeId(route: WorkbenchRoute): string | null {
  return route.kind === 'session' || route.kind === 'new-session' || route.kind === 'machine' ? route.nodeId : null;
}

/**
 * What the Workbench knows and does: reads every machine's sessions and the
 * Portal's projects, activity, messages and grants, keeps the store right, and
 * carries out the actions of its panels. One per page.
 */
export function createWorkbenchEngine({
  store,
  portalApi,
  registry,
  navigate: go,
  logout,
  onUnauthorized,
}: WorkbenchEngineOptions): WorkbenchEngine {
  const core = createEngineCore({ store, portalApi, registry, publish: publishBoard, onUnauthorized });
  const { state } = core;
  let opened = 0;

  store.setState({ sidebarCollapsedSections: readCollapsed() });

  const navigate: WorkbenchActions['navigate'] = (route, options) => {
    opened += 1;
    go(route, options);
  };

  const listings = createListings(core);
  const activity = createActivity(core, {
    loadMachine: listings.loadMachine,
    lookUpActivitySessions: listings.lookUpActivitySessions,
  });
  const lists = createListActions(core, listings);
  const projects = createProjectActions(core, listings);
  const shares = createShareActions(core);
  const newSessions = createNewSessions(core, {
    listings,
    lists,
    navigate,
    isCurrent: { mark: () => (opened += 1), is: (mark) => mark === opened },
  });

  const toggleCollapsed: WorkbenchActions['toggleCollapsed'] = (key, collapsed) => {
    const sections = store.getState().sidebarCollapsedSections;
    const next = collapsed ?? !sections[key];
    if (Boolean(sections[key]) === next) return;
    const changed = { ...sections };
    if (next) changed[key] = true;
    else delete changed[key];
    store.setState({ sidebarCollapsedSections: changed });
    writeStored(COLLAPSED_STORAGE_KEY, JSON.stringify(Object.keys(changed)));
  };

  /** Shows an opened session in the sidebar: the ones it is under unfold. */
  const unfoldAncestors = (nodeId: string, sessionId: string) => {
    const seen = new Set([sessionId]);
    let parent = core.findSession(nodeId, sessionId)?.session.parentSessionId;
    while (parent && !seen.has(parent)) {
      seen.add(parent);
      toggleCollapsed(`children:${sessionKey(nodeId, parent)}`, false);
      parent = core.findSession(nodeId, parent)?.session.parentSessionId;
    }
  };

  const openSession: WorkbenchActions['openSession'] = (nodeId, sessionId, { step, replace } = {}) => {
    if (state.nodesLoaded && !state.nodesError && !core.nodeById(nodeId)) {
      core.notify('这台机器已不在账号中', 'error');
      return;
    }
    unfoldAncestors(nodeId, sessionId);
    if (step) requestWorkbenchDelivery({ sessionId, prUrl: step.prUrl, step: step.step });
    navigate({ kind: 'session', nodeId, sessionId }, { replace });
  };

  const sessions = createSessionActions(core, {
    listings,
    lists,
    openSession,
    leaveSession: (key) => {
      const route = store.getState().activeRoute;
      if (route.kind === 'session' && sessionKey(route.nodeId, route.sessionId) === key) {
        navigate({ kind: 'overview', tab: 'activity' }, { replace: true });
      }
    },
    unfold: (key) => toggleCollapsed(`children:${key}`, false),
  });

  const actions: WorkbenchActions = {
    notify: core.notify,
    navigate,
    openSession,
    openMachine: (nodeId) => {
      const route = store.getState().activeRoute;
      navigate(route.kind === 'machine' && route.nodeId === nodeId ? { kind: 'overview', tab: 'activity' } : { kind: 'machine', nodeId });
    },
    openProject: (projectId, tab = 'delivery') =>
      navigate(projectId === null ? { kind: 'ungrouped' } : { kind: 'project', projectId, tab }),
    openOverview: (tab = 'activity') => navigate({ kind: 'overview', tab }),
    openShared: (grant) => {
      if (grant.access === 'chat') navigate({ kind: 'shared-session', grantId: grant.id });
      else store.setState({ dialog: { kind: 'shared-message', grantId: grant.id } });
    },
    startNewSession: newSessions.startNewSession,
    openDialog: (dialog) => store.setState({ dialog }),
    closeDialog: () => store.setState({ dialog: null }),
    reloadPage: () => window.location.reload(),
    logout,
    rescan: (nodeId) => (nodeId ? listings.loadMachine(nodeId, { sync: true }) : listings.loadAllMachines({ sync: true })),
    loadMore: async (sources) => {
      await Promise.all(sources.map((source) => listings.loadMoreSessions(source.nodeId, source.nodeProjectId)));
    },
    toggleCollapsed,
    saveOrder: lists.saveOrder,
    markRead: activity.markRead,
    pinSessions: lists.pinSessions,
    unpinSessions: lists.unpinSessions,
    dropPin: lists.dropPin,
    pinnedBy: lists.pinnedBy,
    unwatchSession: lists.unwatchSession,
    rewatchSession: lists.rewatchSession,
    unwatchedAbove: lists.unwatchedAbove,
    moveSessions: lists.moveSessions,
    ...sessions,
    ...projects,
    ...shares,
  };

  const loadMainNode = async () => {
    try {
      state.mainNodeId = (await portalApi.mainNode.get())?.nodeId ?? null;
      core.render();
    } catch {
      // Without it no machine is marked as the main one; the settings page says why.
    }
  };

  /** What the page on screen needs besides the lists. */
  const readForRoute = (route: WorkbenchRoute) => {
    if (route.kind === 'project') void listings.lookUpUnwatched(route.projectId);
    else if (route.kind === 'ungrouped') void listings.lookUpUnwatched(null);
    else if (route.kind === 'session') listings.noticeSession(route.nodeId, route.sessionId);
    else if (route.kind === 'new-session') void newSessions.restoreDraft();
  };

  /** A page whose machine or project is gone falls back to the overview. */
  const leaveMissing = () => {
    const route = store.getState().activeRoute;
    const nodeId = routeNodeId(route);
    if ((nodeId && state.nodesLoaded && !state.nodesError && !core.nodeById(nodeId))
      || (route.kind === 'project' && state.workbench.supported && !state.workbench.error && !core.projectById(route.projectId))) {
      navigate({ kind: 'overview', tab: 'activity' }, { replace: true });
    }
  };

  const start = () => {
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const reloadedAt = new Map<string, number>();
    let eventTimer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    const visible = () => document.visibilityState === 'visible';

    /** The machine's own socket says it before the Portal or its listing does. */
    const onEvent = (nodeId: string, event: ServerEvent) => {
      const record = event as unknown as Record<string, unknown>;
      const kind = String(record.kind ?? record.type ?? '');
      if (kind === 'session_upserted') {
        const session = record.session as { id?: unknown; summary?: unknown } | undefined;
        const found = typeof session?.id === 'string' ? core.findSession(nodeId, session.id) : null;
        if (!found) {
          if (typeof session?.id === 'string') listings.noticeSession(nodeId, session.id);
        } else if (typeof session?.summary === 'string' && session.summary && session.summary !== found.session.summary) {
          found.session.summary = session.summary;
          core.touchListings();
          core.render();
        }
      } else if (kind === 'session_archived') {
        const now = Date.now();
        if (now - (reloadedAt.get(nodeId) ?? 0) > EVENT_RELOAD_MS) {
          reloadedAt.set(nodeId, now);
          void listings.loadMachine(nodeId);
        }
      } else if (['complete', 'status', 'permission_request', 'permission_cancelled'].includes(kind) && !eventTimer) {
        eventTimer = setTimeout(() => {
          eventTimer = null;
          void activity.load();
        }, EVENT_DELAY_MS);
      }
    };

    const onVisibility = () => {
      activity.trackViewing();
      void activity.load();
    };

    const stopRoutes = store.subscribeKeys(['activeRoute'], () => {
      opened += 1;
      activity.trackViewing();
      core.render();
      const route = store.getState().activeRoute;
      if (route.kind !== 'new-session' && store.getState().draft) store.setState({ draft: null });
      readForRoute(route);
    });
    // Which session a machine's own page shows, picked in its own sidebar.
    const stopSlots = store.subscribeKeys(['retainedSlots'], () => activity.trackViewing());
    const stopEvents = registry.onEvent(onEvent);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('online', onVisibility);
    window.addEventListener('pagehide', activity.leave);
    timers.add(setInterval(() => void activity.load(), ACTIVITY_INTERVAL_MS));
    timers.add(setInterval(() => {
      if (!visible()) return;
      void listings.loadAllMachines();
      void shares.reloadInbox();
      void shares.reloadShared();
      // A Portal or network that was away when the page opened.
      if (state.nodesError) void listings.loadNodes();
      if (state.workbench.error) void listings.loadProjects();
      readForRoute(store.getState().activeRoute);
    }, REFRESH_INTERVAL_MS));

    void (async () => {
      store.setState({ syncStatus: 'loading' });
      activity.trackViewing();
      await Promise.all([
        listings.loadNodes(), listings.loadProjects(), shares.reloadInbox(), shares.reloadShared(), activity.load(), loadMainNode(),
      ]);
      if (stopped) return;
      core.flush();
      leaveMissing();
      await listings.loadAllMachines();
      if (stopped) return;
      store.setState({ syncStatus: 'ready' });
      readForRoute(store.getState().activeRoute);
      void activity.load();
      // Picks up sessions the machines have not indexed yet, as their workspace does when it opens.
      await listings.loadAllMachines({ sync: true });
    })().catch((error) => store.setState({ syncStatus: 'error', syncError: errorText(error) }));

    return () => {
      stopped = true;
      for (const timer of timers) clearInterval(timer);
      if (eventTimer) clearTimeout(eventTimer);
      stopRoutes();
      stopSlots();
      stopEvents();
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('online', onVisibility);
      window.removeEventListener('pagehide', activity.leave);
      listings.dispose();
      activity.dispose();
      core.dispose();
    };
  };

  return {
    actions,
    start,
    chooseDirectory: newSessions.chooseDirectory,
    followSession: newSessions.followSession,
    unlistedProject: core.unlistedProject,
    adoptMainNode: (nodeId) => {
      state.mainNodeId = nodeId;
      core.render();
    },
    flush: core.flush,
  };
}

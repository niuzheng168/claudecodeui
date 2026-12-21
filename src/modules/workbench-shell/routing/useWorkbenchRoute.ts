import { useCallback, useEffect } from 'react';

import {
  parseWorkbenchRoute,
  routesEqual,
  serializeWorkbenchRoute,
} from '@/modules/workbench-shell/routing/routeUrl';
import {
  setWorkbenchRoute,
  useWorkbenchKey,
  useWorkbenchStore,
} from '@/modules/workbench-shell/store';
import type {
  WorkbenchOverviewTab,
  WorkbenchProjectTab,
  WorkbenchRoute,
} from '@/modules/workbench-shell/store';

export type UseWorkbenchRouteOptions = {
  /** Whether the signed-in user has admin privileges (guards `?tab=admin`). */
  isAdmin?: boolean;
  /** Whether to synchronize with `window.location` and `popstate`. Defaults to true. */
  syncWindow?: boolean;
};

export type NavigateOptions = {
  /** Uses `history.replaceState` instead of `history.pushState` when true. */
  replace?: boolean;
};

export type OpenNewSessionParams = {
  nodeId: string;
  projectId?: string | null;
  directory?: string;
  workbenchProjectId?: string;
};

export type UseWorkbenchRouteResult = {
  route: WorkbenchRoute;
  navigate: (next: WorkbenchRoute, options?: NavigateOptions) => void;
  openOverview: (tab?: WorkbenchOverviewTab, options?: NavigateOptions) => void;
  openProject: (projectId: string, tab?: WorkbenchProjectTab, options?: NavigateOptions) => void;
  openSession: (
    nodeId: string,
    sessionId: string,
    projectId?: string | null,
    options?: NavigateOptions,
  ) => void;
  openNewSession: (params: OpenNewSessionParams, options?: NavigateOptions) => void;
  openSharedSession: (grantId: string, apiRoot?: string, options?: NavigateOptions) => void;
  hrefForRoute: (target: WorkbenchRoute) => string;
};

/**
 * Bidirectional router synchronizing `window.location` query parameters with
 * `WorkbenchStore.activeRoute`, supporting browser Back/Forward (`popstate`).
 */
export function useWorkbenchRoute(options: UseWorkbenchRouteOptions = {}): UseWorkbenchRouteResult {
  const isAdmin = options.isAdmin ?? true;
  const syncWindow = options.syncWindow ?? true;
  const store = useWorkbenchStore();
  const route = useWorkbenchKey('activeRoute');

  useEffect(() => {
    if (!syncWindow || typeof window === 'undefined') return undefined;

    const syncFromLocation = () => {
      const parsed = parseWorkbenchRoute(window.location.search, {
        isAdmin,
        hash: window.location.hash,
      });
      if (!routesEqual(store.getState().activeRoute, parsed)) {
        setWorkbenchRoute(store, parsed);
      }
    };

    syncFromLocation();
    window.addEventListener('popstate', syncFromLocation);
    return () => {
      window.removeEventListener('popstate', syncFromLocation);
    };
  }, [isAdmin, store, syncWindow]);

  const navigate = useCallback(
    (next: WorkbenchRoute, navOptions: NavigateOptions = {}) => {
      const guarded: WorkbenchRoute =
        next.kind === 'overview' && next.tab === 'admin' && !isAdmin
          ? { kind: 'overview', tab: 'activity' }
          : next;

      if (!routesEqual(store.getState().activeRoute, guarded)) {
        setWorkbenchRoute(store, guarded);
      }

      if (!syncWindow || typeof window === 'undefined') return;

      const nextUrl = serializeWorkbenchRoute(guarded, window.location.href);
      const currentUrl = `${window.location.pathname}${window.location.search}`;
      if (nextUrl === currentUrl) return;

      if (navOptions.replace) {
        window.history.replaceState({}, '', nextUrl);
      } else {
        window.history.pushState({}, '', nextUrl);
      }
    },
    [isAdmin, store, syncWindow],
  );

  const openOverview = useCallback(
    (tab: WorkbenchOverviewTab = 'activity', navOptions?: NavigateOptions) => {
      navigate({ kind: 'overview', tab }, navOptions);
    },
    [navigate],
  );

  const openProject = useCallback(
    (projectId: string, tab: WorkbenchProjectTab = 'sessions', navOptions?: NavigateOptions) => {
      navigate({ kind: 'project', projectId, tab }, navOptions);
    },
    [navigate],
  );

  const openSession = useCallback(
    (
      nodeId: string,
      sessionId: string,
      projectId?: string | null,
      navOptions?: NavigateOptions,
    ) => {
      navigate(
        {
          kind: 'session',
          nodeId,
          sessionId,
          ...(projectId !== undefined ? { projectId } : {}),
        },
        navOptions,
      );
    },
    [navigate],
  );

  const openNewSession = useCallback(
    (params: OpenNewSessionParams, navOptions?: NavigateOptions) => {
      navigate(
        {
          kind: 'new-session',
          nodeId: params.nodeId,
          projectId: params.projectId ?? null,
          ...(params.directory ? { directory: params.directory } : {}),
          ...(params.workbenchProjectId ? { workbenchProjectId: params.workbenchProjectId } : {}),
        },
        navOptions,
      );
    },
    [navigate],
  );

  const openSharedSession = useCallback(
    (grantId: string, apiRoot?: string, navOptions?: NavigateOptions) => {
      navigate(
        {
          kind: 'shared-session',
          grantId,
          ...(apiRoot ? { apiRoot } : {}),
        },
        navOptions,
      );
    },
    [navigate],
  );

  const hrefForRoute = useCallback(
    (target: WorkbenchRoute) =>
      serializeWorkbenchRoute(
        target,
        typeof window !== 'undefined' ? window.location.href : 'http://localhost/workbench',
      ),
    [],
  );

  return {
    route,
    navigate,
    openOverview,
    openProject,
    openSession,
    openNewSession,
    openSharedSession,
    hrefForRoute,
  };
}

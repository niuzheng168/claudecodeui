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
import type { WorkbenchRoute } from '@/modules/workbench-shell/store';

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

export type UseWorkbenchRouteResult = {
  route: WorkbenchRoute;
  navigate: (next: WorkbenchRoute, options?: NavigateOptions) => void;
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

  return { route, navigate };
}

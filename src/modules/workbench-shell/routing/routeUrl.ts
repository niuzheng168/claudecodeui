import { readTab } from '@/modules/workbench-shell/model/projectModel';
import type {
  WorkbenchOverviewTab,
  WorkbenchRoute,
} from '@/modules/workbench-shell/store';

export const OVERVIEW_UNGROUPED_ID = 'none';

export type ParseWorkbenchRouteOptions = {
  /** Whether the current principal has admin role (guards `?tab=admin` and `#admin-section`). Defaults to true when unknown. */
  isAdmin?: boolean;
  /** Optional location hash (e.g. `#admin-section`) for legacy deep-link compatibility. */
  hash?: string;
};

const VALID_OVERVIEW_TABS = new Set<WorkbenchOverviewTab>([
  'activity',
  'usage',
  'messages',
  'settings',
  'security',
  'admin',
]);

const ROUTE_OWNED_PARAMS = [
  'node',
  'session',
  'newSession',
  'workbenchProject',
  'directory',
  'project',
  'overview',
  'tab',
  'shared',
] as const;

/** Normalizes a URL `tab` value into a `WorkbenchOverviewTab`, supporting legacy `sessions` -> `activity`. */
export function normalizeOverviewTab(
  value: string | null | undefined,
  { isAdmin = true }: { isAdmin?: boolean } = {},
): WorkbenchOverviewTab {
  if (!value || value === 'sessions' || value === 'activity') {
    return 'activity';
  }
  if (VALID_OVERVIEW_TABS.has(value as WorkbenchOverviewTab)) {
    const tab = value as WorkbenchOverviewTab;
    return tab === 'admin' && !isAdmin ? 'activity' : tab;
  }
  return 'activity';
}

/**
 * Parses `/workbench?...` query string into a typed `WorkbenchRoute`.
 * 100% backward-compatible with legacy Portal Workbench bookmarks and deep links.
 */
export function parseWorkbenchRoute(
  search: string,
  options: ParseWorkbenchRouteOptions = {},
): WorkbenchRoute {
  const isAdmin = options.isAdmin ?? true;
  const cleanSearch = search.startsWith('?') ? search.slice(1) : search;
  const params = new URLSearchParams(cleanSearch);

  const shared = params.get('shared')?.trim();
  if (shared) {
    return { kind: 'shared-session', grantId: shared };
  }

  const nodeId = params.get('node')?.trim();
  if (nodeId) {
    const newSession = params.get('newSession');
    if (newSession !== null) {
      const trimmedNew = newSession.trim();
      const projectId = trimmedNew && trimmedNew !== '1' && trimmedNew !== 'true' ? trimmedNew : null;
      const workbenchProjectId = params.get('workbenchProject')?.trim() || undefined;
      const directory = params.get('directory')?.trim() || undefined;
      return {
        kind: 'new-session',
        nodeId,
        projectId,
        ...(workbenchProjectId ? { workbenchProjectId } : {}),
        ...(directory ? { directory } : {}),
      };
    }

    const sessionId = params.get('session')?.trim();
    if (sessionId) {
      const projectId = params.get('project')?.trim() || undefined;
      return {
        kind: 'session',
        nodeId,
        sessionId,
        ...(projectId ? { projectId } : {}),
      };
    }

    return {
      kind: 'new-session',
      nodeId,
      projectId: null,
    };
  }

  const overviewProject = params.get('overview')?.trim();
  if (overviewProject) {
    return {
      kind: 'project',
      projectId: overviewProject,
      tab: readTab(params.get('tab')),
    };
  }

  const hash = (options.hash ?? '').replace(/^#/, '');
  if (hash === 'admin-section' && isAdmin) {
    return { kind: 'overview', tab: 'admin' };
  }

  const tab = normalizeOverviewTab(params.get('tab')?.trim(), { isAdmin });
  return { kind: 'overview', tab };
}

/**
 * Serializes a `WorkbenchRoute` into a relative URL (`pathname + search`),
 * preserving non-route query parameters such as `shell=react` (and usage filters on the usage tab).
 */
export function serializeWorkbenchRoute(
  route: WorkbenchRoute,
  currentHref?: string,
): string {
  const fallbackHref = typeof window !== 'undefined' ? window.location.href : 'http://localhost/workbench';
  const url = new URL(currentHref ?? fallbackHref, 'http://localhost');

  for (const key of ROUTE_OWNED_PARAMS) {
    url.searchParams.delete(key);
  }
  if (!(route.kind === 'overview' && route.tab === 'usage')) {
    url.searchParams.delete('period');
    url.searchParams.delete('nodes');
  }

  switch (route.kind) {
    case 'overview':
      if (route.tab !== 'activity') {
        url.searchParams.set('tab', route.tab);
      }
      break;
    case 'project':
      url.searchParams.set('overview', route.projectId);
      if (route.tab !== 'sessions') {
        url.searchParams.set('tab', route.tab);
      }
      break;
    case 'session':
      url.searchParams.set('node', route.nodeId);
      url.searchParams.set('session', route.sessionId);
      break;
    case 'new-session':
      url.searchParams.set('node', route.nodeId);
      url.searchParams.set('newSession', route.projectId ? route.projectId : '1');
      if (route.workbenchProjectId) {
        url.searchParams.set('workbenchProject', route.workbenchProjectId);
      }
      if (route.directory) {
        url.searchParams.set('directory', route.directory);
      }
      break;
    case 'shared-session':
      url.searchParams.set('shared', route.grantId);
      break;
  }

  return `${url.pathname}${url.search}`;
}

/** Structural equality check between two `WorkbenchRoute` objects. */
export function routesEqual(left: WorkbenchRoute, right: WorkbenchRoute): boolean {
  if (left.kind !== right.kind) return false;
  switch (left.kind) {
    case 'overview':
      return right.kind === 'overview' && left.tab === right.tab;
    case 'project':
      return right.kind === 'project' && left.projectId === right.projectId && left.tab === right.tab;
    case 'session':
      return (
        right.kind === 'session'
        && left.nodeId === right.nodeId
        && left.sessionId === right.sessionId
        && (left.projectId ?? null) === (right.projectId ?? null)
      );
    case 'new-session':
      return (
        right.kind === 'new-session'
        && left.nodeId === right.nodeId
        && (left.projectId ?? null) === (right.projectId ?? null)
        && (left.directory ?? undefined) === (right.directory ?? undefined)
        && (left.workbenchProjectId ?? undefined) === (right.workbenchProjectId ?? undefined)
      );
    case 'shared-session':
      return (
        right.kind === 'shared-session'
        && left.grantId === right.grantId
        && (left.apiRoot ?? undefined) === (right.apiRoot ?? undefined)
      );
  }
}

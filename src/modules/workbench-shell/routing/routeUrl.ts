import { PROJECT_TABS, readTab } from '@/modules/workbench-shell/model/projectModel';
import type {
  WorkbenchOverviewTab,
  WorkbenchRoute,
} from '@/modules/workbench-shell/store';

/** `?overview=none`: the sessions in no project. */
export const OVERVIEW_UNGROUPED_ID = 'none';

/** What a machine ID may be; anything else would not name a workspace address. */
const NODE_ID = /^[a-zA-Z0-9_-]+$/;

export type ParseWorkbenchRouteOptions = {
  /** Whether the current principal has admin role (guards `?tab=admin` and `#admin-section`). Defaults to true when unknown. */
  isAdmin?: boolean;
  /** Optional location hash (e.g. `#admin-section`) for legacy deep-link compatibility. */
  hash?: string;
};

const VALID_OVERVIEW_TABS = new Set<WorkbenchOverviewTab>([
  'activity',
  'usage',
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
  if (nodeId && NODE_ID.test(nodeId)) {
    const sessionId = params.get('session')?.trim();
    if (sessionId) {
      return { kind: 'session', nodeId, sessionId };
    }
    // The machine's own project ID; `1` stood for none in earlier addresses.
    const projectId = params.get('newSession')?.trim();
    const directory = params.get('directory')?.trim();
    if (projectId && projectId !== '1' && projectId !== 'true' && directory) {
      const workbenchProjectId = params.get('workbenchProject')?.trim();
      return {
        kind: 'new-session',
        nodeId,
        projectId,
        directory,
        ...(workbenchProjectId ? { workbenchProjectId } : {}),
      };
    }
    return { kind: 'machine', nodeId };
  }

  const overviewProject = params.get('overview')?.trim();
  if (overviewProject === OVERVIEW_UNGROUPED_ID) {
    return { kind: 'ungrouped' };
  }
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
      if (route.tab !== PROJECT_TABS[0]) {
        url.searchParams.set('tab', route.tab);
      }
      break;
    case 'ungrouped':
      url.searchParams.set('overview', OVERVIEW_UNGROUPED_ID);
      break;
    case 'machine':
      url.searchParams.set('node', route.nodeId);
      break;
    case 'session':
      url.searchParams.set('node', route.nodeId);
      url.searchParams.set('session', route.sessionId);
      break;
    case 'new-session':
      url.searchParams.set('node', route.nodeId);
      url.searchParams.set('newSession', route.projectId);
      if (route.workbenchProjectId) {
        url.searchParams.set('workbenchProject', route.workbenchProjectId);
      }
      url.searchParams.set('directory', route.directory);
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
      );
    case 'ungrouped':
      return right.kind === 'ungrouped';
    case 'machine':
      return right.kind === 'machine' && left.nodeId === right.nodeId;
    case 'new-session':
      return (
        right.kind === 'new-session'
        && left.nodeId === right.nodeId
        && left.projectId === right.projectId
        && left.directory === right.directory
        && (left.workbenchProjectId ?? undefined) === (right.workbenchProjectId ?? undefined)
      );
    case 'shared-session':
      return right.kind === 'shared-session' && left.grantId === right.grantId;
  }
}

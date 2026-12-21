import {
  baseName,
  pathKey,
  projectFileRoots,
  sessionKey,
  worktreeOf,
} from '@/modules/workbench-shell/model';
import {
  deriveSessionSidebarStatus,
  getSessionTimeMs,
  orderMachines,
  orderProjects,
} from '@/modules/workbench-shell/sidebar';
import type {
  WorkbenchRoute,
  WorkbenchStoreState,
} from '@/modules/workbench-shell/store';
import type { WorkbenchDirectories, WorkbenchDirectory } from '@/shared/codeyWorkbench';
import type { WorkbenchRuntimeConfig, WorkbenchRuntimePrincipal } from '@/shared/transport';
import type { WorkbenchFileContext } from '@/shared/types';

function readNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * Normalizes the raw `window.__CODEY_WORKBENCH__` runtime object injected by
 * Portal `/workbench/_ui/runtime.js` into a strictly typed `WorkbenchRuntimeConfig`.
 */
export function normalizeWorkbenchRuntime(raw: unknown): WorkbenchRuntimeConfig {
  const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const rawPrincipal =
    record.principal && typeof record.principal === 'object'
      ? (record.principal as Record<string, unknown>)
      : {};
  const rawFeatures =
    record.features && typeof record.features === 'object'
      ? (record.features as Record<string, unknown>)
      : {};

  const principal: WorkbenchRuntimePrincipal = {
    id: readNonEmptyString(rawPrincipal.id) ?? '',
    username: readNonEmptyString(rawPrincipal.username) ?? 'user',
    role: rawPrincipal.role === 'admin' ? 'admin' : 'user',
    ...(typeof rawPrincipal.restricted === 'boolean'
      ? { restricted: rawPrincipal.restricted }
      : {}),
  };

  return {
    portalApiBase: typeof record.portalApiBase === 'string' ? record.portalApiBase : '',
    nodeGatewayPrefix: readNonEmptyString(record.nodeGatewayPrefix) ?? '/cloudcli',
    sharedSessionPrefix: readNonEmptyString(record.sharedSessionPrefix) ?? '/shared-sessions',
    principal,
    uiRelease: readNonEmptyString(record.uiRelease) ?? 'dev',
    features: {
      automations: rawFeatures.automations !== false,
      multiTabEditor: rawFeatures.multiTabEditor !== false,
      legacyFallbackUrl:
        readNonEmptyString(rawFeatures.legacyFallbackUrl) ?? '/workbench?legacy=1',
    },
  };
}

export type NewSessionDirectoryChoice = {
  nodeId: string;
  projectId: string | null;
  directory: string;
  workbenchProjectId?: string;
  entry: WorkbenchDirectory;
};

export type ActiveWorkspaceContext = {
  directories: WorkbenchDirectories | null;
  directoryChoices: readonly NewSessionDirectoryChoice[];
  files: WorkbenchFileContext | null;
};

/**
 * Builds native `WorkbenchDirectories` (for the new-session directory picker)
 * and `WorkbenchFileContext` (for cross-machine project file roots) directly
 * from `WorkbenchStoreState` with zero `postMessage` frames.
 */
export type WorkspaceContextStateSlice = Pick<
  WorkbenchStoreState,
  'nodeIds' | 'nodesById' | 'projectIds' | 'projectsById' | 'sessionsByKey' | 'ordersByScope' | 'mainNodeId'
>;

export function buildActiveWorkspaceContext(
  route: WorkbenchRoute,
  state: WorkspaceContextStateSlice,
): ActiveWorkspaceContext {
  if (route.kind !== 'session' && route.kind !== 'new-session') {
    return { directories: null, directoryChoices: [], files: null };
  }

  const orderedMachines = orderMachines(
    state.nodeIds,
    state.nodesById,
    state.ordersByScope,
    state.mainNodeId,
  );
  const machinesById = new Map(orderedMachines.map((machine) => [machine.id, machine]));

  let projectId: string | null = null;
  let currentPath = '';
  let currentSessionId = '';

  if (route.kind === 'session') {
    currentSessionId = route.sessionId;
    const summary = state.sessionsByKey[sessionKey(route.nodeId, route.sessionId)];
    projectId = route.projectId ?? summary?.projectId ?? null;
    currentPath = summary?.directory ?? summary?.path ?? '';
  } else {
    projectId = route.workbenchProjectId ?? route.projectId ?? null;
    currentPath = route.directory ?? '';
  }

  const project = projectId ? state.projectsById[projectId] ?? null : null;

  // 1. Build new-session directory choices when starting a new session.
  const directoryChoices: NewSessionDirectoryChoice[] = [];
  if (route.kind === 'new-session') {
    const sourceDirectories = project
      ? project.directories
      : orderProjects(state.projectIds, state.projectsById, state.ordersByScope).flatMap(
          (p) => p.directories,
        );

    const seen = new Set<string>();
    for (const dir of sourceDirectories) {
      if (!dir.nodeId || !dir.path) continue;
      const dedupKey = `${dir.nodeId}:${pathKey(dir.path)}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      const machine = machinesById.get(dir.nodeId);
      const wt = worktreeOf({ fullPath: dir.path });
      directoryChoices.push({
        nodeId: dir.nodeId,
        projectId: project?.id ?? null,
        directory: dir.path,
        ...(project ? { workbenchProjectId: project.id } : {}),
        entry: {
          machine: machine?.name || dir.nodeId,
          name: dir.label || baseName(dir.path),
          path: dir.path,
          worktree: dir.worktree || wt?.label || '',
          available: machine ? machine.online : true,
          task: false,
        },
      });
    }
  }

  let directories: WorkbenchDirectories | null = null;
  if (directoryChoices.length > 0) {
    const selectedIdx = directoryChoices.findIndex(
      (choice) =>
        choice.nodeId === route.nodeId
        && (!currentPath || pathKey(choice.directory) === pathKey(currentPath)),
    );
    directories = {
      directories: directoryChoices.map((choice) => choice.entry),
      selected: selectedIdx >= 0 ? selectedIdx : 0,
    };
  }

  // 2. Build project-wide cross-machine file roots for ProjectFileTree.
  let files: WorkbenchFileContext | null = null;
  if (project && currentPath) {
    const roots = projectFileRoots({
      directories: project.directories.map((dir) => ({
        nodeId: dir.nodeId,
        path: dir.path,
      })),
      machines: orderedMachines.map((machine) => ({
        nodeId: machine.id,
        name: machine.name,
        basePath: machine.basePath ?? `/cloudcli/${machine.id}/`,
        available: machine.online,
      })),
      current: { nodeId: route.nodeId, path: currentPath },
    });
    const currentRootId = `${route.nodeId}:${pathKey(currentPath)}`;
    if (roots.some((root) => root.id === currentRootId)) {
      files = {
        projectId: project.id,
        name: project.name,
        sessionId: currentSessionId,
        currentRootId,
        roots,
      };
    }
  }

  return { directories, directoryChoices, files };
}

export type AttentionSessionTarget = {
  key: string;
  nodeId: string;
  sessionId: string;
  projectId: string | null;
};

/**
 * Returns attention-worthy sessions (waiting first, then unread/failed) ordered
 * by recency for `Alt+ArrowUp` / `Alt+ArrowDown` keyboard jumping.
 */
export function collectAttentionSessionTargets(
  state: WorkbenchStoreState,
): AttentionSessionTarget[] {
  const candidates: Array<AttentionSessionTarget & { priority: number; ts: number }> = [];

  for (const key of state.sessionKeys) {
    const session = state.sessionsByKey[key];
    if (!session || session.archived) continue;
    const activity = state.activityByKey[key];
    const visual = deriveSessionSidebarStatus(activity, false);
    if (visual !== 'waiting' && visual !== 'done') continue;
    candidates.push({
      key,
      nodeId: session.nodeId,
      sessionId: session.sessionId,
      projectId: session.projectId ?? null,
      priority: visual === 'waiting' ? 0 : 1,
      ts: getSessionTimeMs(session, activity),
    });
  }

  candidates.sort((a, b) => a.priority - b.priority || b.ts - a.ts);
  return candidates.map(({ key, nodeId, sessionId, projectId }) => ({
    key,
    nodeId,
    sessionId,
    projectId,
  }));
}

/**
 * Picks the best target machine when starting a new session without an explicit `nodeId`.
 */
export function resolveDefaultLaunchNodeId(
  state: WorkbenchStoreState,
  projectId?: string | null,
): string | null {
  if (projectId) {
    const project = state.projectsById[projectId];
    if (project && project.directories.length > 0) {
      const onlineDir = project.directories.find(
        (dir) => state.nodesById[dir.nodeId]?.online,
      );
      if (onlineDir) return onlineDir.nodeId;
      return project.directories[0]?.nodeId ?? null;
    }
  }
  if (state.mainNodeId && state.nodesById[state.mainNodeId]) {
    return state.mainNodeId;
  }
  const ordered = orderMachines(
    state.nodeIds,
    state.nodesById,
    state.ordersByScope,
    state.mainNodeId,
  );
  return ordered.find((m) => m.online)?.id ?? ordered[0]?.id ?? null;
}

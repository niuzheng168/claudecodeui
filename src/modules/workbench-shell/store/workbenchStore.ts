import { createContext } from 'react';

import { createChunkedStore } from '@/modules/workbench-shell/store/createChunkedStore';
import type { ChunkedStore } from '@/modules/workbench-shell/store/createChunkedStore';
import { patchRecordEntries, replaceRecordEntries } from '@/modules/workbench-shell/store/recordTransitions';
import type { NodeConnectionStatus, NodeId } from '@/shared/transport';

export type WorkbenchMachineSummary = {
  id: NodeId;
  name: string;
  online: boolean;
  status?: string;
  connectionStatus?: NodeConnectionStatus;
  version?: string;
  accent?: string;
  features?: readonly string[];
  error?: string | null;
  lastSeenAt?: string | number | null;
  basePath?: string;
  [key: string]: unknown;
};

export type WorkbenchProjectDirectory = {
  nodeId: NodeId;
  path: string;
  label?: string;
  worktree?: string;
  branch?: string;
  [key: string]: unknown;
};

export type WorkbenchProjectRepo = {
  name: string;
  url: string;
};

export type WorkbenchProject = {
  id: string;
  name: string;
  description?: string;
  home?: string;
  branchPrefix?: string;
  repos?: WorkbenchProjectRepo[];
  directories: WorkbenchProjectDirectory[];
  createdAt?: string | number;
  updatedAt?: string | number;
  [key: string]: unknown;
};

export type WorkbenchSessionSummary = {
  key: string;
  nodeId: NodeId;
  sessionId: string;
  projectId?: string | null;
  nodeProjectId?: string | null;
  path?: string;
  directory?: string;
  title?: string;
  summary?: string;
  provider?: string;
  updatedAt?: string | number | null;
  createdAt?: string | number | null;
  archived?: boolean;
  isSubagent?: boolean;
  parentSessionId?: string | null;
  [key: string]: unknown;
};

export type WorkbenchSessionActivity = {
  key: string;
  nodeId: NodeId;
  sessionId: string;
  status: 'idle' | 'running' | 'waiting' | 'background';
  waitingForUser?: boolean;
  waitingKind?: string;
  outcome?: string;
  lastActivityAt?: number | string | null;
  turnEndedAt?: number | string | null;
  readAt?: number | string | null;
  latestSummary?: {
    text?: string;
    at?: number | string;
    kind?: string;
    [key: string]: unknown;
  } | null;
  summary?: string | null;
  [key: string]: unknown;
};

export type WorkbenchInboxMessage = {
  id: string;
  from?: string;
  to?: string;
  text?: string;
  status?: string;
  createdAt?: string | number;
  [key: string]: unknown;
};

export type WorkbenchSharedGrant = {
  id: string;
  title?: string;
  ownerName?: string;
  apiRoot?: string;
  url?: string;
  sessionId?: string;
  nodeId?: string;
  createdAt?: string | number;
  [key: string]: unknown;
};

export type WorkbenchOverviewTab = 'activity' | 'usage' | 'messages' | 'settings' | 'security' | 'admin';

export type WorkbenchProjectTab = 'sessions' | 'prs' | 'ado' | 'memory' | 'automations' | 'settings';

export type WorkbenchRoute =
  | { kind: 'overview'; tab: WorkbenchOverviewTab }
  | { kind: 'project'; projectId: string; tab: WorkbenchProjectTab }
  | { kind: 'session'; nodeId: NodeId; sessionId: string; projectId?: string | null }
  | { kind: 'new-session'; nodeId: NodeId; projectId?: string | null; directory?: string; workbenchProjectId?: string }
  | { kind: 'shared-session'; grantId: string; apiRoot?: string };

export type RetainedSlotEntry = {
  slotKey: string;
  nodeId: NodeId;
  sessionId: string | null;
  projectId: string | null;
  directory?: string;
  lastActivatedAt: number;
};

export type WorkbenchToast = {
  id: string;
  message: string;
  tone: 'info' | 'success' | 'error';
  createdAt: number;
};

export type WorkbenchBanner = {
  id: string;
  message: string;
  tone: 'info' | 'warning' | 'error';
  dismissible?: boolean;
};

export type WorkbenchSyncStatus = 'idle' | 'loading' | 'ready' | 'error';

export type WorkbenchStoreState = {
  // Normalized entity maps (O(1) per-ID dispatch via patchRecordEntries)
  nodesById: Record<NodeId, WorkbenchMachineSummary>;
  projectsById: Record<string, WorkbenchProject>;
  sessionsByKey: Record<string, WorkbenchSessionSummary>;
  activityByKey: Record<string, WorkbenchSessionActivity>;
  pinsByScope: Record<string, readonly string[]>;
  ordersByScope: Record<string, readonly string[]>;
  inboxMessagesById: Record<string, WorkbenchInboxMessage>;
  sharedGrantsById: Record<string, WorkbenchSharedGrant>;

  // Ordered index lists
  nodeIds: readonly NodeId[];
  projectIds: readonly string[];
  sessionKeys: readonly string[];
  reportingNodes: readonly NodeId[];
  mainNodeId: NodeId | null;

  // Navigation & retained workspace slots
  activeRoute: WorkbenchRoute;
  retainedSlots: readonly RetainedSlotEntry[];

  // Sidebar & global UI state
  sidebarCollapsed: boolean;
  sidebarWidth: number;
  sidebarSearch: string;
  sidebarCollapsedSections: Record<string, boolean>;
  newUiMode: boolean;

  // Global notifications & sync metadata
  toasts: readonly WorkbenchToast[];
  banners: readonly WorkbenchBanner[];
  syncStatus: WorkbenchSyncStatus;
  syncError: string | null;
  lastSyncedAt: number | null;
};

export function createInitialWorkbenchState(
  overrides: Partial<WorkbenchStoreState> = {},
): WorkbenchStoreState {
  return {
    nodesById: {},
    projectsById: {},
    sessionsByKey: {},
    activityByKey: {},
    pinsByScope: {},
    ordersByScope: {},
    inboxMessagesById: {},
    sharedGrantsById: {},
    nodeIds: [],
    projectIds: [],
    sessionKeys: [],
    reportingNodes: [],
    mainNodeId: null,
    activeRoute: { kind: 'overview', tab: 'activity' },
    retainedSlots: [],
    sidebarCollapsed: false,
    sidebarWidth: 280,
    sidebarSearch: '',
    sidebarCollapsedSections: {},
    newUiMode: false,
    toasts: [],
    banners: [],
    syncStatus: 'idle',
    syncError: null,
    lastSyncedAt: null,
    ...overrides,
  };
}

export type WorkbenchStore = ChunkedStore<WorkbenchStoreState>;

export function createWorkbenchStore(
  initialOverrides: Partial<WorkbenchStoreState> = {},
): WorkbenchStore {
  return createChunkedStore(createInitialWorkbenchState(initialOverrides));
}

export const WorkbenchStoreContext = createContext<WorkbenchStore | null>(null);

// ─── Store action helpers ───────────────────────────────────────────────────

export function patchWorkbenchNodes(
  store: WorkbenchStore,
  patches: Readonly<Record<NodeId, WorkbenchMachineSummary | undefined>>,
): void {
  store.setState((state) => {
    const nodesById = patchRecordEntries(state.nodesById, patches);
    if (nodesById === state.nodesById) return null;
    const nodeIds = Object.keys(nodesById);
    return { nodesById, nodeIds };
  });
}

export function replaceWorkbenchNodes(
  store: WorkbenchStore,
  nodes: readonly WorkbenchMachineSummary[],
): void {
  store.setState((state) => {
    const nextRecord: Record<NodeId, WorkbenchMachineSummary> = {};
    const nodeIds: NodeId[] = [];
    for (const node of nodes) {
      nextRecord[node.id] = node;
      nodeIds.push(node.id);
    }
    const nodesById = replaceRecordEntries(state.nodesById, nextRecord);
    const idsUnchanged =
      nodeIds.length === state.nodeIds.length
      && nodeIds.every((id, index) => state.nodeIds[index] === id);
    if (nodesById === state.nodesById && idsUnchanged) return null;
    return { nodesById, ...(idsUnchanged ? {} : { nodeIds }) };
  });
}

export function patchWorkbenchProjects(
  store: WorkbenchStore,
  patches: Readonly<Record<string, WorkbenchProject | undefined>>,
): void {
  store.setState((state) => {
    const projectsById = patchRecordEntries(state.projectsById, patches);
    if (projectsById === state.projectsById) return null;
    const projectIds = Object.keys(projectsById);
    return { projectsById, projectIds };
  });
}

export function replaceWorkbenchProjects(
  store: WorkbenchStore,
  projects: readonly WorkbenchProject[],
): void {
  store.setState((state) => {
    const nextRecord: Record<string, WorkbenchProject> = {};
    const projectIds: string[] = [];
    for (const project of projects) {
      nextRecord[project.id] = project;
      projectIds.push(project.id);
    }
    const projectsById = replaceRecordEntries(state.projectsById, nextRecord);
    const idsUnchanged =
      projectIds.length === state.projectIds.length
      && projectIds.every((id, index) => state.projectIds[index] === id);
    if (projectsById === state.projectsById && idsUnchanged) return null;
    return { projectsById, ...(idsUnchanged ? {} : { projectIds }) };
  });
}

export function patchWorkbenchSessions(
  store: WorkbenchStore,
  patches: Readonly<Record<string, WorkbenchSessionSummary | undefined>>,
): void {
  store.setState((state) => {
    const sessionsByKey = patchRecordEntries(state.sessionsByKey, patches);
    if (sessionsByKey === state.sessionsByKey) return null;
    const sessionKeys = Object.keys(sessionsByKey);
    const keysUnchanged =
      sessionKeys.length === state.sessionKeys.length
      && sessionKeys.every((key, index) => state.sessionKeys[index] === key);
    return { sessionsByKey, ...(keysUnchanged ? {} : { sessionKeys }) };
  });
}

export function patchWorkbenchActivity(
  store: WorkbenchStore,
  patches: Readonly<Record<string, WorkbenchSessionActivity | undefined>>,
): void {
  store.setState((state) => {
    const activityByKey = patchRecordEntries(state.activityByKey, patches);
    if (activityByKey === state.activityByKey) return null;
    return { activityByKey };
  });
}

export function setWorkbenchRoute(store: WorkbenchStore, activeRoute: WorkbenchRoute): void {
  store.setState({ activeRoute });
}

export function pushWorkbenchToast(
  store: WorkbenchStore,
  message: string,
  tone: WorkbenchToast['tone'] = 'info',
): string {
  const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const toast: WorkbenchToast = { id, message, tone, createdAt: Date.now() };
  store.setState((state) => ({
    toasts: [...state.toasts.slice(-4), toast],
  }));
  return id;
}

export function dismissWorkbenchToast(store: WorkbenchStore, toastId: string): void {
  store.setState((state) => ({
    toasts: state.toasts.filter((toast) => toast.id !== toastId),
  }));
}

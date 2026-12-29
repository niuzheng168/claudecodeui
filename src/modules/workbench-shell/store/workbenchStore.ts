import { createContext } from 'react';

import { createChunkedStore } from '@/modules/workbench-shell/store/createChunkedStore';
import type { ChunkedStore } from '@/modules/workbench-shell/store/createChunkedStore';
import { patchRecordEntries, replaceRecordEntries } from '@/modules/workbench-shell/store/recordTransitions';
import type { NodeConnectionStatus, NodeId } from '@/shared/transport';
import type { WorkbenchFileContext } from '@/shared/types';

export type WorkbenchMachineSummary = {
  id: NodeId;
  name: string;
  /** Known to answer: what it last reported to the Portal, else whether its listing was read. */
  online: boolean;
  /** The same with null while nothing is known yet; say 离线 only for `false`. */
  reachable?: boolean | null;
  /** Whether a session may be started there: false once its listing failed. */
  available?: boolean;
  /** Its session listing: `error` without an earlier one to show, `ready` with `error` set when a refresh failed. */
  listing?: 'idle' | 'loading' | 'ready' | 'error';
  /** Rescanning its transcripts. */
  syncing?: boolean;
  error?: string | null;
  /** Whether it reports its sessions to the Portal; `null` when it never did. */
  reporting?: boolean | null;
  region?: string;
  accent?: string;
  status?: string;
  connectionStatus?: NodeConnectionStatus;
  version?: string;
  features?: readonly string[];
  /** Whether it runs GitHub Copilot itself; only known, and only asked, once it lists a Copilot session. */
  copilotIsNative?: boolean;
  lastSeenAt?: string | number | null;
  basePath?: string;
  [key: string]: unknown;
};

/** One directory (checkout) of a repository as its machine lists it. */
export type WorkbenchRepositoryEntry = {
  nodeProjectId: string;
  path: string;
  name: string;
  /** The worktree's branch or folder; empty for the main checkout. */
  worktree: string;
  hasMore: boolean;
  loadingMore: boolean;
  moreError: string;
};

/** A repository on one machine: its main checkout with every worktree of it. */
export type WorkbenchRepository = {
  /** `g:<nodeId>:<groupKey>`, also the name of its session list in `orders`. */
  key: string;
  nodeId: NodeId;
  groupKey: string;
  name: string;
  /** The directory a project takes when the repository is added to it. */
  path: string;
  isStarred: boolean;
  entries: readonly WorkbenchRepositoryEntry[];
  /** Index in `entries` of where a new session starts. */
  mainEntry: number;
  /** Its sessions (keys of `sessionsByKey`), newest first, without those read outside the listing. */
  sessionKeys: readonly string[];
  /** Sessions on the machine, loaded or not. */
  total: number;
  time: number;
  /** Inside a directory of some project. */
  covered: boolean;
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

/** A session a machine lists (or that was read on its own), never one the Portal only knows the place of. */
export type WorkbenchSessionSummary = {
  key: string;
  nodeId: NodeId;
  sessionId: string;
  /** The Workbench project it belongs to: where it was placed, else what the project directories say. */
  projectId?: string | null;
  /** The directory's project id on its machine. */
  nodeProjectId?: string | null;
  path?: string;
  directory?: string;
  title?: string;
  summary?: string;
  provider?: string;
  /** Latest activity, epoch ms; 0 when unknown. */
  time?: number;
  updatedAt?: string | number | null;
  createdAt?: string | number | null;
  isSubagent?: boolean;
  parentSessionId?: string | null;
  /** Continued by the provider's desktop app until detached. */
  desktopOwned?: boolean;
  /** Older than its directory's listed page, read for a pin or its activity; only 置顶 and the overview show it. */
  outsideListing?: boolean;
  /** `WorkbenchRepository.key` and name. */
  repositoryKey?: string;
  repositoryName?: string;
  [key: string]: unknown;
};

/** What the Portal (or, for a machine that does not report, the machine) says a session is doing. */
export type WorkbenchSessionActivity = {
  key: string;
  nodeId: NodeId;
  sessionId: string;
  /** `idle`, `running`, `waiting` or `background`, as the overview rules (`activityGroup`) read it. */
  state: string;
  /** Its title from the listing, else `会话 <8 characters>`. */
  title?: string;
  /** The machine's name. */
  machine?: string;
  projectId?: string | null;
  provider?: string;
  /** Its machine stopped reporting. */
  offline?: boolean;
  /** Its machine does not answer either: `state` is the one it last reported. */
  stale?: boolean;
  /** Why an unwatched session without activity cannot be shown. */
  note?: string;
  archived?: boolean;
  waitingKind?: string;
  outcome?: string;
  /** Times are epoch ms. */
  since?: number;
  lastActivity?: number;
  turnEndedAt?: number;
  readAt?: number;
  /** The latest one-line summary, and when it was written. */
  summary?: string;
  summaryAt?: number;
  /** For a machine that does not report: `done` when it finished since the user last had it open. */
  localState?: 'waiting' | 'running' | 'background' | 'done' | '';
  /** What a machine that does not report says is running, for the row's tooltip. */
  detail?: string;
  [key: string]: unknown;
};

/** The Portal's sessions as the overview shows them; those under 取消关注 are apart and count nowhere. */
export type WorkbenchOverviewData = {
  entries: readonly WorkbenchSessionActivity[];
  unwatched: readonly WorkbenchSessionActivity[];
};

/** A pinned session without a row: `missing` keeps a row to unpin it, `note` waits for its machine. */
export type WorkbenchPinState = { missing?: string; detail?: string; note?: string };

export type WorkbenchMessageParty = {
  address?: string;
  user?: string;
  machine?: string;
  provider?: string;
  title?: string;
};

/** A file sent with a message; `file`, its name on the machine it was sent to, is only given to that machine's owner. */
export type WorkbenchMessageAttachment = { name: string; mimeType?: string | null; size?: number; file?: string };

/** Another user's message to one of the user's sessions, waiting for the user to pass it on. */
export type WorkbenchInboxMessage = {
  id: string;
  from?: WorkbenchMessageParty;
  to?: WorkbenchMessageParty;
  text?: string;
  attachments?: readonly WorkbenchMessageAttachment[];
  status?: string;
  error?: { message?: string } | null;
  createdAt?: string;
  expiresAt?: string;
  [key: string]: unknown;
};

/** `GET /api/v1/grants`: a session shared with, or by, the user. */
export type WorkbenchSharedGrant = {
  id: string;
  session: { address: string; provider?: string; title?: string };
  owner?: string;
  user?: string;
  mode?: 'confirm' | 'auto';
  access?: 'message' | 'chat';
  approvals?: 'owner' | 'user';
  previews?: { ports: string[]; expiresAt: string | null } | null;
  createdAt?: string;
  expiresAt?: string | null;
  [key: string]: unknown;
};

/** A place a new session may start in; `task` makes a task folder of the project first. */
export type WorkbenchDraftChoice = {
  nodeId: NodeId;
  path: string;
  /** The machine's own project id; empty until the directory is registered or the task folder made. */
  projectId: string;
  name: string;
  worktree: string;
  task?: boolean;
  /** Where task folders go on the machine. */
  taskRoot?: string;
};

/** The new session being set up: what its page offers and what is picked. */
export type WorkbenchDraft = {
  choices: readonly WorkbenchDraftChoice[];
  index: number;
  workbenchProjectId: string | null;
};

/** The dialog on screen. `keys` are `nodeId/sessionId`. */
export type WorkbenchDialog =
  | { kind: 'rename'; key: string }
  | { kind: 'move'; keys: readonly string[]; onMoved?: () => void }
  | { kind: 'delete'; keys: readonly string[]; onDone?: (left: readonly string[]) => void }
  | { kind: 'share'; nodeId: NodeId; sessionId: string; title?: string }
  | { kind: 'project'; projectId: string | null }
  | { kind: 'add-directory'; repositoryKey: string }
  | { kind: 'inbox' }
  | { kind: 'shared-message'; grantId: string }
  | { kind: 'summaries'; nodeId: NodeId; sessionId: string };

export type WorkbenchOverviewTab = 'activity' | 'usage' | 'settings' | 'security' | 'admin';

export type WorkbenchProjectTab = 'delivery' | 'prs' | 'ado' | 'memory' | 'automations' | 'settings';

export type WorkbenchRoute =
  | { kind: 'overview'; tab: WorkbenchOverviewTab }
  | { kind: 'project'; projectId: string; tab: WorkbenchProjectTab }
  /** The sessions in no project. */
  | { kind: 'ungrouped' }
  | { kind: 'session'; nodeId: NodeId; sessionId: string }
  | {
      kind: 'new-session';
      nodeId: NodeId;
      /** The project's id on that machine, not the Workbench project's. */
      projectId: string;
      directory: string;
      name?: string;
      /** The Workbench project the session is filed under. */
      workbenchProjectId?: string;
    }
  /** One machine's whole workspace, with its own sidebar. */
  | { kind: 'machine'; nodeId: NodeId }
  | { kind: 'shared-session'; grantId: string };

export type RetainedSlotEntry = {
  slotKey: string;
  nodeId: NodeId;
  sessionId: string | null;
  projectId: string | null;
  directory?: string;
  lastActivatedAt: number;
};

/** A button on a notice: undo, or the way on. */
export type WorkbenchToastAction = { label: string; run: () => void };

export type WorkbenchToast = {
  id: string;
  message: string;
  tone: 'info' | 'success' | 'error';
  createdAt: number;
  action?: WorkbenchToastAction;
};

/** Shows a notice; one with an `action` stays longer. */
export type NotifyFn = (message: string, tone?: WorkbenchToast['tone'], action?: WorkbenchToastAction) => void;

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

  // Lists derived from the machines' listings and the Portal
  /** Every machine's repositories, starred first, then by latest session. */
  repositories: readonly WorkbenchRepository[];
  /** The user's order of a list by item keys: `projects`, `wp:<project>`, `n:<machine>`, `g:<machine>:<repository>`. */
  orders: Readonly<Record<string, readonly string[]>>;
  /** Pinned sessions (keys) in the user's order, also those that cannot be shown. */
  pinnedKeys: readonly string[];
  /** Only for pins without a row in `sessionsByKey`. */
  pinStates: Readonly<Record<string, WorkbenchPinState>>;
  /** Sessions under 取消关注 (keys), the latest first. */
  unwatchedKeys: readonly string[];
  /** The same with every session under them: these count nowhere. */
  unwatchedTree: Readonly<Record<string, true>>;
  /** Null while the Portal says nothing about sessions. */
  overview: WorkbenchOverviewData | null;
  inbox: readonly WorkbenchInboxMessage[];
  /** 他人共享: other users' sessions the user may message or read. */
  sharedWithMe: readonly WorkbenchSharedGrant[];
  /** 我共享的: the grants on the user's own sessions. */
  sharedByMe: readonly WorkbenchSharedGrant[];

  // Ordered index lists
  nodeIds: readonly NodeId[];
  /** In the sidebar's order. */
  projectIds: readonly string[];
  sessionKeys: readonly string[];
  mainNodeId: NodeId | null;

  // What was read, and what could not be
  nodesLoaded: boolean;
  nodesError: string;
  projectsError: string;
  /** False on a Portal without projects. */
  projectsSupported: boolean | null;
  /** False on a Portal without session activity: no overview, no project pages. */
  activitySupported: boolean | null;

  // Navigation & retained workspace slots
  activeRoute: WorkbenchRoute;
  retainedSlots: readonly RetainedSlotEntry[];
  /** The session in front of the user (key), empty while the page is out of view. */
  viewingKey: string;
  draft: WorkbenchDraft | null;
  /** The file roots of the session or draft on screen: its project's directories, repositories and worktrees. */
  workspaceFiles: WorkbenchFileContext | null;
  /** New sessions waiting for their directory or task folder. */
  preparing: number;
  dialog: WorkbenchDialog | null;

  // Sidebar & global UI state
  sidebarCollapsed: boolean;
  sidebarWidth: number;
  sidebarSearch: string;
  /** Folded lists by key (`codey.workbench.collapsed.v1`): `wp:…`, `n:…`, `g:…`, `pinned`, `recent`, `section:…`, `children:<session>`. */
  sidebarCollapsedSections: Readonly<Record<string, boolean>>;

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
    repositories: [],
    orders: {},
    pinnedKeys: [],
    pinStates: {},
    unwatchedKeys: [],
    unwatchedTree: {},
    overview: null,
    inbox: [],
    sharedWithMe: [],
    sharedByMe: [],
    nodeIds: [],
    projectIds: [],
    sessionKeys: [],
    mainNodeId: null,
    nodesLoaded: false,
    nodesError: '',
    projectsError: '',
    projectsSupported: null,
    activitySupported: null,
    activeRoute: { kind: 'overview', tab: 'activity' },
    retainedSlots: [],
    viewingKey: '',
    draft: null,
    workspaceFiles: null,
    preparing: 0,
    dialog: null,
    sidebarCollapsed: false,
    sidebarWidth: 320,
    sidebarSearch: '',
    sidebarCollapsedSections: {},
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
  action?: WorkbenchToastAction,
): string {
  const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const toast: WorkbenchToast = { id, message, tone, createdAt: Date.now(), ...(action ? { action } : {}) };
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

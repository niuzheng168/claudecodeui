import type { PortalApiClient, SessionRef } from '@/modules/workbench-shell/api/portalApi';
import {
  claimingDirectory,
  groupRepositories,
  groupSessions,
  isForeignPath,
  isPathWithin,
  memberPathForGroup,
  pathKey,
  readSeenRecord,
  sessionCopies,
  sessionKey,
  splitSessionKey,
} from '@/modules/workbench-shell/model/workbenchModel';
import type {
  NodeListedProject,
  NodeListedSession,
  RepositoryGroup,
  RepositoryGroupEntry,
  RunningSessionEntry,
  SeenRecord,
} from '@/modules/workbench-shell/model/workbenchModel';
import { pushWorkbenchToast } from '@/modules/workbench-shell/store';
import type {
  NotifyFn,
  WorkbenchInboxMessage,
  WorkbenchProject,
  WorkbenchSharedGrant,
  WorkbenchStore,
} from '@/modules/workbench-shell/store';
import { ApiRequestError } from '@/shared/api';
import type { NodeTransportRegistry } from '@/shared/transport';

export const LIST_TIMEOUT_MS = 15_000;
/** Rescans, forks and archives make a machine read transcripts first. */
export const SYNC_TIMEOUT_MS = 90_000;
export const LIST_CONCURRENCY = 4;
export const SEEN_STORAGE_KEY = 'codey.workbench.seen.v1';
export const COLLAPSED_STORAGE_KEY = 'codey.workbench.collapsed.v1';

/** A directory of a machine as its listing and "more" pages brought it. */
export type ListedProject = NodeListedProject & {
  displayName: string;
  sessions: NodeListedSession[];
  total: number;
  hasMore: boolean;
  loadingMore: boolean;
  moreError: string;
};

export type MachineListing = {
  status: 'idle' | 'loading' | 'ready' | 'error';
  error: string;
  syncing: boolean;
  projects: ListedProject[] | null;
  /** Counts requests, so a slower, older one does not replace a newer listing. */
  sequence: number;
  /** When it was last listed again for a session it did not know. */
  reloadAt: number;
  /** It said it runs GitHub Copilot itself, not through the generic bridge of older versions. */
  copilotIsNative?: boolean;
};

export type SessionLookup = {
  status: 'loading' | 'archived' | 'missing' | 'deleted' | 'failed';
  title?: string;
  error?: string;
  at: number;
};

export type EngineNode = { id: string; name: string; path: string; region?: string; accent?: string; [key: string]: unknown };

export type PortalSession = {
  nodeId: string;
  sessionId: string;
  provider?: string;
  state: string;
  waitingKind?: string;
  since?: number;
  lastActivity?: number;
  turnEndedAt?: number;
  outcome?: string;
  readAt?: number;
  summary?: string;
  summaryAt?: number;
  [key: string]: unknown;
};

type ProjectDirectoryScope = { nodeId: string; path: string; addedAt?: string; projectId: string };

/** One repository on one machine; `copies` are the sessions another machine's list shows instead. */
export type RepositoryItem = { node: EngineNode; group: RepositoryGroup; copies: ReadonlySet<string>; time: number };

/** A listed session with its machine, repository and checkout. */
export type SessionRow = {
  key: string;
  node: EngineNode;
  item: RepositoryItem;
  entry: RepositoryGroupEntry;
  session: NodeListedSession;
  time: number;
};

/** What a session action needs, read from the current listing. */
export type SessionContext = {
  key: string;
  node: EngineNode;
  project: ListedProject;
  session: NodeListedSession;
  provider: string;
};

/** What was read from the machines and the Portal, before it is put together for the page. */
export type EngineState = {
  nodes: EngineNode[];
  nodesLoaded: boolean;
  nodesError: string;
  machines: Map<string, MachineListing>;
  workbench: {
    supported: boolean | null;
    error: string;
    projects: WorkbenchProject[];
    directories: ProjectDirectoryScope[];
    /** Where sessions were placed: key -> project id, null for none. Others go by the directory rule. */
    placements: Map<string, string | null>;
  };
  orders: Map<string, string[]>;
  pins: string[];
  pinLookups: Map<string, SessionLookup>;
  unwatched: string[];
  unwatchedLookups: Map<string, SessionLookup>;
  portal: {
    supported: boolean | null;
    changesSupported: boolean | null;
    nodes: Map<string, { online: boolean; reportedAt?: number; version?: string }>;
    sessions: PortalSession[];
    byKey: Map<string, PortalSession>;
    /** Read marks this page made, kept over older answers. */
    marks: Map<string, number>;
    /** Those still to be saved. */
    reads: Map<string, number>;
    /** Sessions archived or deleted here, left out of answers that still list them. */
    hidden: Map<string, number>;
    lookups: Map<string, SessionLookup>;
  };
  /** Busy sessions of the machines that do not report to the Portal, asked one by one. */
  running: {
    nodes: Map<string, Map<string, RunningSessionEntry> | null>;
    listedAt: Map<string, number>;
    reloadAt: Map<string, number>;
  };
  seen: SeenRecord;
  viewing: { key: string; savedAt: number };
  mainNodeId: string | null;
  inbox: WorkbenchInboxMessage[];
  sharedWithMe: WorkbenchSharedGrant[];
  sharedByMe: WorkbenchSharedGrant[];
};

type NodeRequestOptions = { method?: string; body?: unknown; timeoutMs?: number };

export type EngineCore = {
  store: WorkbenchStore;
  portalApi: PortalApiClient;
  registry: NodeTransportRegistry;
  state: EngineState;
  /** Puts what changed on the page; several changes in one go show once. */
  render: () => void;
  notify: NotifyFn;
  nodeRequest: <T>(nodeId: string, path: string, options?: NodeRequestOptions) => Promise<T>;
  nodeById: (nodeId: string) => EngineNode | undefined;
  nodeName: (nodeId: string) => string;
  machine: (nodeId: string) => MachineListing;
  machineAvailable: (nodeId: string) => boolean;
  reportsToPortal: (nodeId: string) => boolean;
  machineOnline: (nodeId: string) => boolean | null;
  findSession: (nodeId: string, sessionId: string) => { project: ListedProject; session: NodeListedSession } | null;
  repositoryItems: () => RepositoryItem[];
  itemSessions: (item: RepositoryItem) => SessionRow[];
  sessionRows: () => SessionRow[];
  sessionRow: (key: string) => SessionRow | null;
  sessionContext: (key: string) => SessionContext | null;
  sessionProjectId: (row: SessionRow) => string | null;
  placementFacts: (row: SessionRow) => {
    nodeId: string;
    sessionId: string;
    path: string;
    root: string | null;
    time: string | null;
  };
  /**
   * The project of a session no listing reaches: where the Portal placed it,
   * else what the project directories say about where and when its machine says
   * it was started. Undefined when neither is known.
   */
  unlistedProject: (nodeId: string, sessionId: string, started: { path: string; createdAt: string } | null) => string | null | undefined;
  projectById: (projectId: string | null | undefined) => WorkbenchProject | null;
  sessionTitleOf: (key: string) => string;
  /** Forgets what was put together from the listings; every change of them goes through here. */
  touchListings: () => void;
};

export function readStored(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writeStored(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Private browsing may refuse storage; the page still works for this visit.
  }
}

export function errorText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error ?? '未知错误');
}

export function errorStatus(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : undefined;
}

export function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : '';
}

export async function runLimited<T>(items: readonly T[], limit: number, task: (item: T) => Promise<unknown>): Promise<void> {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, async () => {
    while (queue.length) await task(queue.shift() as T);
  }));
}

export function sessionTitle(session: NodeListedSession | null | undefined): string {
  return String(session?.summary || session?.name || session?.title || '').trim() || '未命名会话';
}

export function providerOf(session: NodeListedSession | null | undefined): string {
  return session?.provider ?? session?.__provider ?? '';
}

export function refOf(key: string): SessionRef {
  return splitSessionKey(key);
}

/** `会话 1a2b3c4d`: a session no listing says the title of. */
export function unknownTitle(sessionId: string): string {
  return `会话 ${sessionId.slice(0, 8)}`;
}

export function readListedProject(raw: Record<string, unknown>): ListedProject {
  const sessions = (Array.isArray(raw.sessions) ? raw.sessions : [])
    .filter((session): session is NodeListedSession => typeof session?.id === 'string' && Boolean(session.id));
  const meta = (raw.sessionMeta ?? {}) as { total?: unknown; hasMore?: unknown };
  return {
    projectId: String(raw.projectId ?? ''),
    displayName: String(raw.displayName || raw.fullPath || raw.path || '未命名目录'),
    fullPath: String(raw.fullPath || raw.path || ''),
    isStarred: Boolean(raw.isStarred),
    repository: raw.repository as ListedProject['repository'],
    sessions,
    total: Number(meta.total ?? sessions.length) || sessions.length,
    hasMore: Boolean(meta.hasMore),
    loadingMore: false,
    moreError: '',
  };
}

/**
 * A directory's sessions as its listing and "more" pages brought them. A
 * session older than those is read on its own and marked `outsideListing`.
 */
export function pagedSessions(project: ListedProject): NodeListedSession[] {
  return project.sessions.filter((session) => !session.outsideListing);
}

export function createEngineCore({
  store,
  portalApi,
  registry,
  publish,
  onUnauthorized,
}: {
  store: WorkbenchStore;
  portalApi: PortalApiClient;
  registry: NodeTransportRegistry;
  publish: (core: EngineCore) => void;
  /** A machine refused the login: the Portal says whether it is over. */
  onUnauthorized?: () => void;
}): EngineCore & { flush: () => void; dispose: () => void } {
  const state: EngineState = {
    nodes: [],
    nodesLoaded: false,
    nodesError: '',
    machines: new Map(),
    workbench: { supported: null, error: '', projects: [], directories: [], placements: new Map() },
    orders: new Map(),
    pins: [],
    pinLookups: new Map(),
    unwatched: [],
    unwatchedLookups: new Map(),
    portal: {
      supported: null,
      changesSupported: null,
      nodes: new Map(),
      sessions: [],
      byKey: new Map(),
      marks: new Map(),
      reads: new Map(),
      hidden: new Map(),
      lookups: new Map(),
    },
    running: { nodes: new Map(), listedAt: new Map(), reloadAt: new Map() },
    seen: readSeenRecord(readStored(SEEN_STORAGE_KEY), Date.now()),
    viewing: { key: '', savedAt: 0 },
    mainNodeId: null,
    inbox: [],
    sharedWithMe: [],
    sharedByMe: [],
  };

  let renderTimer: ReturnType<typeof setTimeout> | null = null;
  let items: RepositoryItem[] | null = null;
  let rows: Map<string, SessionRow> | null = null;

  const flush = () => {
    if (renderTimer) clearTimeout(renderTimer);
    renderTimer = null;
    publish(core);
  };

  const nodeById = (nodeId: string) => state.nodes.find((node) => node.id === nodeId);

  const machine = (nodeId: string): MachineListing => {
    let listing = state.machines.get(nodeId);
    if (!listing) {
      listing = { status: 'idle', error: '', syncing: false, projects: null, sequence: 0, reloadAt: 0 };
      state.machines.set(nodeId, listing);
    }
    return listing;
  };

  const findSession: EngineCore['findSession'] = (nodeId, sessionId) => {
    for (const project of state.machines.get(nodeId)?.projects ?? []) {
      const session = project.sessions.find((item) => item.id === sessionId);
      if (session) return { project, session };
    }
    return null;
  };

  const reportsToPortal = (nodeId: string) => state.portal.nodes.get(nodeId)?.online === true;

  const itemSessions: EngineCore['itemSessions'] = (item) =>
    groupSessions(item.group)
      .map((row) => ({ ...row, key: sessionKey(item.node.id, row.session.id), node: item.node, item }))
      .filter((row) => !item.copies.has(row.key));

  /**
   * Repository groups of every listed machine, starred ones first, then by
   * their latest session. A conversation two machines list shows once, where it
   * ran; a directory that cannot be on its machine goes too once it holds
   * nothing but such copies.
   */
  const repositoryItems = (): RepositoryItem[] => {
    if (items) return items;
    const copies = sessionCopies(state.nodes.map((node) => ({
      nodeId: node.id,
      projects: state.machines.get(node.id)?.projects ?? undefined,
    })));
    const next: RepositoryItem[] = [];
    for (const node of state.nodes) {
      const projects = state.machines.get(node.id)?.projects;
      if (!projects) continue;
      for (const group of groupRepositories(projects)) {
        const item: RepositoryItem = { node, group, copies, time: 0 };
        const listed = itemSessions(item);
        const onlyCopies = !repositoryTotal(item) && listed.length < groupSessions(group).length;
        if (onlyCopies && group.entries.every((entry) => isForeignPath(entry.project.fullPath))) continue;
        item.time = listed[0]?.time ?? 0;
        next.push(item);
      }
    }
    items = next.sort((left, right) =>
      Number(right.group.isStarred) - Number(left.group.isStarred)
      || right.time - left.time
      || left.group.name.localeCompare(right.group.name));
    return items;
  };

  const rowsByKey = () => {
    if (!rows) rows = new Map(repositoryItems().flatMap(itemSessions).map((row) => [row.key, row]));
    return rows;
  };

  const placementFacts: EngineCore['placementFacts'] = (row) => ({
    nodeId: row.node.id,
    sessionId: row.session.id,
    path: row.entry.project.fullPath,
    // The repository's main checkout, so worktree sessions follow their repository.
    root: row.entry.project.repository?.root || row.item.group.root || null,
    time: row.session.createdAt || row.session.lastActivity || null,
  });

  const projectById: EngineCore['projectById'] = (projectId) =>
    (projectId ? state.workbench.projects.find((project) => project.id === projectId) : null) ?? null;

  const core: EngineCore = {
    store,
    portalApi,
    registry,
    state,
    render: () => {
      if (!renderTimer) renderTimer = setTimeout(flush, 0);
    },
    notify: (message, tone = 'info', action) => {
      pushWorkbenchToast(store, message, tone, action);
    },
    nodeRequest: async <T>(nodeId: string, path: string, options: NodeRequestOptions = {}): Promise<T> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? LIST_TIMEOUT_MS);
      try {
        const response = await registry.getTransport(nodeId, { nodeName: nodeById(nodeId)?.name }).fetch(path, {
          method: options.method ?? 'GET',
          cache: 'no-store',
          signal: controller.signal,
          ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        });
        if (response.status === 401) onUnauthorized?.();
        if (response.status === 204) return null as T;
        const body: unknown = await response.json().catch(() => undefined);
        if (!response.ok) {
          const raw = (body as { error?: unknown; message?: unknown } | null | undefined) ?? {};
          const nested = raw.error && typeof raw.error === 'object' ? raw.error as { message?: unknown; code?: unknown } : null;
          const message = [nested?.message, raw.error, raw.message].find((value) => typeof value === 'string' && value);
          throw new ApiRequestError(typeof message === 'string' ? message : `HTTP ${response.status}`, {
            code: typeof nested?.code === 'string' ? nested.code : undefined,
            status: response.status,
          });
        }
        // Older machines answer an unknown route with their app page.
        if (body === undefined) throw new ApiRequestError('这台机器的 Codey 版本较旧，不支持这个操作', { code: 'NOT_JSON', status: 404 });
        return body as T;
      } catch (error) {
        if (controller.signal.aborted) throw new ApiRequestError('连接超时', { code: 'TIMEOUT', status: 0 });
        throw error;
      } finally {
        clearTimeout(timer);
      }
    },
    nodeById,
    nodeName: (nodeId) => nodeById(nodeId)?.name || nodeId,
    machine,
    machineAvailable: (nodeId) => Boolean(nodeById(nodeId)) && machine(nodeId).status !== 'error',
    reportsToPortal,
    machineOnline: (nodeId) => {
      if (state.portal.nodes.has(nodeId)) return reportsToPortal(nodeId);
      const { status } = machine(nodeId);
      return status === 'ready' ? true : status === 'error' ? false : null;
    },
    findSession,
    repositoryItems,
    itemSessions,
    sessionRows: () => [...rowsByKey().values()],
    sessionRow: (key) => rowsByKey().get(key) ?? null,
    sessionContext: (key) => {
      const { nodeId, sessionId } = splitSessionKey(key);
      const node = nodeById(nodeId);
      const found = node && findSession(nodeId, sessionId);
      return node && found ? { key, node, ...found, provider: providerOf(found.session) } : null;
    },
    sessionProjectId: (row) => {
      const { placements, directories } = state.workbench;
      if (placements.has(row.key)) return projectById(placements.get(row.key))?.id ?? null;
      const directory = claimingDirectory(placementFacts(row), directories);
      return directory ? projectById(directory.projectId)?.id ?? null : null;
    },
    placementFacts,
    unlistedProject: (nodeId, sessionId, started) => {
      const { placements, directories } = state.workbench;
      const key = sessionKey(nodeId, sessionId);
      if (placements.has(key)) return placements.get(key) ?? null;
      if (!started) return undefined;
      const root = listedDirectory(core, nodeId, started.path)?.repository?.root || null;
      const directory = claimingDirectory({ nodeId, path: started.path, root, time: started.createdAt || null }, directories);
      return directory ? projectById(directory.projectId)?.id ?? null : null;
    },
    projectById,
    sessionTitleOf: (key) => {
      const { nodeId, sessionId } = splitSessionKey(key);
      const found = findSession(nodeId, sessionId);
      return found ? sessionTitle(found.session)
        : state.unwatchedLookups.get(key)?.title || state.pinLookups.get(key)?.title || unknownTitle(sessionId);
    },
    touchListings: () => {
      items = null;
      rows = null;
    },
  };

  return {
    ...core,
    flush,
    dispose: () => {
      if (renderTimer) clearTimeout(renderTimer);
      renderTimer = null;
    },
  };
}

/** How many sessions a repository has, loaded or not, less the copies it leaves out. */
export function repositoryTotal(item: RepositoryItem): number {
  return item.group.entries.reduce((sum, entry) =>
    sum + (entry.project.total ?? 0)
    - (entry.project.sessions ?? []).filter((session) => item.copies.has(sessionKey(item.node.id, session.id))).length, 0);
}

/** Whether a repository's directory is one of some project's directories, or inside one. */
export function isCovered(core: EngineCore, item: RepositoryItem): boolean {
  const path = memberPathForGroup(item.group);
  return core.state.workbench.directories.some((directory) =>
    directory.nodeId === item.node.id && isPathWithin(path, directory.path));
}

/** The machine's directory with this path, as its workspace lists it. */
export function listedDirectory(core: EngineCore, nodeId: string, path: string): ListedProject | null {
  return core.state.machines.get(nodeId)?.projects?.find((entry) => pathKey(entry.fullPath) === pathKey(path)) ?? null;
}

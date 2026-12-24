import {
  activityGroup,
  activityTime,
  attentionCounts,
  cardState,
  groupActivity,
  groupDetail,
  projectCards,
  sidebarState,
} from '@/modules/workbench-shell/model/overviewModel';
import type { OverviewActivityEntry } from '@/modules/workbench-shell/model/overviewModel';
import {
  arrange,
  buildSessionTree,
  isPathWithin,
  pathKey,
  pinnedRows,
  projectDirectoryScopes,
  sessionKey,
  splitSessionKey,
} from '@/modules/workbench-shell/model/workbenchModel';
import type { SessionTreeNode } from '@/modules/workbench-shell/model/workbenchModel';
import type {
  WorkbenchMachineSummary,
  WorkbenchProject,
  WorkbenchProjectTab,
  WorkbenchRepository,
  WorkbenchRoute,
  WorkbenchSessionActivity,
  WorkbenchSessionSummary,
  WorkbenchStoreState,
} from '@/modules/workbench-shell/store';

/**
 * What the sidebar shows, worked out from the store with no DOM: which lists
 * there are, the session trees in them and their order. A view holds keys and
 * texts only; each row reads its own session, so news about one session
 * changes that row and nothing here.
 */

export type SidebarView = 'projects' | 'machines';

/** Lists by the key that folds, orders and grows them; also `wp:<project>`, `n:<machine>` and `g:<machine>:<repository>`. */
export const PINNED_LIST = 'pinned';
export const RECENT_LIST = 'recent';
export const PROJECTS_SECTION = 'section:projects';
export const UNGROUPED_SECTION = 'section:ungrouped';
export const PROJECTS_ORDER = 'projects';

const RECENT_LIMIT = 12;

/** A session with the ones under it that show in the same list. */
export type SidebarTree = {
  key: string;
  depth: number;
  children: readonly SidebarTree[];
  /** Sessions under it, at any depth. */
  below: number;
};

/** A machine's directory a list pages through. */
export type ListSource = {
  nodeId: string;
  nodeProjectId: string;
  hasMore: boolean;
  loadingMore: boolean;
  moreError: string;
};

export type PinnedEntry =
  | { key: string; tree: SidebarTree }
  | { key: string; tree?: undefined; missing: string; where: string; detail: string };

export type PinnedView = {
  entries: readonly PinnedEntry[];
  /** Machines being read, or out of reach, that hold a pin. */
  notes: readonly string[];
};

export type ProjectView = {
  id: string;
  name: string;
  trees: readonly SidebarTree[];
  sessionCount: number;
  sources: readonly ListSource[];
  hasDirectories: boolean;
  /** Its size and its directories, for the tooltip. */
  tooltip: string;
  /** Machines of its directories that cannot be listed now. */
  notices: readonly string[];
  showMachine: boolean;
  showDirectory: boolean;
};

export type RepositoryView = {
  key: string;
  groupKey: string;
  name: string;
  path: string;
  /** Where its new sessions start. */
  mainPath: string;
  worktrees: number;
  count: number;
  trees: readonly SidebarTree[];
  sources: readonly ListSource[];
};

export type MachineView = { nodeId: string; repositories: readonly RepositoryView[] };

export type SidebarLists = {
  pinned: PinnedView | null;
  recent: readonly SidebarTree[];
  projects: readonly ProjectView[];
  machines: readonly MachineView[];
};

export type SidebarInputs = Pick<
  WorkbenchStoreState,
  | 'sessionsByKey'
  | 'repositories'
  | 'projectIds'
  | 'projectsById'
  | 'nodeIds'
  | 'nodesById'
  | 'pinnedKeys'
  | 'pinStates'
  | 'orders'
>;

// ---------------------------------------------------------------- texts

const PROVIDER_LABELS: Readonly<Record<string, string>> = {
  codex: 'Codex',
  claude: 'Claude',
  cursor: 'Cursor',
  gemini: 'Gemini',
  opencode: 'OpenCode',
  antigravity: 'Google Antigravity',
  copilot: 'GitHub Copilot',
};

export function providerLabel(provider: string | undefined): string {
  return PROVIDER_LABELS[provider ?? ''] ?? provider ?? '';
}

/** A session's title, never its raw ID. */
export function getSessionDisplayTitle(session: Pick<WorkbenchSessionSummary, 'title' | 'summary'> | undefined): string {
  return session?.title?.trim() || session?.summary?.trim() || '未命名会话';
}

export type SessionSidebarVisualState = 'waiting' | 'failed' | 'running' | 'background' | 'done' | '';

const STATE_LABELS: Readonly<Record<SessionSidebarVisualState, string>> = {
  waiting: '等待输入',
  failed: '上一回合出错',
  running: '进行中',
  background: '后台任务',
  done: '已完成',
  '': '',
};

export function statusAriaLabel(status: SessionSidebarVisualState): string {
  return STATE_LABELS[status];
}

const LOCAL_DETAILS: Readonly<Record<string, string>> = {
  waiting: '等待你回答问题或确认权限',
  running: '进行中',
  background: '回合已结束，后台任务还在运行',
  done: '上次打开后已完成',
};

export type SessionStatus = { state: SessionSidebarVisualState; detail: string };

const NO_STATUS: SessionStatus = { state: '', detail: '' };

/** What a session's row says it is doing: what the Portal knows, or for a machine that does not report, the machine. */
export function sessionStatus(activity: WorkbenchSessionActivity | undefined, viewing: boolean): SessionStatus {
  if (!activity) return NO_STATUS;
  if (activity.localState !== undefined) {
    const state = viewing && activity.localState === 'done' ? '' : activity.localState;
    return state ? { state, detail: activity.detail || LOCAL_DETAILS[state] } : NO_STATUS;
  }
  const group = activityGroup(activity, { viewing });
  const state = cardState(activity, group) === 'failed' ? 'failed' : sidebarState(group);
  return state ? { state, detail: groupDetail(activity as OverviewActivityEntry, group) } : NO_STATUS;
}

/** The state alone, for lists that show no detail. */
export function deriveSessionSidebarStatus(
  activity: WorkbenchSessionActivity | undefined,
  viewing: boolean,
): SessionSidebarVisualState {
  return sessionStatus(activity, viewing).state;
}

/** When something last happened to a session, epoch ms; 0 when unknown. */
export function getSessionTimeMs(
  session: WorkbenchSessionSummary | undefined,
  activity?: WorkbenchSessionActivity,
): number {
  return Math.max(session?.time ?? 0, activity ? activityTime(activity as OverviewActivityEntry) : 0);
}

/** The tab a project's page is open at, so going back to that page stays there. */
export function openProjectTab(route: WorkbenchRoute, projectId: string): WorkbenchProjectTab | undefined {
  return route.kind === 'project' && route.projectId === projectId ? route.tab : undefined;
}

// ---------------------------------------------------------------- order

/** Projects in the sidebar's order. */
export function orderProjects(
  projectIds: readonly string[],
  projectsById: Readonly<Record<string, WorkbenchProject>>,
): WorkbenchProject[] {
  return projectIds.map((id) => projectsById[id]).filter((project): project is WorkbenchProject => Boolean(project));
}

/** Machines in the account's order. */
export function orderMachines(
  nodeIds: readonly string[],
  nodesById: Readonly<Record<string, WorkbenchMachineSummary>>,
): WorkbenchMachineSummary[] {
  return nodeIds.map((id) => nodesById[id]).filter((node): node is WorkbenchMachineSummary => Boolean(node));
}

function byRecency(left: WorkbenchSessionSummary, right: WorkbenchSessionSummary): number {
  return (right.time ?? 0) - (left.time ?? 0);
}

function compareRepositories(left: WorkbenchRepository, right: WorkbenchRepository): number {
  return Number(right.isStarred) - Number(left.isStarred)
    || right.time - left.time
    || left.name.localeCompare(right.name);
}

function arrangeRepositories(inputs: SidebarInputs, nodeId: string): WorkbenchRepository[] {
  return arrange(
    inputs.repositories.filter((repository) => repository.nodeId === nodeId),
    (repository) => repository.groupKey,
    compareRepositories,
    inputs.orders[`n:${nodeId}`],
  );
}

function arrangeRepositorySessions(inputs: SidebarInputs, repository: WorkbenchRepository): WorkbenchSessionSummary[] {
  return arrange(
    repository.sessionKeys.map((key) => inputs.sessionsByKey[key]).filter((session) => Boolean(session)),
    (session) => session.sessionId,
    byRecency,
    inputs.orders[repository.key],
  );
}

function arrangeProjectSessions(
  inputs: SidebarInputs,
  projectId: string,
  sessions: readonly WorkbenchSessionSummary[],
): WorkbenchSessionSummary[] {
  return arrange(sessions, (session) => session.key, byRecency, inputs.orders[`wp:${projectId}`]);
}

/** A list's items as they stand, also those not on screen: what a row dropped in it moves among. */
export function arrangedKeys(inputs: SidebarInputs, list: string): string[] {
  if (list === PROJECTS_ORDER) return [...inputs.projectIds];
  if (list.startsWith('wp:')) {
    const projectId = list.slice(3);
    const sessions = Object.values(inputs.sessionsByKey)
      .filter((session) => session.projectId === projectId && !session.outsideListing);
    return arrangeProjectSessions(inputs, projectId, sessions).map((session) => session.key);
  }
  if (list.startsWith('n:')) {
    return arrangeRepositories(inputs, list.slice(2)).map((repository) => repository.groupKey);
  }
  const repository = inputs.repositories.find((item) => item.key === list);
  return repository ? arrangeRepositorySessions(inputs, repository).map((session) => session.sessionId) : [];
}

/** The projects that list exactly this directory. */
export function projectsWithDirectory(
  { projectIds, projectsById }: Pick<WorkbenchStoreState, 'projectIds' | 'projectsById'>,
  directory: { nodeId: string; path: string },
): WorkbenchProject[] {
  return orderProjects(projectIds, projectsById).filter((project) => project.directories
    .some((item) => item.nodeId === directory.nodeId && pathKey(item.path) === pathKey(directory.path)));
}

// ---------------------------------------------------------------- trees

type SessionMatch = (session: WorkbenchSessionSummary) => boolean;

function parentKeyOf(session: WorkbenchSessionSummary): string | null {
  return session.parentSessionId ? sessionKey(session.nodeId, session.parentSessionId) : null;
}

const SESSION_KEYS = { keyOf: (session: WorkbenchSessionSummary) => session.key, parentKeyOf };

function readTree(node: SessionTreeNode<WorkbenchSessionSummary>): SidebarTree {
  const children = node.children.map(readTree);
  return {
    key: node.key,
    depth: node.depth,
    children,
    below: children.reduce((count, child) => count + 1 + child.below, 0),
  };
}

function sessionTrees(sessions: readonly WorkbenchSessionSummary[], matches: SessionMatch | null = null): SidebarTree[] {
  return buildSessionTree(sessions, { ...SESSION_KEYS, matches }).map(readTree);
}

function treeCount(trees: readonly SidebarTree[]): number {
  return trees.reduce((count, tree) => count + 1 + tree.below, 0);
}

/** The sessions whose rows are on screen: a folded one hides those under it. */
export function shownTreeKeys(trees: readonly SidebarTree[], isFolded: (key: string) => boolean): string[] {
  return trees.flatMap((tree) => [tree.key, ...(isFolded(tree.key) ? [] : shownTreeKeys(tree.children, isFolded))]);
}

/** Views are plain values, compared by what they say: a list that says the same is not rendered again. */
export function isSameView(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== 'object' || typeof right !== 'object' || !left || !right) return false;
  const leftKeys = Object.keys(left);
  return leftKeys.length === Object.keys(right).length && leftKeys.every((key) =>
    isSameView((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]));
}

// ---------------------------------------------------------------- lists

function matchesText(query: string, ...values: ReadonlyArray<string | undefined>): boolean {
  return values.some((value) => (value ?? '').toLowerCase().includes(query));
}

/** Everything the sidebar's view shows, except what other users share. `query` is trimmed and in lower case. */
export function readSidebarLists(inputs: SidebarInputs, { query, view }: { query: string; view: SidebarView }): SidebarLists {
  const sessions = Object.values(inputs.sessionsByKey);
  const listed = sessions.filter((session) => !session.outsideListing);
  const held = pinnedRows(inputs.pinnedKeys, sessions, SESSION_KEYS);
  return {
    pinned: readPinned(inputs, held, query),
    recent: query ? [] : readRecent(listed, held),
    projects: view === 'projects' ? readProjects(inputs, listed, query) : [],
    machines: readMachines(inputs, query, view === 'projects'),
  };
}

function machineName(inputs: Pick<SidebarInputs, 'nodesById'>, nodeId: string): string {
  return inputs.nodesById[nodeId]?.name ?? nodeId;
}

function matchesSession(query: string, session: WorkbenchSessionSummary): boolean {
  return matchesText(query, getSessionDisplayTitle(session), session.sessionId);
}

/** Also by where it runs, for the lists that mix machines. */
function matchesPlacedSession(inputs: SidebarInputs, query: string): SessionMatch {
  return (session) => matchesSession(query, session)
    || matchesText(query, machineName(inputs, session.nodeId), session.repositoryName);
}

/**
 * The sessions the user pinned, in the order they dragged them into, never by
 * time, each with the sessions under it (newest first).
 */
function readPinned(inputs: SidebarInputs, held: readonly WorkbenchSessionSummary[], query: string): PinnedView | null {
  const { pinnedKeys, pinStates, sessionsByKey } = inputs;
  if (!pinnedKeys.length) return null;
  const trees = new Map(sessionTrees([...held].sort(byRecency), query ? matchesPlacedSession(inputs, query) : null)
    .map((tree) => [tree.key, tree]));
  const entries: PinnedEntry[] = [];
  const notes = new Map<string, string>();
  for (const key of pinnedKeys) {
    // A session pinned under another pinned one shows in that one's tree.
    if (sessionsByKey[key]) {
      const tree = trees.get(key);
      if (tree) entries.push({ key, tree });
      trees.delete(key);
      continue;
    }
    const { nodeId, sessionId } = splitSessionKey(key);
    const { missing, detail = '', note } = pinStates[key] ?? {};
    if (missing) entries.push({ key, missing, detail, where: `${machineName(inputs, nodeId)} · ${sessionId}` });
    else if (note) notes.set(nodeId, note);
  }
  // Sub-sessions that name each other as parent can leave a tree whose top is not pinned itself.
  for (const tree of trees.values()) entries.push({ key: tree.key, tree });
  const shown = query ? entries.filter((entry) => entry.tree) : entries;
  if (!shown.length && (query || !notes.size)) return null;
  return { entries: shown, notes: query ? [] : [...notes.values()] };
}

/** Pinned sessions, and the sessions under them, are already above it. */
function readRecent(listed: readonly WorkbenchSessionSummary[], held: readonly WorkbenchSessionSummary[]): SidebarTree[] {
  const pinned = new Set(held.map((session) => session.key));
  return sessionTrees(listed.filter((session) => !pinned.has(session.key)).sort(byRecency)).slice(0, RECENT_LIMIT);
}

function repositorySources(repository: WorkbenchRepository): ListSource[] {
  return repository.entries.map(({ nodeProjectId, hasMore, loadingMore, moreError }) =>
    ({ nodeId: repository.nodeId, nodeProjectId, hasMore, loadingMore, moreError }));
}

/** The directories a project's "more" button pages through: those holding its sessions or under its directories. */
function projectSources(
  { repositories }: SidebarInputs,
  project: WorkbenchProject,
  placed: readonly WorkbenchSessionSummary[],
): ListSource[] {
  const holding = new Set(placed.map((session) => `${session.nodeId}\n${session.nodeProjectId ?? ''}`));
  const scopes = projectDirectoryScopes(project.directories);
  return repositories.flatMap((repository) => repositorySources(repository).filter((source, index) =>
    holding.has(`${source.nodeId}\n${source.nodeProjectId}`)
    || scopes.some((scope) => scope.nodeId === source.nodeId && isPathWithin(repository.entries[index].path, scope.path))));
}

/** Directories whose machine cannot be listed right now, said out loud instead of silently missing. */
function directoryNotices({ nodesById }: SidebarInputs, project: WorkbenchProject): string[] {
  return [...new Set(project.directories.map((directory) => directory.nodeId))].flatMap((nodeId) => {
    const node = nodesById[nodeId];
    if (!node) return [`机器 ${nodeId} 已不在账号中`];
    if (node.listing === 'error') return [`${node.name} 不可用`];
    return node.listing === 'ready' ? [] : [`正在读取 ${node.name}…`];
  });
}

function readProjects(inputs: SidebarInputs, listed: readonly WorkbenchSessionSummary[], query: string): ProjectView[] {
  const byProject = new Map<string, WorkbenchSessionSummary[]>();
  for (const session of listed) {
    if (!session.projectId) continue;
    const placed = byProject.get(session.projectId);
    if (placed) placed.push(session);
    else byProject.set(session.projectId, [session]);
  }
  return orderProjects(inputs.projectIds, inputs.projectsById).flatMap((project) => {
    const placed = byProject.get(project.id) ?? [];
    const filter = query && !matchesText(query, project.name) ? matchesPlacedSession(inputs, query) : null;
    const trees = sessionTrees(arrangeProjectSessions(inputs, project.id, placed), filter);
    if (filter && !trees.length) return [];
    const machines = new Set([
      ...project.directories.map((directory) => directory.nodeId),
      ...placed.map((session) => session.nodeId),
    ]);
    const size = [
      machines.size ? `${machines.size} 台机器` : '',
      project.directories.length ? `${project.directories.length} 个目录` : '',
    ].filter(Boolean).join(' · ');
    return [{
      id: project.id,
      name: project.name,
      trees,
      sessionCount: placed.length,
      sources: projectSources(inputs, project, placed),
      hasDirectories: project.directories.length > 0,
      tooltip: [
        size,
        ...project.directories.map((directory) => `${machineName(inputs, directory.nodeId)} · ${directory.path}`),
      ].filter(Boolean).join('\n'),
      notices: directoryNotices(inputs, project),
      showMachine: machines.size > 1,
      showDirectory: new Set(placed.map((session) => session.repositoryKey)).size > 1,
    }];
  });
}

/**
 * Machines with their repositories. `ungrouped` keeps only what is outside
 * every project: sessions that belong to none, and repositories without
 * sessions that no project directory holds.
 */
function readMachines(inputs: SidebarInputs, query: string, ungrouped: boolean): MachineView[] {
  const isPlaced = (session: WorkbenchSessionSummary) => Boolean(session.projectId && inputs.projectsById[session.projectId]);
  return inputs.nodeIds.flatMap((nodeId) => {
    const node = inputs.nodesById[nodeId];
    if (!node) return [];
    const repositories: RepositoryView[] = [];
    let outside = false;
    for (const repository of arrangeRepositories(inputs, nodeId)) {
      let sessions = arrangeRepositorySessions(inputs, repository);
      if (ungrouped) {
        if (sessions.length ? sessions.every(isPlaced) : repository.covered) continue;
        outside = true;
        sessions = sessions.filter((session) => !isPlaced(session));
      }
      const filter = query && !matchesText(query, repository.name, repository.path, node.name)
        ? (session: WorkbenchSessionSummary) => matchesSession(query, session)
        : null;
      const trees = sessionTrees(sessions, filter);
      if (filter && !trees.length) continue;
      repositories.push({
        key: repository.key,
        groupKey: repository.groupKey,
        name: repository.isStarred ? `★ ${repository.name}` : repository.name,
        path: repository.path,
        mainPath: repository.entries[repository.mainEntry]?.path ?? repository.path,
        worktrees: repository.entries.filter((entry) => entry.worktree).length,
        count: ungrouped ? treeCount(trees) : repository.total,
        trees,
        sources: repositorySources(repository),
      });
    }
    if (query ? !repositories.length && !matchesText(query, node.name, node.region, nodeId) : ungrouped && !outside && node.listing === 'ready') {
      return [];
    }
    return [{ nodeId, repositories }];
  });
}

// ---------------------------------------------------------------- counts

export type AttentionCounts = { waiting: number; unread: number };

/** How many sessions need the user, without those under 取消关注. */
export function readAttention({ overview, viewingKey }: Pick<WorkbenchStoreState, 'overview' | 'viewingKey'>): AttentionCounts {
  return attentionCounts(groupActivity((overview?.entries ?? []) as readonly OverviewActivityEntry[], { viewing: viewingKey }));
}

/** The same for each project that has any. */
export function readProjectAttention(
  { overview, viewingKey }: Pick<WorkbenchStoreState, 'overview' | 'viewingKey'>,
): Readonly<Record<string, AttentionCounts>> {
  const entries = (overview?.entries ?? []) as readonly OverviewActivityEntry[];
  const projects = new Map((overview?.entries ?? []).map((entry) => [entry.key, entry.projectId ?? null]));
  const counts: Record<string, AttentionCounts> = {};
  for (const card of projectCards(entries, (nodeId, sessionId) => projects.get(sessionKey(nodeId, sessionId)), { viewing: viewingKey })) {
    if (card.projectId && (card.counts.waiting || card.counts.unread)) {
      counts[card.projectId] = { waiting: card.counts.waiting, unread: card.counts.unread };
    }
  }
  return counts;
}

export type MachineCounts = {
  total: number;
  /** Listed, now or by an earlier read. */
  ready: number;
  failed: number;
  /** Being read or rescanned: no new scan starts meanwhile. */
  busy: boolean;
  syncing: boolean;
};

export function countMachines(
  { nodeIds, nodesById, nodesLoaded }: Pick<WorkbenchStoreState, 'nodeIds' | 'nodesById' | 'nodesLoaded'>,
): MachineCounts {
  const nodes = orderMachines(nodeIds, nodesById);
  return {
    total: nodes.length,
    ready: nodes.filter((node) => node.listing === 'ready').length,
    failed: nodes.filter((node) => node.listing === 'error').length,
    busy: !nodesLoaded || nodes.some((node) => node.listing === 'loading' || node.syncing),
    syncing: nodes.some((node) => node.syncing),
  };
}

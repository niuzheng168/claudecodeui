import { unreportedActivity } from '@/modules/workbench-shell/model/overviewModel';
import { projectFileRoots } from '@/modules/workbench-shell/model/projectFileRoots';
import {
  arrange,
  memberPathForGroup,
  pathKey,
  sessionKey,
  sessionState,
  splitSessionKey,
  withSubSessions,
} from '@/modules/workbench-shell/model/workbenchModel';
import type { RunningSessionEntry } from '@/modules/workbench-shell/model/workbenchModel';
import {
  isCovered,
  providerOf,
  repositoryTotal,
  sessionTitle,
  unknownTitle,
} from '@/modules/workbench-shell/sync/engineCore';
import type { EngineCore, ListedProject, PortalSession, SessionRow } from '@/modules/workbench-shell/sync/engineCore';
import { replaceRecordEntries } from '@/modules/workbench-shell/store';
import type {
  WorkbenchMachineSummary,
  WorkbenchPinState,
  WorkbenchProject,
  WorkbenchRepository,
  WorkbenchSessionActivity,
  WorkbenchSessionSummary,
  WorkbenchStoreState,
} from '@/modules/workbench-shell/store';
import type { WorkbenchFileContext } from '@/shared/types';

const UNWATCHED_NOTES: Readonly<Record<string, string>> = {
  archived: '已归档',
  missing: '找不到这个会话',
  failed: '读取失败',
  loading: '正在读取…',
};

/** The same value as before when nothing in it changed, so rows that show it stay as they are. */
export function keep<T>(previous: T | undefined, next: T): T {
  return previous !== undefined && sameValue(previous, next, 3) ? previous : next;
}

function sameValue(left: unknown, right: unknown, depth: number): boolean {
  if (Object.is(left, right)) return true;
  if (!depth || typeof left !== 'object' || typeof right !== 'object' || !left || !right) return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return leftKeys.length === rightKeys.length && leftKeys.every((key) =>
    Object.prototype.hasOwnProperty.call(right, key)
    && sameValue((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key], depth - 1));
}

function keepRecord<T>(previous: Readonly<Record<string, T>>, next: Readonly<Record<string, T>>): Record<string, T> {
  const kept: Record<string, T> = {};
  for (const [key, value] of Object.entries(next)) kept[key] = keep(previous[key], value);
  return replaceRecordEntries(previous, kept);
}

/** What a machine that does not report to the Portal says a session is at work on, for its row's tooltip. */
function runningDetail(entry: RunningSessionEntry): string {
  if (entry.waitingForUser) return '等待你回答问题或确认权限';
  if (!entry.background) return typeof entry.statusText === 'string' && entry.statusText ? `进行中：${entry.statusText}` : '进行中';
  const tasks = (Array.isArray(entry.tasks) ? entry.tasks as Array<{ nested?: boolean; description?: string }> : [])
    .filter((task) => !task.nested).map((task) => task.description).filter(Boolean);
  // A task the session scheduled (CronCreate, /loop) starts a turn of its own when it is due.
  const scheduled = (Array.isArray(entry.scheduled) ? entry.scheduled as Array<{ prompt?: string; schedule?: string }> : [])
    .map((task) => String(task.prompt ?? '').split('\n', 1)[0].trim() || task.schedule).filter(Boolean);
  return [
    tasks.length ? `后台任务：${tasks.join('、')}` : '',
    scheduled.length ? `定时任务：${scheduled.join('、')}` : '',
  ].filter(Boolean).join('；') || '回合已结束，后台任务还在运行';
}

/** Puts what was read from the machines and the Portal on the page, touching only what changed. */
export function publishBoard(core: EngineCore): void {
  const { state, store } = core;
  const previous = store.getState();
  const rows = core.sessionRows();
  const next: Partial<WorkbenchStoreState> = {
    nodesLoaded: state.nodesLoaded,
    nodesError: state.nodesError,
    projectsError: state.workbench.error,
    projectsSupported: state.workbench.supported,
    activitySupported: state.portal.supported,
    mainNodeId: state.mainNodeId,
    viewingKey: state.viewing.key,
    pinnedKeys: keep(previous.pinnedKeys, state.pins),
    unwatchedKeys: keep(previous.unwatchedKeys, state.unwatched),
    orders: keepRecord(previous.orders, Object.fromEntries(state.orders)),
    inbox: keep(previous.inbox, state.inbox),
    sharedWithMe: keep(previous.sharedWithMe, state.sharedWithMe),
    sharedByMe: keep(previous.sharedByMe, state.sharedByMe),
  };

  // Machines
  const nodes: Record<string, WorkbenchMachineSummary> = {};
  for (const node of state.nodes) {
    const listing = core.machine(node.id);
    const reachable = core.machineOnline(node.id);
    const reported = state.portal.nodes.get(node.id);
    nodes[node.id] = {
      ...node,
      name: node.name || node.id,
      basePath: node.path.endsWith('/') ? node.path : `${node.path}/`,
      reachable,
      online: reachable === true,
      available: listing.status !== 'error',
      listing: listing.status,
      syncing: listing.syncing,
      error: listing.error,
      reporting: reported ? reported.online === true : null,
      ...(reported?.version ? { version: reported.version } : {}),
      ...(listing.copilotIsNative ? { copilotIsNative: true } : {}),
    };
  }
  next.nodesById = keepRecord(previous.nodesById, nodes);
  next.nodeIds = keep(previous.nodeIds, state.nodes.map((node) => node.id));

  // Sessions and their repositories
  const sessions: Record<string, WorkbenchSessionSummary> = {};
  const latestByProject = new Map<string, number>();
  for (const row of rows) {
    const projectId = core.sessionProjectId(row);
    sessions[row.key] = readSummary(row, projectId);
    if (projectId && !row.session.outsideListing) {
      latestByProject.set(projectId, Math.max(latestByProject.get(projectId) ?? 0, row.time));
    }
  }
  next.sessionsByKey = keepRecord(previous.sessionsByKey, sessions);
  next.sessionKeys = keep(previous.sessionKeys, rows.map((row) => row.key));

  const earlierRepositories = new Map(previous.repositories.map((repository) => [repository.key, repository]));
  const repositories = core.repositoryItems().map((item) => {
    const { group, node } = item;
    const key = `g:${node.id}:${group.key}`;
    const main = group.entries.findIndex((entry) => !entry.worktree);
    const repository: WorkbenchRepository = {
      key,
      nodeId: node.id,
      groupKey: group.key,
      name: group.name,
      path: memberPathForGroup(group),
      isStarred: group.isStarred,
      entries: group.entries.map(({ project, worktree }) => {
        const listed = project as ListedProject;
        return {
          nodeProjectId: listed.projectId,
          path: listed.fullPath,
          name: listed.displayName,
          worktree: worktree?.label ?? '',
          hasMore: listed.hasMore,
          loadingMore: listed.loadingMore,
          moreError: listed.moreError,
        };
      }),
      mainEntry: Math.max(main, 0),
      sessionKeys: core.itemSessions(item).filter((row) => !row.session.outsideListing).map((row) => row.key),
      total: repositoryTotal(item),
      time: item.time,
      covered: isCovered(core, item),
    };
    return keep(earlierRepositories.get(key), repository);
  });
  next.repositories = keep(previous.repositories, repositories);

  // Projects, in the user's order; those never dragged go by their latest session, then by name
  const projects = arrange(
    state.workbench.projects,
    (project) => project.id,
    (left, right) => (latestByProject.get(right.id) ?? 0) - (latestByProject.get(left.id) ?? 0) || left.name.localeCompare(right.name),
    state.orders.get('projects'),
  );
  next.projectsById = keepRecord(
    previous.projectsById,
    Object.fromEntries(projects.map((project): [string, WorkbenchProject] => [project.id, project])),
  );
  next.projectIds = keep(previous.projectIds, projects.map((project) => project.id));

  next.pinStates = keepRecord(previous.pinStates, readPinStates(core, sessions));

  const unwatchedTree = withSubSessions(state.unwatched, rows, {
    keyOf: (row) => row.key,
    parentKeyOf: (row) => (row.session.parentSessionId ? sessionKey(row.node.id, row.session.parentSessionId) : null),
  });
  next.unwatchedTree = keepRecord(previous.unwatchedTree, Object.fromEntries([...unwatchedTree].map((key) => [key, true as const])));

  const activity = readActivity(core, sessions);
  next.activityByKey = keepRecord(previous.activityByKey, activity);
  next.overview = state.portal.supported === true ? keep(previous.overview ?? undefined, readOverview(core, next.activityByKey, sessions, unwatchedTree)) : null;

  next.workspaceFiles = keep(previous.workspaceFiles ?? undefined, readFileContext(core));

  const changed = Object.fromEntries(Object.entries(next)
    .filter(([key, value]) => !Object.is(previous[key as keyof WorkbenchStoreState], value))) as Partial<WorkbenchStoreState>;
  store.setState({ ...changed, lastSyncedAt: Date.now() });
}

function readSummary(row: SessionRow, projectId: string | null): WorkbenchSessionSummary {
  const { session, entry, item } = row;
  const title = sessionTitle(session);
  return {
    key: row.key,
    nodeId: row.node.id,
    sessionId: session.id,
    projectId,
    nodeProjectId: entry.project.projectId,
    path: entry.project.fullPath,
    directory: entry.project.fullPath,
    title,
    summary: title,
    provider: providerOf(session),
    time: row.time,
    updatedAt: row.time || null,
    createdAt: session.createdAt || session.created_at || null,
    parentSessionId: session.parentSessionId ?? null,
    desktopOwned: Boolean(session.desktopOwned),
    outsideListing: Boolean(session.outsideListing),
    repositoryKey: `g:${row.node.id}:${item.group.key}`,
    repositoryName: item.group.name,
  };
}

/**
 * Pins without a row: one whose machine is being read or cannot be reached
 * waits behind a note, an archived one stays out of sight until it is
 * restored, and one that is gone keeps a row to unpin it.
 */
function readPinStates(core: EngineCore, sessions: Readonly<Record<string, WorkbenchSessionSummary>>): Record<string, WorkbenchPinState> {
  const { state } = core;
  const states: Record<string, WorkbenchPinState> = {};
  for (const key of state.pins) {
    if (sessions[key]) continue;
    const { nodeId, sessionId } = splitSessionKey(key);
    const node = core.nodeById(nodeId);
    const lookup = state.pinLookups.get(key);
    const machine = state.machines.get(nodeId);
    if (!node) {
      if (state.nodesLoaded && !state.nodesError) states[key] = { missing: '这台机器已不在账号中' };
    } else if (!machine?.projects) {
      states[key] = { note: machine?.status === 'error' ? `${node.name} 不可用` : `正在读取 ${node.name}…` };
    } else if (core.findSession(nodeId, sessionId)) {
      // Listed, but as a copy another machine shows.
    } else if (!lookup || lookup.status === 'loading') {
      states[key] = { note: `正在读取 ${node.name}…` };
    } else if (lookup.status === 'missing') {
      states[key] = { missing: '找不到这个会话' };
    } else if (lookup.status === 'failed') {
      states[key] = { missing: '读取失败', detail: lookup.error };
    }
  }
  return states;
}

function readPortalEntry(core: EngineCore, entry: PortalSession, sessions: Readonly<Record<string, WorkbenchSessionSummary>>): WorkbenchSessionActivity {
  const key = sessionKey(entry.nodeId, entry.sessionId);
  const session = sessions[key];
  // Listed, but as a copy another machine shows.
  const found = session ? null : core.findSession(entry.nodeId, entry.sessionId);
  const reports = core.reportsToPortal(entry.nodeId);
  return {
    ...(reports ? entry : unreportedActivity(entry, core.state.running.nodes.get(entry.nodeId))),
    key,
    title: session?.title ?? (found ? sessionTitle(found.session) : unknownTitle(entry.sessionId)),
    provider: entry.provider || session?.provider || '',
    machine: core.nodeName(entry.nodeId),
    projectId: session ? session.projectId ?? null : core.projectById(core.state.workbench.placements.get(key))?.id ?? null,
    offline: !reports,
  };
}

/** Every session something is known about: from the Portal, else from the machine itself. */
function readActivity(core: EngineCore, sessions: Readonly<Record<string, WorkbenchSessionSummary>>): Record<string, WorkbenchSessionActivity> {
  const { state } = core;
  const activity: Record<string, WorkbenchSessionActivity> = {};
  for (const entry of state.portal.sessions) {
    if (!core.nodeById(entry.nodeId)) continue;
    const read = readPortalEntry(core, entry, sessions);
    activity[read.key] = read;
  }
  for (const session of Object.values(sessions)) {
    if (core.reportsToPortal(session.nodeId)) continue;
    const entries = state.running.nodes.get(session.nodeId);
    const entry = entries?.get(session.sessionId);
    const localState = sessionState({
      entry,
      listed: Boolean(entries),
      viewing: session.key === state.viewing.key,
      seenAt: state.seen.at.get(session.key) ?? state.seen.since,
      lastListedAt: state.running.listedAt.get(session.key),
      activityAt: session.time,
    });
    if (!localState && !activity[session.key]) continue;
    activity[session.key] = {
      ...(activity[session.key] ?? {
        key: session.key,
        nodeId: session.nodeId,
        sessionId: session.sessionId,
        title: session.title,
        provider: session.provider,
        machine: core.nodeName(session.nodeId),
        projectId: session.projectId ?? null,
      }),
      state: localState === 'done' || !localState ? activity[session.key]?.state ?? 'idle' : localState,
      localState,
      ...(entry ? { detail: runningDetail(entry) } : localState === 'done' ? { detail: '上次打开后已完成' } : {}),
    };
  }
  return activity;
}

/** The overview's sessions; those the user does not watch are apart, in no group and no count. */
function readOverview(
  core: EngineCore,
  activity: Readonly<Record<string, WorkbenchSessionActivity>>,
  sessions: Readonly<Record<string, WorkbenchSessionSummary>>,
  unwatchedTree: ReadonlySet<string>,
): { entries: WorkbenchSessionActivity[]; unwatched: WorkbenchSessionActivity[] } {
  const { state } = core;
  const all = state.portal.sessions
    .map((entry) => activity[sessionKey(entry.nodeId, entry.sessionId)])
    .filter((entry): entry is WorkbenchSessionActivity => Boolean(entry));
  const active = new Set(all.map((entry) => entry.key));
  const quiet = state.unwatched.filter((key) => !active.has(key)).map((key): WorkbenchSessionActivity => {
    const { nodeId, sessionId } = splitSessionKey(key);
    const session = sessions[key];
    const found = session ? null : core.findSession(nodeId, sessionId);
    const lookup = session || found ? null : state.unwatchedLookups.get(key);
    return {
      key,
      nodeId,
      sessionId,
      state: 'idle',
      title: session?.title ?? (found ? sessionTitle(found.session) : lookup?.title || unknownTitle(sessionId)),
      provider: session?.provider ?? providerOf(found?.session),
      machine: core.nodeName(nodeId),
      projectId: (session ? session.projectId : core.projectById(state.workbench.placements.get(key))?.id) ?? null,
      offline: state.portal.nodes.has(nodeId) && !core.reportsToPortal(nodeId),
      ...(session?.time ? { lastActivity: session.time } : {}),
      ...(session || found ? {} : { note: core.nodeById(nodeId) ? UNWATCHED_NOTES[lookup?.status ?? ''] ?? '' : '这台机器已不在账号中' }),
      ...(lookup?.status === 'archived' ? { archived: true } : {}),
    };
  });
  return {
    entries: all.filter((entry) => !unwatchedTree.has(entry.key)),
    unwatched: [...all.filter((entry) => unwatchedTree.has(entry.key)), ...quiet],
  };
}

/** What the files panel of the session or draft on screen can browse: its whole project, on every machine. */
function readFileContext(core: EngineCore): WorkbenchFileContext | null {
  const { state, store } = core;
  const route = store.getState().activeRoute;
  if (route.kind !== 'session' && route.kind !== 'new-session') return null;
  const row = route.kind === 'session' ? core.sessionRow(sessionKey(route.nodeId, route.sessionId)) : null;
  const path = route.kind === 'session' ? row?.entry.project.fullPath : route.directory;
  if (!path) return null;
  const project = core.projectById(route.kind === 'session' ? row && core.sessionProjectId(row) : route.workbenchProjectId);
  // A repository in no project still offers its main checkout and worktrees.
  const directories = project?.directories as Array<{ nodeId: string; path: string; worktrees?: string[] }> | undefined
    ?? row?.item.group.entries.map((entry) => ({ nodeId: route.nodeId, path: entry.project.fullPath }))
    ?? [];
  return {
    projectId: project?.id ?? '',
    name: project?.name || (row?.entry.project as ListedProject | undefined)?.displayName || (route.kind === 'new-session' ? route.name : '') || '',
    sessionId: route.kind === 'session' ? route.sessionId : '',
    currentRootId: `${route.nodeId}:${pathKey(path)}`,
    roots: projectFileRoots({
      directories,
      current: { nodeId: route.nodeId, path },
      machines: state.nodes.map((node) => ({
        nodeId: node.id,
        name: node.name,
        basePath: node.path.endsWith('/') ? node.path : `${node.path}/`,
        available: core.machineAvailable(node.id),
        projects: state.machines.get(node.id)?.projects ?? undefined,
      })),
    }),
  };
}

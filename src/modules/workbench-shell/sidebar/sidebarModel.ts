import {
  activityGroup,
  cardState,
} from '@/modules/workbench-shell/model/overviewModel';
import {
  arrange,
  buildSessionTree,
  pinnedRows,
} from '@/modules/workbench-shell/model/workbenchModel';
import type { SessionTreeNode } from '@/modules/workbench-shell/model/workbenchModel';
import type {
  WorkbenchMachineSummary,
  WorkbenchProject,
  WorkbenchRoute,
  WorkbenchSessionActivity,
  WorkbenchSessionSummary,
  WorkbenchSharedGrant,
  WorkbenchStoreState,
} from '@/modules/workbench-shell/store';

export type SidebarViewMode = 'projects' | 'machines';

export type SidebarSessionAction =
  | 'open'
  | 'open-external'
  | 'pin'
  | 'unpin'
  | 'mark-read'
  | 'share'
  | 'archive';

export type SidebarBatchAction = 'pin' | 'unpin' | 'mark-read' | 'archive';

export type SessionSidebarVisualState =
  | 'waiting'
  | 'failed'
  | 'running'
  | 'background'
  | 'done'
  | '';

export type SidebarTreeEntry = {
  key: string;
  nodeId: string;
  sessionId: string;
  parentKey: string | null;
  projectId: string | null;
  timeMs: number;
};

export type SidebarAttentionCounts = {
  waiting: number;
  unread: number;
  inbox: number;
  active: boolean;
};

/** Parses numeric ms or ISO string timestamp into epoch milliseconds (0 when absent/invalid). */
export function toTimestampMs(value: unknown): number {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : 0;
  }
  if (typeof value === 'string' && value.trim()) {
    const asNumber = Number(value);
    if (Number.isFinite(asNumber) && asNumber > 0) return asNumber;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }
  return 0;
}

/** Human-readable display title for a session row. */
export function getSessionDisplayTitle(
  session: WorkbenchSessionSummary | undefined,
  fallbackId?: string,
): string {
  const title = typeof session?.title === 'string' ? session.title.trim() : '';
  if (title) return title;
  const summary = typeof session?.summary === 'string' ? session.summary.trim() : '';
  if (summary) return summary;
  return fallbackId || session?.sessionId || '未命名会话';
}

/** Latest known timestamp for sorting and compact relative time display. */
export function getSessionTimeMs(
  session: WorkbenchSessionSummary | undefined,
  activity?: WorkbenchSessionActivity | undefined,
): number {
  return Math.max(
    toTimestampMs(activity?.turnEndedAt),
    toTimestampMs(activity?.lastActivityAt),
    toTimestampMs(activity?.since),
    toTimestampMs(session?.updatedAt),
    toTimestampMs(session?.createdAt),
  );
}

/** Maps a session's activity entry to its semantic sidebar visual indicator. */
export function deriveSessionSidebarStatus(
  activity: WorkbenchSessionActivity | undefined,
  isViewing: boolean,
): SessionSidebarVisualState {
  if (!activity) return '';
  const turnEndedAt = toTimestampMs(activity.turnEndedAt) || undefined;
  const readAt = toTimestampMs(activity.readAt) || undefined;
  const entry = {
    state: activity.status,
    turnEndedAt,
    readAt,
    outcome: activity.outcome,
  };
  const group = activityGroup(entry, { viewing: isViewing });
  const visual = cardState(entry, group);
  if (visual === 'unread') return 'done';
  if (visual === 'idle') return '';
  return visual;
}

/** Collects deduplicated pinned session keys across scopes in deterministic order. */
export function extractPinnedKeys(
  pinsByScope: Readonly<Record<string, readonly string[]>>,
): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  const preferredScopes = ['global', 'default', 'pinned', 'all'];
  const keys = [
    ...preferredScopes.filter((scope) => Array.isArray(pinsByScope[scope])),
    ...Object.keys(pinsByScope).filter((scope) => !preferredScopes.includes(scope)),
  ];
  for (const scope of keys) {
    for (const item of pinsByScope[scope] ?? []) {
      if (typeof item === 'string' && item && !seen.has(item)) {
        seen.add(item);
        ordered.push(item);
      }
    }
  }
  return ordered;
}

/** Orders projects by saved user drag order, falling back to alphabetical name order. */
export function orderProjects(
  projectIds: readonly string[],
  projectsById: Readonly<Record<string, WorkbenchProject>>,
  ordersByScope: Readonly<Record<string, readonly string[]>>,
): WorkbenchProject[] {
  const projects = projectIds
    .map((id) => projectsById[id])
    .filter((project): project is WorkbenchProject => Boolean(project));
  const savedOrder = ordersByScope.projects ?? ordersByScope.project ?? ordersByScope.root;
  return arrange(
    projects,
    (project) => project.id,
    (left, right) => left.name.localeCompare(right.name, 'zh-CN'),
    savedOrder,
  );
}

/** Orders machines with online/main nodes prioritized unless user saved a custom order. */
export function orderMachines(
  nodeIds: readonly string[],
  nodesById: Readonly<Record<string, WorkbenchMachineSummary>>,
  ordersByScope: Readonly<Record<string, readonly string[]>>,
  mainNodeId: string | null,
): WorkbenchMachineSummary[] {
  const nodes = nodeIds
    .map((id) => nodesById[id])
    .filter((node): node is WorkbenchMachineSummary => Boolean(node));
  const savedOrder = ordersByScope.nodes ?? ordersByScope.machines;
  return arrange(
    nodes,
    (node) => node.id,
    (left, right) =>
      Number(right.id === mainNodeId) - Number(left.id === mainNodeId)
      || Number(right.online) - Number(left.online)
      || left.name.localeCompare(right.name, 'zh-CN'),
    savedOrder,
  );
}

/** Tests whether a session matches the active sidebar search query. */
export function matchesSessionSearch(
  session: WorkbenchSessionSummary,
  queryLower: string,
  nodeName: string,
  projectName: string,
): boolean {
  if (!queryLower) return true;
  const haystacks = [
    session.title,
    session.summary,
    session.sessionId,
    session.path,
    session.directory,
    session.provider,
    nodeName,
    projectName,
  ];
  return haystacks.some(
    (value) => typeof value === 'string' && value.toLowerCase().includes(queryLower),
  );
}

/** Builds a parent-child session forest sorted newest-first, filtered by search query. */
export function buildSidebarSessionForest(
  sessions: readonly WorkbenchSessionSummary[],
  options: {
    queryLower: string;
    nodesById: Readonly<Record<string, WorkbenchMachineSummary>>;
    projectsById: Readonly<Record<string, WorkbenchProject>>;
  },
): SessionTreeNode<SidebarTreeEntry>[] {
  const visibleSessions = sessions.filter((session) => !session.archived);
  const entries: SidebarTreeEntry[] = visibleSessions
    .map((session) => ({
      key: session.key,
      nodeId: session.nodeId,
      sessionId: session.sessionId,
      parentKey: session.parentSessionId ? `${session.nodeId}/${session.parentSessionId}` : null,
      projectId: session.projectId ?? null,
      timeMs: getSessionTimeMs(session),
    }))
    .sort((left, right) => right.timeMs - left.timeMs);

  const byKey = new Map(visibleSessions.map((session) => [session.key, session]));

  return buildSessionTree(entries, {
    keyOf: (entry) => entry.key,
    parentKeyOf: (entry) => entry.parentKey,
    matches: options.queryLower
      ? (entry) => {
          const session = byKey.get(entry.key);
          if (!session) return false;
          const nodeName = options.nodesById[entry.nodeId]?.name ?? entry.nodeId;
          const projectName = entry.projectId ? (options.projectsById[entry.projectId]?.name ?? '') : '';
          return matchesSessionSearch(session, options.queryLower, nodeName, projectName);
        }
      : null,
  });
}

/** Computes the pinned session forest, keeping pinned root order while preserving child subtrees. */
export function buildPinnedSessionForest(
  pinnedKeys: readonly string[],
  sessions: readonly WorkbenchSessionSummary[],
  options: {
    queryLower: string;
    nodesById: Readonly<Record<string, WorkbenchMachineSummary>>;
    projectsById: Readonly<Record<string, WorkbenchProject>>;
  },
): {
  forest: SessionTreeNode<SidebarTreeEntry>[];
  heldKeys: Set<string>;
} {
  if (!pinnedKeys.length) {
    return { forest: [], heldKeys: new Set() };
  }
  const activeSessions = sessions.filter((session) => !session.archived);
  const pinnedList = pinnedRows(pinnedKeys, activeSessions, {
    keyOf: (session) => session.key,
    parentKeyOf: (session) =>
      session.parentSessionId ? `${session.nodeId}/${session.parentSessionId}` : null,
  });
  const heldKeys = new Set(pinnedList.map((session) => session.key));
  const forest = buildSidebarSessionForest(pinnedList, options);
  const pinOrder = new Map(pinnedKeys.map((key, index) => [key, index]));
  forest.sort(
    (left, right) =>
      (pinOrder.get(left.key) ?? Number.MAX_SAFE_INTEGER)
      - (pinOrder.get(right.key) ?? Number.MAX_SAFE_INTEGER),
  );
  return { forest, heldKeys };
}

/** Filters shared grants matching the sidebar search query. */
export function filterSharedGrants(
  grantsById: Readonly<Record<string, WorkbenchSharedGrant>>,
  queryLower: string,
): WorkbenchSharedGrant[] {
  const list = Object.values(grantsById);
  if (!queryLower) return list;
  return list.filter((grant) =>
    [grant.title, grant.ownerName, grant.id, grant.nodeId].some(
      (value) => typeof value === 'string' && value.toLowerCase().includes(queryLower),
    ),
  );
}

/** Computes sidebar Overview/Focus badge counts from store state. */
export function selectSidebarAttentionCounts(state: WorkbenchStoreState): SidebarAttentionCounts {
  const viewingKey =
    state.activeRoute.kind === 'session'
      ? `${state.activeRoute.nodeId}/${state.activeRoute.sessionId}`
      : '';
  let waiting = 0;
  let unread = 0;
  for (const activity of Object.values(state.activityByKey)) {
    const group = activityGroup(
      {
        state: activity.status,
        turnEndedAt: toTimestampMs(activity.turnEndedAt) || undefined,
        readAt: toTimestampMs(activity.readAt) || undefined,
        outcome: activity.outcome,
      },
      { viewing: activity.key === viewingKey },
    );
    if (group === 'waiting') waiting += 1;
    else if (group === 'unread') unread += 1;
  }

  let inbox = 0;
  for (const message of Object.values(state.inboxMessagesById)) {
    if (!message.status || message.status === 'pending' || message.status === 'awaiting_approval') {
      inbox += 1;
    }
  }

  return {
    waiting,
    unread,
    inbox,
    active: state.activeRoute.kind === 'overview' && state.activeRoute.tab === 'activity',
  };
}

export function isSidebarAttentionEqual(
  left: SidebarAttentionCounts,
  right: SidebarAttentionCounts,
): boolean {
  return (
    left.waiting === right.waiting
    && left.unread === right.unread
    && left.inbox === right.inbox
    && left.active === right.active
  );
}

/** True when `route` points to the given `sessionKey`. */
export function isSessionRouteActive(route: WorkbenchRoute, key: string): boolean {
  return route.kind === 'session' && `${route.nodeId}/${route.sessionId}` === key;
}

/** Localized accessible label for a sidebar visual status. */
export function statusAriaLabel(status: SessionSidebarVisualState): string {
  switch (status) {
    case 'waiting':
      return '等待处理';
    case 'failed':
      return '出错';
    case 'running':
      return '运行中';
    case 'background':
      return '后台运行中';
    case 'done':
      return '已完成未读';
    default:
      return '';
  }
}

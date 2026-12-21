import {
  OVERVIEW_GROUPS,
  attentionCounts,
  groupActivity,
  projectCards,
} from '@/modules/workbench-shell/model/overviewModel';
import type {
  GroupedOverviewActivity,
  OverviewActivityEntry,
  OverviewGroupId,
  OverviewProjectCard,
} from '@/modules/workbench-shell/model/overviewModel';
import { sessionKey } from '@/modules/workbench-shell/model/workbenchModel';
import {
  getSessionDisplayTitle,
  getSessionTimeMs,
  orderMachines,
  orderProjects,
  toTimestampMs,
} from '@/modules/workbench-shell/sidebar/sidebarModel';
import type {
  WorkbenchInboxMessage,
  WorkbenchMachineSummary,
  WorkbenchProject,
  WorkbenchSessionActivity,
  WorkbenchSessionSummary,
} from '@/modules/workbench-shell/store';

export type OverviewFocusFilter = 'attention' | 'running' | 'all';

export type OverviewNewSessionTarget = {
  nodeId?: string;
  projectId?: string | null;
  directory?: string;
};

export type OverviewSessionEntry = OverviewActivityEntry & {
  key: string;
  title: string;
  projectId: string | null;
  machineName: string;
  machineOffline: boolean;
  provider: string;
  summaryText: string;
  summaryAt: number;
};

export type OverviewProjectQuickLink = {
  project: WorkbenchProject;
  counts: Record<OverviewGroupId, number>;
  totalSessions: number;
  attentionTotal: number;
  runningTotal: number;
  rank: number;
  latest: number;
};

export type OverviewMachinesStats = {
  machines: WorkbenchMachineSummary[];
  onlineCount: number;
  offlineCount: number;
  preferredOnlineNodeId: string | undefined;
};

export type OverviewDerivedSnapshot = {
  machinesStats: OverviewMachinesStats;
  entries: OverviewSessionEntry[];
  groups: GroupedOverviewActivity<OverviewSessionEntry>;
  attention: { waiting: number; unread: number };
  runningCount: number;
  pendingInbox: WorkbenchInboxMessage[];
  projectLinks: OverviewProjectQuickLink[];
};

const EMPTY_GROUP_COUNTS: Record<OverviewGroupId, number> = {
  waiting: 0,
  unread: 0,
  running: 0,
  background: 0,
  idle: 0,
};

function extractSummaryText(
  session: WorkbenchSessionSummary | undefined,
  activity: WorkbenchSessionActivity | undefined,
): { text: string; at: number } {
  const latestText =
    typeof activity?.latestSummary?.text === 'string' ? activity.latestSummary.text.trim() : '';
  if (latestText) {
    return { text: latestText, at: toTimestampMs(activity?.latestSummary?.at) };
  }
  const activitySummary = typeof activity?.summary === 'string' ? activity.summary.trim() : '';
  if (activitySummary) {
    return { text: activitySummary, at: toTimestampMs(activity?.turnEndedAt ?? activity?.lastActivityAt) };
  }
  const sessionSummary = typeof session?.summary === 'string' ? session.summary.trim() : '';
  if (sessionSummary) {
    return { text: sessionSummary, at: toTimestampMs(session?.updatedAt) };
  }
  return { text: '', at: 0 };
}

function toOverviewEntry(
  key: string,
  nodeId: string,
  sessionId: string,
  session: WorkbenchSessionSummary | undefined,
  activity: WorkbenchSessionActivity | undefined,
  nodesById: Readonly<Record<string, WorkbenchMachineSummary>>,
): OverviewSessionEntry {
  const node = nodesById[nodeId];
  const machineName = node?.name || nodeId;
  const machineOffline = node ? !node.online : false;

  const rawState =
    typeof activity?.state === 'string' && activity.state
      ? activity.state
      : activity?.waitingForUser
        ? 'waiting'
        : activity?.status ?? 'idle';

  const turnEndedAt = toTimestampMs(activity?.turnEndedAt);
  const readAt = toTimestampMs(activity?.readAt);
  const lastActivity =
    toTimestampMs(activity?.lastActivity ?? activity?.lastActivityAt)
    || getSessionTimeMs(session, activity);
  const since = toTimestampMs(activity?.since) || lastActivity || turnEndedAt;
  const { text: summaryText, at: summaryAt } = extractSummaryText(session, activity);

  return {
    key,
    nodeId,
    sessionId,
    state: rawState,
    waitingKind: activity?.waitingKind,
    outcome: activity?.outcome,
    since: since || undefined,
    lastActivity: lastActivity || undefined,
    turnEndedAt: turnEndedAt || undefined,
    readAt: readAt || undefined,
    title: getSessionDisplayTitle(session, sessionId),
    projectId: session?.projectId ?? null,
    machineName,
    machineOffline,
    provider: session?.provider ?? 'claude',
    summaryText,
    summaryAt,
  };
}

/** Collects pending cross-user inbox messages needing approval. */
export function selectPendingInboxMessages(
  inboxMessagesById: Readonly<Record<string, WorkbenchInboxMessage>>,
): WorkbenchInboxMessage[] {
  return Object.values(inboxMessagesById)
    .filter((msg) => !msg.status || msg.status === 'pending' || msg.status === 'awaiting_approval')
    .sort((left, right) => toTimestampMs(right.createdAt) - toTimestampMs(left.createdAt));
}

/** Builds the complete Overview view-model from normalized Workbench store slices. */
export function buildOverviewSnapshot(input: {
  nodeIds: readonly string[];
  nodesById: Readonly<Record<string, WorkbenchMachineSummary>>;
  projectIds: readonly string[];
  projectsById: Readonly<Record<string, WorkbenchProject>>;
  sessionsByKey: Readonly<Record<string, WorkbenchSessionSummary>>;
  activityByKey: Readonly<Record<string, WorkbenchSessionActivity>>;
  inboxMessagesById: Readonly<Record<string, WorkbenchInboxMessage>>;
  ordersByScope: Readonly<Record<string, readonly string[]>>;
  mainNodeId: string | null;
  viewingKey: string;
}): OverviewDerivedSnapshot {
  const machines = orderMachines(input.nodeIds, input.nodesById, input.ordersByScope, input.mainNodeId);
  let onlineCount = 0;
  let offlineCount = 0;
  for (const machine of machines) {
    if (machine.online) onlineCount += 1;
    else offlineCount += 1;
  }

  const mainOnline = input.mainNodeId && input.nodesById[input.mainNodeId]?.online ? input.mainNodeId : undefined;
  const firstOnline = machines.find((machine) => machine.online)?.id;
  const preferredOnlineNodeId = mainOnline ?? firstOnline;

  // Merge non-archived sessions and activity entries into a deduplicated list.
  const entryMap = new Map<string, OverviewSessionEntry>();

  for (const session of Object.values(input.sessionsByKey)) {
    if (session.archived) continue;
    const key = session.key || sessionKey(session.nodeId, session.sessionId);
    entryMap.set(
      key,
      toOverviewEntry(
        key,
        session.nodeId,
        session.sessionId,
        session,
        input.activityByKey[key],
        input.nodesById,
      ),
    );
  }

  for (const activity of Object.values(input.activityByKey)) {
    const key = activity.key || sessionKey(activity.nodeId, activity.sessionId);
    if (entryMap.has(key)) continue;
    const session = input.sessionsByKey[key];
    if (session?.archived) continue;
    entryMap.set(
      key,
      toOverviewEntry(
        key,
        activity.nodeId,
        activity.sessionId,
        session,
        activity,
        input.nodesById,
      ),
    );
  }

  const entries = Array.from(entryMap.values());
  const groups = groupActivity(entries, { viewing: input.viewingKey });
  const attention = attentionCounts(groups);
  const runningCount = groups.running.length + groups.background.length;
  const pendingInbox = selectPendingInboxMessages(input.inboxMessagesById);

  const orderedProjects = orderProjects(input.projectIds, input.projectsById, input.ordersByScope);
  const cardsByProjectId = new Map<string, OverviewProjectCard>();
  const computedCards = projectCards(
    entries,
    (nodeId, sessionId) => entryMap.get(sessionKey(nodeId, sessionId))?.projectId ?? null,
    { viewing: input.viewingKey },
  );
  for (const card of computedCards) {
    if (card.projectId) {
      cardsByProjectId.set(card.projectId, card);
    }
  }

  const projectLinks: OverviewProjectQuickLink[] = orderedProjects.map((project, orderIndex) => {
    const card = cardsByProjectId.get(project.id);
    const counts = card ? card.counts : { ...EMPTY_GROUP_COUNTS };
    const totalSessions = OVERVIEW_GROUPS.reduce((sum, group) => sum + counts[group], 0);
    const attentionTotal = counts.waiting + counts.unread;
    const runningTotal = counts.running + counts.background;
    const rank = card && card.rank >= 0 ? card.rank : OVERVIEW_GROUPS.length + orderIndex;
    return {
      project,
      counts,
      totalSessions,
      attentionTotal,
      runningTotal,
      rank,
      latest: card?.latest ?? 0,
    };
  });

  projectLinks.sort((left, right) => left.rank - right.rank || right.latest - left.latest);

  return {
    machinesStats: {
      machines,
      onlineCount,
      offlineCount,
      preferredOnlineNodeId,
    },
    entries,
    groups,
    attention,
    runningCount,
    pendingInbox,
    projectLinks,
  };
}

import { ACTIVITY_CLOCK_SLACK_MS, sessionKey, splitSessionKey } from '@/modules/workbench-shell/model/workbenchModel';
import type { RunningSessionEntry, SeenRecord } from '@/modules/workbench-shell/model/workbenchModel';

/**
 * Grouping for the Workbench overview from what machines report to the Portal
 * (`GET /api/workbench/activity`). Pure rules with zero DOM dependency.
 */

export const OVERVIEW_TABS = Object.freeze(['sessions', 'usage', 'settings', 'admin'] as const);
export type OverviewTabId = (typeof OVERVIEW_TABS)[number];

export const OVERVIEW_TAB_LABELS: Readonly<Record<OverviewTabId, string>> = Object.freeze({
  sessions: '会话',
  usage: '用量',
  settings: '设置',
  admin: '管理',
});

/** The tab named in the address when this user may see it, else the first. */
export function readOverviewTab(value: unknown, { admin = false }: { admin?: boolean } = {}): OverviewTabId {
  if (typeof value === 'string' && (OVERVIEW_TABS as readonly string[]).includes(value)) {
    const tab = value as OverviewTabId;
    return tab !== 'admin' || admin ? tab : 'sessions';
  }
  return 'sessions';
}

export const OVERVIEW_GROUPS = Object.freeze(['waiting', 'unread', 'running', 'background', 'idle'] as const);
export type OverviewGroupId = (typeof OVERVIEW_GROUPS)[number];

export type OverviewActivityEntry = {
  nodeId: string;
  sessionId: string;
  state: string;
  waitingKind?: string;
  outcome?: string;
  since?: number;
  lastActivity?: number;
  turnEndedAt?: number;
  readAt?: number;
  stale?: boolean;
  [key: string]: unknown;
};

/** What a session card says it is at: its group, with a failed turn told apart from waiting. */
export function cardState(
  entry: Pick<OverviewActivityEntry, 'state'>,
  group: OverviewGroupId,
): OverviewGroupId | 'failed' {
  return group === 'waiting' && entry.state !== 'waiting' ? 'failed' : group;
}

export const GROUP_LABELS: Readonly<Record<OverviewGroupId, string>> = Object.freeze({
  waiting: '等你',
  unread: '待看',
  running: '进行中',
  background: '后台',
  idle: '最近空闲',
});

/**
 * What a session is doing as far as is known, once its machine stopped
 * reporting (`entry` is what it last reported): what the machine itself says
 * when it still answers (`running`: its running-sessions list), else `stale`.
 */
export function unreportedActivity<T extends Pick<OverviewActivityEntry, 'sessionId' | 'state' | 'waitingKind' | 'since'>>(
  entry: T,
  running: ReadonlyMap<string, RunningSessionEntry> | null | undefined,
): T & { stale?: boolean } {
  if (!running) return { ...entry, stale: true };
  const now = running.get(entry.sessionId);
  const state = !now ? 'idle' : now.waitingForUser ? 'waiting' : now.background ? 'background' : 'running';
  const startedAt = typeof now?.startedAt === 'number' ? now.startedAt : entry.since;
  return {
    ...entry,
    state,
    waitingKind: state === 'waiting' ? now?.waitingKind : undefined,
    since: state === entry.state ? entry.since : startedAt,
  };
}

/**
 * Which group a session's activity puts it in. One that last waited on a
 * machine out of reach (`stale`) does not need the user: nobody can answer it there.
 */
export function activityGroup(
  entry: Pick<OverviewActivityEntry, 'state' | 'turnEndedAt' | 'readAt' | 'outcome' | 'stale'>,
  { viewing = false }: { viewing?: boolean } = {},
): OverviewGroupId {
  if (entry.state === 'waiting') return entry.stale ? 'idle' : 'waiting';
  if (entry.state === 'running') return 'running';
  const unread =
    !viewing
    && typeof entry.turnEndedAt === 'number'
    && Number.isFinite(entry.turnEndedAt)
    && entry.turnEndedAt > (entry.readAt ?? 0) + ACTIVITY_CLOCK_SLACK_MS;
  if (unread) return entry.outcome === 'failed' ? 'waiting' : 'unread';
  return entry.state === 'background' ? 'background' : 'idle';
}

/** When something last happened to a session, for ordering. */
export function activityTime(entry: Pick<OverviewActivityEntry, 'since' | 'lastActivity' | 'turnEndedAt'>): number {
  return Math.max(entry.since ?? 0, entry.lastActivity ?? 0, entry.turnEndedAt ?? 0);
}

/** The sidebar's state bar for a group: unread shows as done, idle as nothing. */
export function sidebarState(group: OverviewGroupId): 'waiting' | 'running' | 'background' | 'done' | '' {
  if (group === 'unread') return 'done';
  return group === 'idle' ? '' : group;
}

/** "12 分钟", "3 小时": how long, rounded down. */
export function durationText(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return '不到 1 分钟';
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours} 小时` : `${Math.floor(hours / 24)} 天`;
}

function agoText(time: number, now: number): string {
  return now - time < 60_000 ? '刚刚' : `${durationText(now - time)}前`;
}

/** Short tabular relative time for the New UI ("刚刚", "6m", "2h", "1d", "11/13"). */
export function compactTime(time: number, now = Date.now()): string {
  if (!Number.isFinite(time) || time <= 0) return '';
  const delta = Math.max(0, now - time);
  const minutes = Math.floor(delta / 60_000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  const date = new Date(time);
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

const ENDINGS: Readonly<Record<string, string>> = Object.freeze({ failed: '出错', interrupted: '被中断' });

/** What a session's row says about time in its group. */
export function activityText(entry: OverviewActivityEntry, group: OverviewGroupId, now: number): string {
  const ended = entry.turnEndedAt ?? entry.since ?? 0;
  if (group === 'waiting' && entry.state === 'waiting') return `等了 ${durationText(now - (entry.since ?? 0))}`;
  if (group === 'waiting' || group === 'unread') {
    const ending = entry.outcome ? ENDINGS[entry.outcome] : undefined;
    return `${agoText(ended, now)}${ending ?? '跑完'}`;
  }
  if (group === 'running') return `运行了 ${durationText(now - (entry.since ?? 0))}`;
  if (group === 'background') return `${agoText(ended, now)}回合结束，后台还在跑`;
  return agoText(activityTime(entry), now);
}

const WAITING_DETAILS: Readonly<Record<string, string>> = Object.freeze({
  permission: '等待你确认权限',
  question: '等待你回答问题',
});

/** The longer line for a session's state bar. */
export function groupDetail(entry: OverviewActivityEntry, group: OverviewGroupId): string {
  if (group === 'waiting') {
    if (entry.state === 'waiting') {
      return (entry.waitingKind ? WAITING_DETAILS[entry.waitingKind] : undefined) ?? '等待你处理';
    }
    return '上一回合出错';
  }
  if (group === 'unread') return entry.outcome === 'interrupted' ? '上次打开后回合被中断' : '上次打开后已完成';
  if (group === 'running') return '进行中';
  if (group === 'idle' && entry.state === 'waiting') return '机器停止上报前在等你';
  return group === 'background' ? '回合已结束，后台任务还在运行' : '';
}

const ORDER: Readonly<Record<OverviewGroupId, (a: OverviewActivityEntry, b: OverviewActivityEntry) => number>> = {
  waiting: (a, b) =>
    (a.state === 'waiting' ? (a.since ?? 0) : (a.turnEndedAt ?? 0))
    - (b.state === 'waiting' ? (b.since ?? 0) : (b.turnEndedAt ?? 0)),
  unread: (a, b) => (b.turnEndedAt ?? 0) - (a.turnEndedAt ?? 0),
  running: (a, b) => (b.since ?? 0) - (a.since ?? 0),
  background: (a, b) => (b.since ?? 0) - (a.since ?? 0),
  idle: (a, b) => activityTime(b) - activityTime(a),
};

export type GroupedOverviewActivity<T extends OverviewActivityEntry = OverviewActivityEntry> = Record<
  OverviewGroupId,
  T[]
>;

/** The sessions in each group, each group in its own order. */
export function groupActivity<T extends OverviewActivityEntry>(
  entries: readonly T[],
  { viewing = '' }: { viewing?: string } = {},
): GroupedOverviewActivity<T> {
  const groups: GroupedOverviewActivity<T> = {
    waiting: [],
    unread: [],
    running: [],
    background: [],
    idle: [],
  };
  for (const entry of entries) {
    const group = activityGroup(entry, { viewing: sessionKey(entry.nodeId, entry.sessionId) === viewing });
    groups[group].push(entry);
  }
  for (const group of OVERVIEW_GROUPS) groups[group].sort(ORDER[group]);
  return groups;
}

/** `[entry, group]` for the sessions the user does not watch, the latest activity first whatever they need. */
export function unwatchedActivity<T extends OverviewActivityEntry>(
  entries: readonly T[],
  { viewing = '' }: { viewing?: string } = {},
): Array<[T, OverviewGroupId]> {
  const groups = groupActivity(entries, { viewing });
  return OVERVIEW_GROUPS.flatMap((group) => groups[group].map((entry): [T, OverviewGroupId] => [entry, group]))
    .sort(([left], [right]) => activityTime(right) - activityTime(left));
}

/** How many sessions need the user: waiting (including failed) and unread. */
export function attentionCounts<T extends OverviewActivityEntry>(
  groups: GroupedOverviewActivity<T>,
): { waiting: number; unread: number } {
  return { waiting: groups.waiting.length, unread: groups.unread.length };
}

export type OverviewProjectCard = {
  projectId: string | null;
  counts: Record<OverviewGroupId, number>;
  rank: number;
  latest: number;
};

/** One card per project, most in need of the user first. */
export function projectCards<T extends OverviewActivityEntry>(
  entries: readonly T[],
  projectOf: (nodeId: string, sessionId: string) => string | null | undefined,
  { viewing = '' }: { viewing?: string } = {},
): OverviewProjectCard[] {
  const byProject = new Map<string | null, T[]>();
  for (const entry of entries) {
    const projectId = projectOf(entry.nodeId, entry.sessionId) ?? null;
    const list = byProject.get(projectId);
    if (list) list.push(entry);
    else byProject.set(projectId, [entry]);
  }
  const cards: OverviewProjectCard[] = [...byProject].map(([projectId, sessions]) => {
    const groups = groupActivity(sessions, { viewing });
    const counts: Record<OverviewGroupId, number> = {
      waiting: groups.waiting.length,
      unread: groups.unread.length,
      running: groups.running.length,
      background: groups.background.length,
      idle: groups.idle.length,
    };
    const rank = OVERVIEW_GROUPS.findIndex((group) => counts[group] > 0);
    return { projectId, counts, rank, latest: Math.max(...sessions.map(activityTime)) };
  });
  return cards.sort((a, b) => a.rank - b.rank || b.latest - a.latest);
}

/** The browser's old read record as read marks for `PUT /api/workbench/reads`. */
export function seenRecordReads(
  record: SeenRecord,
  reportingNodes: ReadonlySet<string>,
): Array<{ nodeId: string; sessionId: string; at: number }> {
  const reads: Array<{ nodeId: string; sessionId: string; at: number }> = [];
  for (const [key, at] of record.at) {
    const { nodeId, sessionId } = splitSessionKey(key);
    if (reportingNodes.has(nodeId) && sessionId && Number.isSafeInteger(at) && at > 0) {
      reads.push({ nodeId, sessionId, at });
    }
  }
  return reads;
}

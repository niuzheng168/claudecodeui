import { sessionKey } from '@/modules/workbench-shell/model/workbenchModel';

/**
 * Pure rules for the Workbench project page: tabs (including Track 4 `automations`),
 * task states, resource grouping, and memory sections.
 */

export const PROJECT_TABS = Object.freeze(['delivery', 'prs', 'ado', 'memory', 'automations', 'settings'] as const);
export type ProjectTabId = (typeof PROJECT_TABS)[number];

export const TAB_LABELS: Readonly<Record<ProjectTabId, string>> = Object.freeze({
  delivery: '全面贯彻',
  prs: 'PR',
  ado: 'Work Items',
  memory: '记忆',
  automations: '自动化',
  settings: '设置',
});

/** ADO bookmarks have their own loader; retired local tasks are no longer fetched. */
export const PROJECT_DATA_KINDS = Object.freeze(['memory'] as const);

export const AUTO_DRIVE_HINT =
  '打开后，项目会话新建的 PR 自动开始持续攻坚，和在会话的「全面贯彻」里点「持续攻坚」一样：'
  + '在 PR 所在的机器上开后台会话修 CI、处理评审意见和冲突，CI 通过后在 Teams 请人评审，批准后合并。'
  + '等创建 PR 的会话停下才开始；手动关联的 PR 和打开之前的 PR 不算；每个 PR 只自动开始一次，停掉的不会再自动开始。';

/** The tab named in the address, else the first; bookmarks of the retired 会话 tab land there too. */
export function readTab(value: unknown): ProjectTabId {
  if (value === 'resources') return 'memory';
  if (value === 'tasks') return 'ado';
  if (typeof value === 'string' && (PROJECT_TABS as readonly string[]).includes(value)) {
    return value as ProjectTabId;
  }
  return 'delivery';
}

export const TASK_STATES = Object.freeze(['waiting', 'review', 'active', 'draft', 'done', 'cancelled'] as const);
export type ProjectTaskState = (typeof TASK_STATES)[number];

export const TASK_STATE_LABELS: Readonly<Record<ProjectTaskState, string>> = Object.freeze({
  waiting: '等你',
  review: '待验收',
  active: '进行中',
  draft: '未开始',
  done: '已完成',
  cancelled: '已取消',
});

export type ProjectTaskLike = {
  status: ProjectTaskState;
  updatedAt: number;
  session?: { nodeId: string; sessionId: string } | null;
  [key: string]: unknown;
};

export type ProjectTaskActivityLike = {
  state?: string;
  outcome?: string;
  turnEndedAt?: number;
};

export function taskState(
  task: Pick<ProjectTaskLike, 'status'>,
  entry?: ProjectTaskActivityLike | null,
): ProjectTaskState {
  if (task.status !== 'active') return task.status;
  if (!entry) return 'active';
  if (entry.state === 'waiting' || (entry.state !== 'running' && entry.outcome === 'failed')) return 'waiting';
  if (entry.state === 'running' || entry.state === 'background') return 'active';
  return typeof entry.turnEndedAt === 'number' && Number.isFinite(entry.turnEndedAt) ? 'review' : 'active';
}

export const TASK_FILTERS = Object.freeze({ open: '未完成', done: '已完成', cancelled: '已取消', all: '全部' } as const);
export type ProjectTaskFilter = keyof typeof TASK_FILTERS;

export type ProjectTaskRow<T extends ProjectTaskLike = ProjectTaskLike> = {
  task: T;
  state: ProjectTaskState;
};

export function filterTasks<T extends ProjectTaskLike>(
  rows: readonly ProjectTaskRow<T>[],
  filter: ProjectTaskFilter | string,
): ProjectTaskRow<T>[] {
  if (filter === 'all') return [...rows];
  if (filter === 'done' || filter === 'cancelled') return rows.filter((row) => row.state === filter);
  return rows.filter((row) => row.state !== 'done' && row.state !== 'cancelled');
}

export function sortTasks<T extends ProjectTaskLike>(rows: readonly ProjectTaskRow<T>[]): ProjectTaskRow<T>[] {
  return [...rows].sort(
    (a, b) => TASK_STATES.indexOf(a.state) - TASK_STATES.indexOf(b.state) || b.task.updatedAt - a.task.updatedAt,
  );
}

export function tasksBySession<T extends ProjectTaskLike>(tasks: readonly T[]): Map<string, T> {
  return new Map(
    tasks
      .filter((task): task is T & { session: { nodeId: string; sessionId: string } } => Boolean(task.session))
      .map((task) => [sessionKey(task.session.nodeId, task.session.sessionId), task]),
  );
}

export const RESOURCE_KINDS = Object.freeze(['environment', 'repository', 'document', 'link', 'rule'] as const);
export type ResourceKind = (typeof RESOURCE_KINDS)[number];

export const RESOURCE_KIND_LABELS: Readonly<Record<ResourceKind, string>> = Object.freeze({
  environment: '环境',
  repository: '代码仓库',
  document: '文档',
  link: '链接',
  rule: '规则',
});

export const MEMORY_KINDS = Object.freeze(['environment', 'decision', 'experience'] as const);
export type MemoryKind = (typeof MEMORY_KINDS)[number];

const MEMORY_GROUP_LABELS: Readonly<Record<MemoryKind, string>> = Object.freeze({
  environment: '环境',
  decision: '决策',
  experience: '经验',
});

const MEMORY_KIND_GROUPS: Readonly<Record<string, MemoryKind>> = Object.freeze({
  environment: 'environment',
  fact: 'environment',
  repository: 'environment',
  document: 'environment',
  link: 'environment',
  decision: 'decision',
  rule: 'decision',
  experience: 'experience',
});

/** Three UI categories, without migrating or discarding older stored kinds. */
export function memoryKindGroup(kind: string): MemoryKind {
  return Object.prototype.hasOwnProperty.call(MEMORY_KIND_GROUPS, kind)
    ? MEMORY_KIND_GROUPS[kind]
    : 'environment';
}

export const MEMORY_KIND_LABELS: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(
    Object.entries(MEMORY_KIND_GROUPS).map(([kind, group]) => [kind, MEMORY_GROUP_LABELS[group]]),
  ),
);

export const MEMORY_MODE_LABELS = Object.freeze({ manual: '手动保护', auto: '允许自动整理' } as const);

export type MemoryEntryLike = {
  kind: string;
  state: 'candidate' | 'adopted' | 'invalidated' | string;
  archived?: boolean;
  mode?: 'manual' | 'auto' | null;
  source?: string;
  updatedAt: number;
  [key: string]: unknown;
};

/** Old files have no explicit mode; a user-written file is protected by default. */
export function memoryMode(entry: Pick<MemoryEntryLike, 'mode' | 'source'>): 'manual' | 'auto' {
  return entry.mode ?? (entry.source === 'user' || entry.source?.startsWith('resource:') ? 'manual' : 'auto');
}

export const MEMORY_STATE_LABELS = Object.freeze({
  candidate: '候选',
  adopted: '已采纳',
  invalidated: '已失效',
} as const);

export type ResourceEntryLike = {
  kind: string;
  title: string;
  [key: string]: unknown;
};

/** Resources by kind, in the order of `RESOURCE_KINDS`, each kind by title. */
export function resourcesByKind<T extends ResourceEntryLike>(
  resources: readonly T[],
): Array<{ kind: ResourceKind; entries: T[] }> {
  return RESOURCE_KINDS.map((kind) => ({
    kind,
    entries: resources
      .filter((entry) => entry.kind === kind)
      .sort((a, b) => a.title.localeCompare(b.title, 'zh-CN')),
  })).filter((group) => group.entries.length > 0);
}

/** Memory as the page shows it: candidates, adopted by kind, archived, invalidated. */
export function memorySections<T extends MemoryEntryLike>(memory: readonly T[]): {
  candidates: T[];
  adopted: Array<{ kind: MemoryKind; entries: T[] }>;
  archived: T[];
  invalidated: T[];
} {
  const latest = (a: T, b: T) => b.updatedAt - a.updatedAt;
  return {
    candidates: memory.filter((entry) => entry.state === 'candidate').sort(latest),
    adopted: MEMORY_KINDS.map((kind) => ({
      kind,
      entries: memory
        .filter((entry) => entry.state === 'adopted' && !entry.archived && memoryKindGroup(entry.kind) === kind)
        .sort(latest),
    })).filter((group) => group.entries.length > 0),
    archived: memory.filter((entry) => entry.state === 'adopted' && Boolean(entry.archived)).sort(latest),
    invalidated: memory.filter((entry) => entry.state === 'invalidated').sort(latest),
  };
}

/** Who wrote a memory entry. */
export function memorySource(
  source: string,
): { label: string; session: { nodeId: string; sessionId: string } | null } {
  if (source === 'user') return { label: '你写的', session: null };
  if (source.startsWith('resource:')) return { label: '原资料迁入', session: null };
  if (source === 'coordinator') return { label: '项目牛马提议', session: null };
  if (source.startsWith('maintenance:')) return { label: '自动周整理', session: null };
  if (source.startsWith('session:')) {
    const key = source.slice('session:'.length);
    const slash = key.indexOf('/');
    if (slash > 0) {
      return {
        label: '会话自动总结',
        session: { nodeId: key.slice(0, slash), sessionId: key.slice(slash + 1) },
      };
    }
  }
  return { label: source, session: null };
}

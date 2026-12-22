import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';

/**
 * A project's pull requests as `GET /api/workbench/projects/<id>/pull-requests`
 * merged them across machines, and the words for where each one stands. The PR
 * tab lists them; Work Items shows those of an item's sessions.
 */

export type PrReviewRequest = {
  state: string;
  at?: string;
  chatTopic?: string;
  messageUrl?: string;
  again?: boolean;
};

export type PrDeployStage = {
  name: string;
  state: string;
  e2e?: string;
  detail?: string;
  url?: string;
};

export type PrDeployProgress = {
  status: string;
  summary?: string;
  stages?: PrDeployStage[];
  nextCheckAt?: string;
  endsAt?: string;
  /** Set when the user ended the rollout; it is then never called verified. */
  markedDoneAt?: string;
};

export type PrDrive = {
  nodeId: string;
  sessionId: string;
  status: string;
  workerSessionId?: string | null;
  progress?: {
    wakeups?: number;
    maxWakeups?: number;
    detail?: string;
    failed?: boolean;
    reviewRequest?: PrReviewRequest | null;
    deploy?: PrDeployProgress | null;
  } | null;
};

export type PrSession = { nodeId: string; sessionId: string; role: string };

export type ProjectPullRequest = {
  url: string;
  platform?: string;
  number?: number | string;
  title?: string;
  repository?: string;
  isDraft?: boolean;
  createdAt?: string;
  source?: string;
  status?: {
    state?: string;
    isDraft?: boolean;
    hasConflicts?: boolean;
    ciFailed?: number;
    checkedAt?: string;
  } | null;
  sessions?: PrSession[] | null;
  drives?: PrDrive[] | null;
  autoDrive?: { state?: string; detail?: string } | null;
};

export type PrNodeReport = {
  nodeId: string;
  ok: boolean;
  error?: string;
  truncated?: boolean;
  pending?: number;
};

export type ProjectPullRequestList = {
  pullRequests: ProjectPullRequest[];
  nodes: PrNodeReport[];
  generatedAt: string;
};

export type PrFilter = {
  range: '7d' | '30d' | '90d' | 'all' | 'custom';
  from: string;
  to: string;
  status: 'all' | 'open' | 'draft' | 'merged' | 'closed';
  repository: string;
};

export const DEFAULT_PR_FILTER: PrFilter = Object.freeze({ range: '7d', from: '', to: '', status: 'all', repository: '' });

const DAY_MS = 86_400_000;
/** The Portal walks every machine within 55 s; the page waits a little longer. */
const TIMEOUT_MS = 90_000;
/** Opening the tab again reads again once the Portal's own cache (a minute) has expired. */
const STALE_MS = 60_000;
const RANGE_DAYS: Readonly<Record<string, number>> = Object.freeze({ '7d': 7, '30d': 30, '90d': 90 });

const STATE_LABELS: Readonly<Record<string, Readonly<Record<string, string>>>> = Object.freeze({
  github: { open: '开放中', merged: '已合并', closed: '已关闭' },
  ado: { open: '进行中', merged: '已完成', closed: '已废弃' },
});

/** The same words as the session's 全面贯彻. */
export const DRIVE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  watching: '有序推进',
  driving: '攻坚克难中…',
  waiting_approval: '待批复',
  merged: '顺利收官',
  closed: '已关闭',
  stopped: '已停止',
  error: '请示汇报',
});

const DEPLOY_LABELS: Readonly<Record<string, string>> = Object.freeze({
  tracking: '深化落实中',
  succeeded: '落实到位',
  failed: '落实受阻',
  needs_human: '请示汇报',
  stopped: '已停止',
  error: '需要关注',
});

const ACTIVE_DRIVES = new Set(['watching', 'driving', 'waiting_approval']);
const DONE_STAGES = new Set(['deployed', 'succeeded', 'skipped']);

export type PrTone = 'open' | 'done' | 'draft' | 'active' | 'waiting' | 'failed' | 'idle';

export const PR_TONE_CLASSES: Readonly<Record<PrTone, string>> = Object.freeze({
  open: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
  done: 'border-violet-500/30 bg-violet-500/10 text-violet-700 dark:text-violet-300',
  draft: 'border-border bg-muted/60 text-muted-foreground',
  active: 'border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300',
  waiting: 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300',
  failed: 'border-destructive/40 bg-destructive/10 text-destructive',
  idle: 'border-border bg-muted/60 text-muted-foreground',
});

export type PrBadge = { label: string; tone: PrTone; title?: string };

const ADO_DEV_PR_RE =
  /^(https?):\/\/dev\.azure\.com\/([^/\s?#]+)(?:\/([^/\s?#]+))?\/_git\/([^/\s?#]+)\/pullrequest\/([1-9]\d*)(?:[/?#].*)?$/i;
const ADO_VSTS_PR_RE =
  /^(https?):\/\/([a-z0-9-]+)\.visualstudio\.com(?:\/DefaultCollection)?(?:\/([^/\s?#]+))?\/_git\/([^/\s?#]+)\/pullrequest\/([1-9]\d*)(?:[/?#].*)?$/i;

function decodeSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** One key per PR however its URL is written; both hosts of Azure DevOps name the same PR. */
export function pullRequestKey(url: unknown): string {
  const trimmed = String(url ?? '').trim();
  const ado = ADO_DEV_PR_RE.exec(trimmed) ?? ADO_VSTS_PR_RE.exec(trimmed);
  if (ado) {
    const [, protocol, rawOrg, rawProject, rawRepo, number] = ado;
    const repo = decodeSegment(rawRepo);
    const project = rawProject ? decodeSegment(rawProject) : repo;
    const parts = [decodeSegment(rawOrg), project, '_git', repo].map(encodeURIComponent).join('/');
    return `${protocol}://dev.azure.com/${parts}/pullrequest/${number}`.toLowerCase();
  }
  return trimmed.toLowerCase().replace(/\/+$/, '');
}

/** `YYYY-MM-DD` for a time, in the browser's own time zone (what a date field shows). */
export function localDate(time: number): string {
  const date = new Date(time);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** A filter with one control changed. A custom window starts a week back, so it reads something at once. */
export function changePrFilter(filter: PrFilter, change: Partial<PrFilter>, now = Date.now()): PrFilter {
  const next = { ...filter, ...change };
  if (change.range === 'custom' && !next.from && !next.to) next.from = localDate(now - 7 * DAY_MS);
  return next;
}

/** The query naming a filter's time window: a preset as days back, a custom one from the start of its first day to the end of its last. */
export function rangeQuery(filter: PrFilter = DEFAULT_PR_FILTER): string {
  const days = RANGE_DAYS[filter.range];
  if (days) return `days=${days}`;
  if (filter.range !== 'custom') return '';
  const midnight = (value: string, nextDay: boolean): string => {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    if (!match) return '';
    const time = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + (nextDay ? 1 : 0)).getTime();
    return Number.isFinite(time) ? new Date(time).toISOString() : '';
  };
  const after = midnight(filter.from, false);
  const before = midnight(filter.to, true);
  return [after && `after=${encodeURIComponent(after)}`, before && `before=${encodeURIComponent(before)}`]
    .filter(Boolean)
    .join('&');
}

export function isDraftPr(pr: ProjectPullRequest): boolean {
  return (pr.status?.state ?? 'open') === 'open' && Boolean(pr.status?.isDraft || pr.isDraft === true);
}

/** Whether a PR passes the status and repository filters; one without a known status only shows under every status. */
export function matchesPrFilter(pr: ProjectPullRequest, filter: PrFilter): boolean {
  if (filter.repository && pr.repository !== filter.repository) return false;
  if (filter.status === 'all') return true;
  if (filter.status === 'draft') return isDraftPr(pr);
  if (filter.status === 'open') return pr.status?.state === 'open' && !isDraftPr(pr);
  return pr.status?.state === filter.status;
}

export function pullRequestTitle(pr: ProjectPullRequest): string {
  return pr.title || (pr.number ? `Pull Request #${pr.number}` : 'Pull Request');
}

/** Where a PR stands, in its platform's words (GitHub open/merged/closed, ADO active/completed/abandoned); null when unknown. */
export function pullRequestState(pr: ProjectPullRequest): PrBadge | null {
  const state = pr.status?.state ?? '';
  if ((state === 'open' || !state) && isDraftPr(pr)) return { tone: 'draft', label: '草稿' };
  const label = STATE_LABELS[pr.platform === 'ado' ? 'ado' : 'github'][state];
  if (label) return { tone: state === 'open' ? 'open' : state === 'merged' ? 'done' : 'idle', label };
  return state === 'unknown' ? { tone: 'waiting', label: '状态未知' } : null;
}

export function driveTone(status: string): PrTone {
  if (status === 'error') return 'failed';
  if (status === 'waiting_approval') return 'waiting';
  return ACTIVE_DRIVES.has(status) ? 'active' : 'idle';
}

export function deployTone(status: string): PrTone {
  if (['failed', 'needs_human', 'error'].includes(status)) return 'failed';
  if (status === 'succeeded') return 'open';
  return status === 'tracking' ? 'active' : 'idle';
}

/** What a rollout is at, with how many of its rings are done. */
export function deployLabel(deploy: PrDeployProgress): string {
  const stages = deploy.stages ?? [];
  const done = stages.length ? ` ${stages.filter((stage) => DONE_STAGES.has(stage.state)).length}/${stages.length}` : '';
  return `${deploy.markedDoneAt ? '已标记完成' : (DEPLOY_LABELS[deploy.status] ?? deploy.status)}${done}`;
}

/** Where 自动推进 stands with a PR it has not started a drive for: waiting for its session, or could not; null otherwise. */
export function autoDriveNote(pr: ProjectPullRequest): (PrBadge & { title: string }) | null {
  const { state, detail } = pr.autoDrive ?? {};
  if (state === 'pending') {
    return {
      tone: 'waiting',
      label: '等待自动推进',
      title: detail ? `自动推进上次没开始（${detail}），稍后再试` : '自动推进：等创建它的会话停下后开始统筹推进',
    };
  }
  if (state === 'failed') {
    return { tone: 'failed', label: '自动推进失败', title: `自动推进没有开始${detail ? `：${detail}` : ''}` };
  }
  return null;
}

/** A PR's badges: where it stands, what blocks it, and its most relevant drive and rollout. */
export function pullRequestBadges(pr: ProjectPullRequest): PrBadge[] {
  const badges: PrBadge[] = [];
  const state = pullRequestState(pr);
  if (state) badges.push(state);
  if (pr.status?.state === 'open') {
    if (pr.status.hasConflicts) badges.push({ tone: 'failed', label: '有冲突' });
    if (pr.status.ciFailed) badges.push({ tone: 'failed', label: `CI 失败 ${pr.status.ciFailed}` });
  }
  const drives = pr.drives ?? [];
  const drive = drives.find((entry) => ACTIVE_DRIVES.has(entry.status) || entry.status === 'error' || entry.status === 'stopped');
  if (drive) badges.push({ tone: driveTone(drive.status), label: `统筹推进 · ${DRIVE_LABELS[drive.status] ?? drive.status}` });
  const deploy = drives.map((entry) => entry.progress?.deploy).find(Boolean);
  if (deploy) badges.push({ tone: deployTone(deploy.status), label: `深化落实 · ${deployLabel(deploy)}` });
  const note = drives.length ? null : autoDriveNote(pr);
  if (note) badges.push(note);
  return badges;
}

const answers = new Map<string, { at: number; list: ProjectPullRequestList }>();

/** A project's PRs of a time window (`rangeQuery`), from memory when read less than a minute ago. `refresh` asks the machines again. */
export async function readProjectPullRequests(
  portalApi: PortalApiClient,
  projectId: string,
  range: string,
  { refresh = false, signal }: { refresh?: boolean; signal?: AbortSignal } = {},
): Promise<ProjectPullRequestList> {
  const key = `${projectId}?${range}`;
  const known = answers.get(key);
  if (!refresh && known && Date.now() - known.at < STALE_MS) return known.list;
  const query = [refresh ? 'refresh=1' : '', range].filter(Boolean).join('&');
  const data = await portalApi.request<Partial<ProjectPullRequestList> | null>(
    `/api/workbench/projects/${encodeURIComponent(projectId)}/pull-requests${query ? `?${query}` : ''}`,
    { signal, timeoutMs: TIMEOUT_MS },
  );
  const list: ProjectPullRequestList = {
    pullRequests: Array.isArray(data?.pullRequests) ? data.pullRequests : [],
    nodes: Array.isArray(data?.nodes) ? data.nodes : [],
    generatedAt: typeof data?.generatedAt === 'string' ? data.generatedAt : '',
  };
  answers.set(key, { at: Date.now(), list });
  return list;
}

/** The PRs last read for a project, however long ago; none when its PR tab was not opened yet. */
export function knownPullRequests(projectId: string): ProjectPullRequest[] {
  const known = [...answers].filter(([key]) => key.startsWith(`${projectId}?`)).map(([, answer]) => answer);
  return known.sort((a, b) => b.at - a.at)[0]?.list.pullRequests ?? [];
}

/** For tests: forgets what was read. */
export function forgetPullRequests(): void {
  answers.clear();
}

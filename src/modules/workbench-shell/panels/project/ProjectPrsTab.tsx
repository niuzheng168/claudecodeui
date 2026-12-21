import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  GitPullRequest,
  Loader2,
  RefreshCw,
} from 'lucide-react';

import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import { sessionKey } from '@/modules/workbench-shell/model';
import {
  errorMessage,
  formatClockTime,
  machineNameOf,
} from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import type { NotifyFn } from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import type {
  WorkbenchMachineSummary,
  WorkbenchProject,
  WorkbenchSessionSummary,
} from '@/modules/workbench-shell/store';
import { Badge, Button, Input } from '@/shared/ui';
import { cn } from '@/shared/utils';

type PrRangeKey = '7d' | '30d' | '90d' | 'all' | 'custom';
type PrStatusFilter = 'all' | 'open' | 'draft' | 'merged' | 'closed';

type PrReviewRequest = {
  state?: string;
  chatTopic?: string;
  at?: string;
  again?: boolean;
  messageUrl?: string;
};

type PrDeployStage = {
  name: string;
  state: string;
  e2e?: { state?: string; summary?: string } | null;
};

type PrDeployProgress = {
  status: string;
  summary?: string;
  stages?: PrDeployStage[];
};

type PrDriveRecord = {
  id?: string;
  status: string;
  nodeId?: string;
  workerSessionId?: string;
  summary?: string;
  error?: string;
  progress?: {
    summary?: string;
    reviewRequest?: PrReviewRequest | null;
    deploy?: PrDeployProgress | null;
  } | null;
};

type PrSessionLink = {
  nodeId: string;
  sessionId: string;
  role: string;
  title?: string;
};

type PullRequestEntry = {
  url: string;
  title?: string;
  number?: number | string;
  platform?: string;
  repository?: string;
  isDraft?: boolean;
  status?: { state?: string; isDraft?: boolean } | null;
  drives?: PrDriveRecord[];
  autoDrive?: { state?: string; detail?: string } | null;
  sessions?: PrSessionLink[];
  createdAt?: string;
  updatedAt?: string;
  firstSeenAt?: string;
};

type PrNodeReport = {
  nodeId: string;
  name?: string;
  status?: string;
  error?: string;
};

export type ProjectPrsTabProps = {
  project: WorkbenchProject;
  machines: readonly WorkbenchMachineSummary[];
  sessions: readonly WorkbenchSessionSummary[];
  portalApi: PortalApiClient;
  onOpenSession: (nodeId: string, sessionId: string) => void;
  onNotify?: NotifyFn;
  onCountChange?: (count: number) => void;
};

const RANGE_OPTIONS: ReadonlyArray<{ id: PrRangeKey; label: string; days?: number }> = [
  { id: '7d', label: '最近 7 天', days: 7 },
  { id: '30d', label: '最近 30 天', days: 30 },
  { id: '90d', label: '最近 90 天', days: 90 },
  { id: 'all', label: '全部时间' },
  { id: 'custom', label: '自定义…' },
];

const STATUS_OPTIONS: ReadonlyArray<{ id: PrStatusFilter; label: string }> = [
  { id: 'all', label: '全部状态' },
  { id: 'open', label: '打开' },
  { id: 'draft', label: '草稿' },
  { id: 'merged', label: '已合并' },
  { id: 'closed', label: '已关闭' },
];

const ROLE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  created: '创建',
  linked: '手动关联',
  worker: '后台推进',
});

const DRIVE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  watching: '有序推进',
  driving: '攻坚克难中…',
  waiting_approval: '待批复',
  merged: '顺利收官',
  closed: '已关闭',
  stopped: '已暂缓',
  error: '请示汇报',
});

const DEPLOY_LABELS: Readonly<Record<string, string>> = Object.freeze({
  tracking: '深化落实中',
  succeeded: '落实到位',
  failed: '落实受阻',
  needs_human: '请示汇报',
  stopped: '已暂缓',
  error: '需要关注',
});

const STAGE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  pending: '待部署',
  in_progress: '部署中',
  blocked: '待审批',
  deployed: '已部署',
  succeeded: '已验证',
  failed: '失败',
  skipped: '跳过',
});

const E2E_LABELS: Readonly<Record<string, string>> = Object.freeze({
  pending: 'E2E 待运行',
  running: 'E2E 运行中',
  passed: 'E2E 通过',
  failed: 'E2E 失败',
  skipped: 'E2E 跳过',
});

const ACTIVE_DRIVES = new Set(['watching', 'driving', 'waiting_approval']);
const DONE_STAGES = new Set(['deployed', 'succeeded', 'skipped']);

function prKey(url: string): string {
  return String(url || '').trim().toLowerCase().replace(/\/+$/, '');
}

function isDraftPr(pr: PullRequestEntry): boolean {
  return (pr.status?.state ?? 'open') === 'open' && Boolean(pr.status?.isDraft || pr.isDraft === true);
}

function prStateBadge(pr: PullRequestEntry): { label: string; className: string } | null {
  const state = pr.status?.state ?? null;
  if ((state === 'open' || state === null) && isDraftPr(pr)) {
    return {
      label: '草稿',
      className: 'border-border bg-muted/60 text-muted-foreground',
    };
  }
  const isAdo = pr.platform === 'ado';
  if (state === 'open') {
    return {
      label: isAdo ? '进行中' : '开放中',
      className: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
    };
  }
  if (state === 'merged') {
    return {
      label: isAdo ? '已完成' : '已合并',
      className: 'border-violet-500/30 bg-violet-500/10 text-violet-700 dark:text-violet-300',
    };
  }
  if (state === 'closed') {
    return {
      label: isAdo ? '已废弃' : '已关闭',
      className: 'border-border bg-muted text-muted-foreground',
    };
  }
  if (state === 'unknown') {
    return {
      label: '状态未知',
      className: 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300',
    };
  }
  return null;
}

function buildRangeQuery(range: PrRangeKey, from: string, to: string): string {
  const preset = RANGE_OPTIONS.find((item) => item.id === range);
  if (preset?.days) return `days=${preset.days}`;
  if (range !== 'custom') return '';
  const parseBoundary = (value: string, nextDay: boolean): string => {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    if (!match) return '';
    const ms = new Date(
      Number(match[1]),
      Number(match[2]) - 1,
      Number(match[3]) + (nextDay ? 1 : 0),
    ).getTime();
    return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
  };
  const after = parseBoundary(from, false);
  const before = parseBoundary(to, true);
  return [
    after ? `after=${encodeURIComponent(after)}` : '',
    before ? `before=${encodeURIComponent(before)}` : '',
  ]
    .filter(Boolean)
    .join('&');
}

function drivePillClass(status: string): string {
  if (status === 'error') return 'border-destructive/40 bg-destructive/10 text-destructive';
  if (status === 'waiting_approval') {
    return 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300';
  }
  if (ACTIVE_DRIVES.has(status)) {
    return 'border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300';
  }
  if (status === 'merged') {
    return 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300';
  }
  return 'border-border bg-muted/60 text-muted-foreground';
}

function deployPillClass(status: string): string {
  if (status === 'failed' || status === 'needs_human' || status === 'error') {
    return 'border-destructive/40 bg-destructive/10 text-destructive';
  }
  if (status === 'succeeded') {
    return 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300';
  }
  if (status === 'tracking') {
    return 'border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300';
  }
  return 'border-border bg-muted/60 text-muted-foreground';
}

export function ProjectPrsTab({
  project,
  machines,
  sessions,
  portalApi,
  onOpenSession,
  onNotify,
  onCountChange,
}: ProjectPrsTabProps) {
  const [range, setRange] = useState<PrRangeKey>('7d');
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [statusFilter, setStatusFilter] = useState<PrStatusFilter>('all');
  const [repoFilter, setRepoFilter] = useState('');
  const [searchText, setSearchText] = useState('');
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set());
  const [refreshNonce, setRefreshNonce] = useState(0);

  const [state, setState] = useState<{
    loadedKey: string;
    pullRequests: PullRequestEntry[];
    nodes: PrNodeReport[];
    generatedAt: string | null;
    error: string;
  }>({
    loadedKey: '',
    pullRequests: [],
    nodes: [],
    generatedAt: null,
    error: '',
  });

  const rangeQuery = useMemo(
    () => buildRangeQuery(range, customFrom, customTo),
    [customFrom, customTo, range],
  );
  const requestKey = `${project.id}|${rangeQuery}|${refreshNonce}`;
  const loading = state.loadedKey !== requestKey;

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    const isRefresh = refreshNonce > 0;

    async function fetchPullRequests() {
      try {
        let data: Record<string, unknown>;
        if (typeof portalApi.request === 'function') {
          const queryParts = [isRefresh ? 'refresh=1' : '', rangeQuery].filter(Boolean);
          const suffix = queryParts.length ? `?${queryParts.join('&')}` : '';
          data = await portalApi.request<Record<string, unknown>>(
            `/api/workbench/projects/${encodeURIComponent(project.id)}/pull-requests${suffix}`,
            { method: 'GET', signal: controller.signal },
          );
        } else {
          data = await portalApi.projects.pullRequests(
            project.id,
            { refresh: isRefresh },
            controller.signal,
          );
        }
        if (cancelled) return;
        const list = Array.isArray(data.pullRequests)
          ? (data.pullRequests as PullRequestEntry[])
          : [];
        const nodes = Array.isArray(data.nodes) ? (data.nodes as PrNodeReport[]) : [];
        const generatedAt = typeof data.generatedAt === 'string' ? data.generatedAt : null;
        setState({
          loadedKey: requestKey,
          pullRequests: list,
          nodes,
          generatedAt,
          error: '',
        });
        onCountChange?.(list.filter((pr) => (pr.status?.state ?? 'open') === 'open').length);
      } catch (error) {
        if (cancelled || controller.signal.aborted) return;
        const message = errorMessage(error, '加载 PR 列表失败');
        setState((prev) => ({
          ...prev,
          loadedKey: requestKey,
          error: message,
        }));
        onNotify?.(message, 'error');
      }
    }

    void fetchPullRequests();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [onCountChange, onNotify, portalApi, project.id, rangeQuery, refreshNonce, requestKey]);

  const sessionTitlesByKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const session of sessions) {
      map.set(
        sessionKey(session.nodeId, session.sessionId),
        session.title || session.summary || session.sessionId.slice(0, 12),
      );
    }
    return map;
  }, [sessions]);

  const repositories = useMemo(() => {
    const set = new Set<string>();
    for (const pr of state.pullRequests) {
      if (pr.repository) set.add(pr.repository);
    }
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [state.pullRequests]);

  const filteredPullRequests = useMemo(() => {
    const needle = searchText.trim().toLowerCase();
    return state.pullRequests.filter((pr) => {
      if (repoFilter && pr.repository !== repoFilter) return false;
      if (statusFilter === 'draft' && !isDraftPr(pr)) return false;
      if (statusFilter === 'open' && (pr.status?.state !== 'open' || isDraftPr(pr))) return false;
      if (
        (statusFilter === 'merged' || statusFilter === 'closed') &&
        pr.status?.state !== statusFilter
      ) {
        return false;
      }
      if (!needle) return true;
      const haystack = `${pr.title ?? ''} ${pr.number ?? ''} ${pr.repository ?? ''} ${pr.url}`.toLowerCase();
      return haystack.includes(needle);
    });
  }, [repoFilter, searchText, state.pullRequests, statusFilter]);

  const nodeWarnings = useMemo(
    () => state.nodes.filter((node) => Boolean(node.error) || (node.status && node.status !== 'ok')),
    [state.nodes],
  );

  const toggleExpand = useCallback((key: string) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  return (
    <div className="space-y-4">
      {/* Toolbar & Filters */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-border bg-card p-3">
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="PR 时间范围"
            value={range}
            onChange={(event) => setRange(event.target.value as PrRangeKey)}
            className="h-8 rounded-md border border-input bg-background px-2.5 text-xs text-foreground"
          >
            {RANGE_OPTIONS.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </select>

          {range === 'custom' && (
            <div className="flex items-center gap-1.5">
              <Input
                type="date"
                aria-label="开始日期"
                value={customFrom}
                onChange={(event) => setCustomFrom(event.target.value)}
                className="h-8 w-36 text-xs"
              />
              <span className="text-xs text-muted-foreground">至</span>
              <Input
                type="date"
                aria-label="结束日期"
                value={customTo}
                onChange={(event) => setCustomTo(event.target.value)}
                className="h-8 w-36 text-xs"
              />
            </div>
          )}

          <select
            aria-label="PR 状态筛选"
            value={statusFilter}
            onChange={(event) => setStatusFilter(event.target.value as PrStatusFilter)}
            className="h-8 rounded-md border border-input bg-background px-2.5 text-xs text-foreground"
          >
            {STATUS_OPTIONS.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </select>

          {repositories.length > 0 && (
            <select
              aria-label="PR 仓库筛选"
              value={repoFilter}
              onChange={(event) => setRepoFilter(event.target.value)}
              className="h-8 rounded-md border border-input bg-background px-2.5 text-xs text-foreground"
            >
              <option value="">全部仓库 ({repositories.length})</option>
              {repositories.map((repo) => (
                <option key={repo} value={repo}>
                  {repo}
                </option>
              ))}
            </select>
          )}

          <Input
            type="search"
            value={searchText}
            onChange={(event) => setSearchText(event.target.value)}
            placeholder="搜索标题、编号或仓库…"
            className="h-8 w-44 text-xs"
          />
        </div>

        <div className="flex items-center gap-2">
          {state.generatedAt && (
            <span className="text-[11px] text-muted-foreground">
              更新于 {formatClockTime(state.generatedAt)}
            </span>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8 gap-1.5 text-xs"
            disabled={loading}
            onClick={() => setRefreshNonce((value) => value + 1)}
          >
            {loading ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
            刷新 PR
          </Button>
        </div>
      </div>

      {/* Node partial warnings */}
      {nodeWarnings.length > 0 && (
        <div className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" />
          <div className="space-y-0.5">
            <div className="font-medium">部分机器未能返回完整 PR 数据</div>
            <div className="text-[11px] opacity-90">
              {nodeWarnings
                .map(
                  (node) =>
                    `${node.name || machineNameOf(machines, node.nodeId)}：${node.error || node.status || '不可达'}`,
                )
                .join('；')}
            </div>
          </div>
        </div>
      )}

      {/* Error banner */}
      {state.error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {state.error}
        </div>
      )}

      {/* Loading / Empty / List */}
      {loading && state.pullRequests.length === 0 ? (
        <div className="flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          正在汇总各机器上的 Pull Request…
        </div>
      ) : filteredPullRequests.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border bg-muted/20 px-6 py-10 text-center">
          <GitPullRequest className="mx-auto size-7 text-muted-foreground/60" />
          <p className="mt-2 text-sm font-medium text-foreground">
            {state.pullRequests.length === 0 ? '该时间范围内没有关联的 PR' : '当前筛选下没有匹配的 PR'}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            可尝试扩大时间范围，或在会话中创建 / 关联 PR 后刷新查看。
          </p>
        </div>
      ) : (
        <div className="space-y-2.5">
          {filteredPullRequests.map((pr) => {
            const key = prKey(pr.url);
            const expanded = expandedKeys.has(key);
            const statusBadge = prStateBadge(pr);
            const drives = Array.isArray(pr.drives) ? pr.drives : [];
            const activeDrive = drives.find(
              (entry) => ACTIVE_DRIVES.has(entry.status) || entry.status === 'error' || entry.status === 'stopped',
            );
            const deploy = drives.map((entry) => entry.progress?.deploy).find(Boolean) ?? null;
            const stages = deploy?.stages ?? [];
            const doneStagesCount = stages.filter((stage) => DONE_STAGES.has(stage.state)).length;
            const linkedSessions = Array.isArray(pr.sessions) ? pr.sessions : [];
            const title = pr.title || (pr.number ? `Pull Request #${pr.number}` : 'Pull Request');

            return (
              <div
                key={key}
                className="overflow-hidden rounded-lg border border-border bg-card transition-colors"
              >
                <div className="flex items-start justify-between gap-3 px-4 py-3">
                  <button
                    type="button"
                    aria-expanded={expanded}
                    onClick={() => toggleExpand(key)}
                    className="flex min-w-0 flex-1 items-start gap-2.5 text-left"
                  >
                    {expanded ? (
                      <ChevronDown className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                    ) : (
                      <ChevronRight className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                    )}
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-medium text-foreground">{title}</span>
                        {pr.number !== undefined && (
                          <span className="font-mono text-xs text-muted-foreground">#{pr.number}</span>
                        )}
                        {statusBadge && (
                          <Badge variant="outline" className={cn('px-1.5 py-0 text-[11px]', statusBadge.className)}>
                            {statusBadge.label}
                          </Badge>
                        )}
                        {activeDrive && (
                          <Badge
                            variant="outline"
                            className={cn('px-1.5 py-0 text-[11px]', drivePillClass(activeDrive.status))}
                          >
                            统筹推进 · {DRIVE_LABELS[activeDrive.status] ?? activeDrive.status}
                          </Badge>
                        )}
                        {deploy && (
                          <Badge
                            variant="outline"
                            className={cn('px-1.5 py-0 text-[11px]', deployPillClass(deploy.status))}
                          >
                            深化落实 · {DEPLOY_LABELS[deploy.status] ?? deploy.status}
                            {stages.length > 0 ? ` ${doneStagesCount}/${stages.length}` : ''}
                          </Badge>
                        )}
                        {!activeDrive && pr.autoDrive?.state === 'pending' && (
                          <Badge
                            variant="outline"
                            className="border-amber-500/30 bg-amber-500/10 px-1.5 py-0 text-[11px] text-amber-700 dark:text-amber-300"
                          >
                            等待自动推进
                          </Badge>
                        )}
                        {!activeDrive && pr.autoDrive?.state === 'failed' && (
                          <Badge
                            variant="outline"
                            className="border-destructive/40 bg-destructive/10 px-1.5 py-0 text-[11px] text-destructive"
                          >
                            自动推进失败
                          </Badge>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                        <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">
                          {pr.platform === 'ado' ? 'ADO' : 'GitHub'}
                        </Badge>
                        {pr.repository && <span className="font-mono">{pr.repository}</span>}
                        <span>{linkedSessions.length} 个关联会话</span>
                        {(pr.updatedAt || pr.createdAt || pr.firstSeenAt) && (
                          <span>{formatClockTime(pr.updatedAt ?? pr.createdAt ?? pr.firstSeenAt)}</span>
                        )}
                      </div>
                    </div>
                  </button>

                  <a
                    href={pr.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
                  >
                    打开 PR
                    <ExternalLink className="size-3" />
                  </a>
                </div>

                {expanded && (
                  <div className="space-y-3 border-t border-border bg-muted/20 px-4 py-3 text-xs">
                    {/* Auto-drive pre-start note */}
                    {pr.autoDrive?.state && (
                      <div className="rounded-md border border-border bg-background px-3 py-2 text-muted-foreground">
                        {pr.autoDrive.state === 'pending'
                          ? pr.autoDrive.detail
                            ? `自动推进上次没开始（${pr.autoDrive.detail}），稍后再试`
                            : '自动推进：等创建它的会话停下后开始统筹推进'
                          : `自动推进没有开始${pr.autoDrive.detail ? `：${pr.autoDrive.detail}` : ''}`}
                      </div>
                    )}

                    {/* Auto-Land (统筹推进) & Deploy Verify (深化落实) details */}
                    {drives.length > 0 && (
                      <div className="space-y-2">
                        <div className="font-medium text-foreground">统筹推进 & 深化落实</div>
                        {drives.map((drive, index) => {
                          const review = drive.progress?.reviewRequest;
                          const deployInfo = drive.progress?.deploy;
                          return (
                            <div
                              key={drive.id || `${key}-drive-${index}`}
                              className="space-y-2 rounded-md border border-border bg-background p-3"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="flex flex-wrap items-center gap-2">
                                  <Badge
                                    variant="outline"
                                    className={cn('px-1.5 py-0 text-[11px]', drivePillClass(drive.status))}
                                  >
                                    {DRIVE_LABELS[drive.status] ?? drive.status}
                                  </Badge>
                                  {drive.nodeId && (
                                    <span className="text-muted-foreground">
                                      机器：{machineNameOf(machines, drive.nodeId)}
                                    </span>
                                  )}
                                </div>
                                {drive.nodeId && drive.workerSessionId && (
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    className="h-6 px-2 text-xs"
                                    onClick={() => onOpenSession(drive.nodeId!, drive.workerSessionId!)}
                                  >
                                    打开推进会话
                                  </Button>
                                )}
                              </div>

                              {(drive.progress?.summary || drive.summary || drive.error) && (
                                <p className={cn(drive.error ? 'text-destructive' : 'text-muted-foreground')}>
                                  {drive.error || drive.progress?.summary || drive.summary}
                                </p>
                              )}

                              {review && (
                                <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
                                  <span>
                                    {review.state === 'failed'
                                      ? `Teams 评审请求发送失败${review.chatTopic ? `（「${review.chatTopic}」）` : ''}`
                                      : review.state === 'already_posted'
                                        ? `Teams ${review.chatTopic ? `「${review.chatTopic}」` : ''}里已有这个 PR，未重复发送`
                                        : review.again
                                          ? `有新提交，已在 Teams ${review.chatTopic ? `「${review.chatTopic}」` : ''}再次请求评审`
                                          : `已在 Teams ${review.chatTopic ? `「${review.chatTopic}」` : ''}请求评审`}
                                  </span>
                                  {review.messageUrl && (
                                    <a
                                      href={review.messageUrl}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="text-primary underline-offset-2 hover:underline"
                                    >
                                      查看消息 ↗
                                    </a>
                                  )}
                                </div>
                              )}

                              {deployInfo && (
                                <div className="space-y-1.5 border-t border-border/60 pt-2">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <Badge
                                      variant="outline"
                                      className={cn(
                                        'px-1.5 py-0 text-[11px]',
                                        deployPillClass(deployInfo.status),
                                      )}
                                    >
                                      深化落实 · {DEPLOY_LABELS[deployInfo.status] ?? deployInfo.status}
                                    </Badge>
                                    {deployInfo.summary && (
                                      <span className="text-muted-foreground">{deployInfo.summary}</span>
                                    )}
                                  </div>
                                  {deployInfo.stages && deployInfo.stages.length > 0 && (
                                    <div className="flex flex-wrap gap-1.5">
                                      {deployInfo.stages.map((stage) => (
                                        <span
                                          key={stage.name}
                                          className="inline-flex items-center gap-1 rounded border border-border bg-muted/40 px-2 py-0.5 text-[11px]"
                                        >
                                          <span className="font-medium text-foreground">{stage.name}</span>
                                          <span className="text-muted-foreground">
                                            {STAGE_LABELS[stage.state] ?? stage.state}
                                          </span>
                                          {stage.e2e?.state && stage.e2e.state !== 'n/a' && (
                                            <span className="text-[10px] text-primary">
                                              · {E2E_LABELS[stage.e2e.state] ?? stage.e2e.state}
                                            </span>
                                          )}
                                        </span>
                                      ))}
                                    </div>
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {/* Linked sessions */}
                    <div className="space-y-1.5">
                      <div className="font-medium text-foreground">关联会话</div>
                      {linkedSessions.length === 0 ? (
                        <p className="text-muted-foreground">暂无关联会话。</p>
                      ) : (
                        <div className="flex flex-wrap gap-1.5">
                          {linkedSessions.map((session) => {
                            const keyId = sessionKey(session.nodeId, session.sessionId);
                            const label =
                              session.title ||
                              sessionTitlesByKey.get(keyId) ||
                              session.sessionId.slice(0, 12);
                            return (
                              <button
                                key={`${keyId}-${session.role}`}
                                type="button"
                                onClick={() => onOpenSession(session.nodeId, session.sessionId)}
                                className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 text-left transition-colors hover:border-primary/50 hover:bg-muted/50"
                              >
                                <span className="font-medium text-foreground">{label}</span>
                                <span className="text-[11px] text-muted-foreground">
                                  {machineNameOf(machines, session.nodeId)}
                                </span>
                                <Badge variant="outline" className="px-1 py-0 text-[10px]">
                                  {ROLE_LABELS[session.role] ?? session.role}
                                </Badge>
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

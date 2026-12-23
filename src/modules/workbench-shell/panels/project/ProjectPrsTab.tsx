import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, ChevronDown, ChevronRight, ExternalLink, GitPullRequest, Loader2, RefreshCw } from 'lucide-react';

import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import { sessionKey } from '@/modules/workbench-shell/model';
import {
  DEFAULT_PR_FILTER,
  DRIVE_LABELS,
  PR_TONE_CLASSES,
  autoDriveNote,
  changePrFilter,
  deployLabel,
  deployTone,
  driveTone,
  matchesPrFilter,
  pullRequestBadges,
  pullRequestKey,
  pullRequestTitle,
  rangeQuery,
  readProjectPullRequests,
} from '@/modules/workbench-shell/panels/project/projectPullRequests';
import type {
  PrBadge,
  PrDeployProgress,
  PrDrive,
  PrFilter,
  PrNodeReport,
  PrReviewRequest,
  ProjectPullRequest,
  ProjectPullRequestList,
} from '@/modules/workbench-shell/panels/project/projectPullRequests';
import {
  errorMessage,
  machineNameOf,
  toEpochMs,
  useNowMs,
} from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import type { NotifyFn } from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import {
  clockTime,
  laterTime,
  relativeTime,
  useKeptState,
} from '@/modules/workbench-shell/panels/project/projectTabHelpers';
import type {
  WorkbenchMachineSummary,
  WorkbenchProject,
  WorkbenchSessionSummary,
} from '@/modules/workbench-shell/store';
import { Badge, Button, Input } from '@/shared/ui';
import { cn } from '@/shared/utils';

export type ProjectPrsTabProps = {
  project: WorkbenchProject;
  machines: readonly WorkbenchMachineSummary[];
  sessions: readonly WorkbenchSessionSummary[];
  portalApi: PortalApiClient;
  onOpenSession: (nodeId: string, sessionId: string) => void;
  onNotify?: NotifyFn;
  onCountChange?: (count: number) => void;
};

const RANGE_OPTIONS: ReadonlyArray<readonly [PrFilter['range'], string]> = [
  ['7d', '最近 7 天'],
  ['30d', '最近 30 天'],
  ['90d', '最近 90 天'],
  ['all', '全部时间'],
  ['custom', '自定义…'],
];

const STATUS_OPTIONS: ReadonlyArray<readonly [PrFilter['status'], string]> = [
  ['all', '全部状态'],
  ['open', '打开'],
  ['draft', '草稿'],
  ['merged', '已合并'],
  ['closed', '已关闭'],
];

const ROLE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  created: '创建',
  linked: '手动关联',
  worker: '后台推进',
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

const controlClass = 'h-8 rounded-md border border-input bg-background px-2.5 text-xs text-foreground';
const linkClass = 'text-primary underline-offset-2 hover:underline';

function ToneBadge({ badge }: { badge: PrBadge }) {
  return (
    <Badge variant="outline" title={badge.title} className={cn('px-1.5 py-0 text-[11px]', PR_TONE_CLASSES[badge.tone])}>
      {badge.label}
    </Badge>
  );
}

/** Machines that did not answer, or answered only in part, by name. */
function NodeNotes({ nodes, machines }: { nodes: readonly PrNodeReport[]; machines: readonly WorkbenchMachineSummary[] }) {
  const failed = nodes.filter((node) => !node.ok);
  const partial = nodes.filter((node) => node.ok && (node.truncated || node.error || node.pending));
  if (!failed.length && !partial.length) return null;
  return (
    <div
      role="status"
      className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300"
    >
      <AlertTriangle className="mt-0.5 size-4 shrink-0" />
      <div className="space-y-0.5">
        {failed.length > 0 && (
          <p>
            这些机器上的 PR 没有读到：
            {failed.map((node) => `${machineNameOf(machines, node.nodeId)}（${node.error || '连不上'}）`).join('、')}
          </p>
        )}
        {partial.length > 0 && (
          <p>
            {partial
              .map((node) => {
                const notes = [
                  node.truncated ? '会话太多，只读了最近的一部分' : '',
                  node.pending ? `还有 ${node.pending} 个会话第一次读取没读完，稍后刷新` : '',
                  node.error,
                ];
                return `${machineNameOf(machines, node.nodeId)}：${notes.filter(Boolean).join('，')}`;
              })
              .join('；')}
          </p>
        )}
      </div>
    </div>
  );
}

function ReviewLine({ request, now }: { request: PrReviewRequest; now: number }) {
  const topic = request.chatTopic ? `「${request.chatTopic}」` : '';
  const text =
    request.state === 'failed'
      ? `Teams 评审请求发送失败${topic ? `（${topic}）` : ''}`
      : request.state === 'already_posted'
        ? `Teams ${topic}里已有这个 PR，未重复发送`
        : request.again
          ? `有新提交，已在 Teams ${topic}再次请求评审`
          : `已在 Teams ${topic}请求评审`;
  const at = relativeTime(request.at, now);
  return (
    <p className={request.state === 'failed' ? 'text-destructive' : 'text-muted-foreground'}>
      {text}
      {at && ` · ${at}`}{' '}
      {request.messageUrl && (
        <a href={request.messageUrl} target="_blank" rel="noopener noreferrer" className={linkClass}>
          查看消息 ↗
        </a>
      )}
    </p>
  );
}

function DeployProgress({ deploy, now }: { deploy: PrDeployProgress; now: number }) {
  const tracking = deploy.status === 'tracking';
  const next = toEpochMs(deploy.nextCheckAt);
  const ends = toEpochMs(deploy.endsAt);
  const marked = toEpochMs(deploy.markedDoneAt);
  const head = [
    `深化落实：${deployLabel(deploy)}`,
    tracking && next ? `${laterTime(next, now)}再核查` : '',
    tracking && ends ? `跟踪到 ${clockTime(ends)}` : '',
    marked ? `${clockTime(marked)} 由你标记` : '',
  ];
  return (
    <div className="space-y-1.5 border-t border-border/60 pt-2">
      <p className={cn('font-medium', deployTone(deploy.status) === 'failed' ? 'text-destructive' : 'text-foreground')}>
        {head.filter(Boolean).join(' · ')}
      </p>
      {deploy.summary && <p className="text-muted-foreground">{deploy.summary}</p>}
      {deploy.stages && deploy.stages.length > 0 && (
        <ol className="space-y-1">
          {deploy.stages.map((stage) => (
            <li key={stage.name} className="flex flex-wrap items-center gap-1.5">
              <span className="font-medium text-foreground">{stage.name}</span>
              <Badge
                variant="outline"
                className={cn('px-1.5 py-0 text-[10px]', stage.state === 'failed' && PR_TONE_CLASSES.failed)}
              >
                {STAGE_LABELS[stage.state] ?? stage.state}
              </Badge>
              {stage.e2e && E2E_LABELS[stage.e2e] && (
                <Badge
                  variant="outline"
                  className={cn('px-1.5 py-0 text-[10px]', stage.e2e === 'failed' && PR_TONE_CLASSES.failed)}
                >
                  {E2E_LABELS[stage.e2e]}
                </Badge>
              )}
              {stage.detail && <span className="text-muted-foreground">{stage.detail}</span>}
              {stage.url && (
                <a
                  href={stage.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={`打开 ${stage.name}`}
                  className={linkClass}
                >
                  ↗
                </a>
              )}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

/** One drive of the PR: its stage, rounds and latest word, the Teams review request, and the deployment it tracks. */
function DriveProgress({
  drive,
  machineName,
  now,
  onOpenSession,
}: {
  drive: PrDrive;
  machineName: string;
  now: number;
  onOpenSession: (nodeId: string, sessionId: string) => void;
}) {
  const progress = drive.progress;
  const workerSessionId = drive.workerSessionId;
  const head = [
    `持续攻坚：${DRIVE_LABELS[drive.status] ?? drive.status}`,
    progress?.maxWakeups ? `第 ${progress.wakeups ?? 0}/${progress.maxWakeups} 轮` : '',
    machineName,
  ];
  return (
    <div className="space-y-2 rounded-md border border-border bg-background p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className={cn('font-medium', driveTone(drive.status) === 'failed' ? 'text-destructive' : 'text-foreground')}>
          {head.filter(Boolean).join(' · ')}
        </p>
        {workerSessionId && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-xs"
            onClick={() => onOpenSession(drive.nodeId, workerSessionId)}
          >
            打开推进会话
          </Button>
        )}
      </div>
      {progress?.detail && (
        <p className={cn('whitespace-pre-wrap break-words', progress.failed ? 'text-destructive' : 'text-muted-foreground')}>
          {progress.detail}
        </p>
      )}
      {progress?.reviewRequest && <ReviewLine request={progress.reviewRequest} now={now} />}
      {progress?.deploy && <DeployProgress deploy={progress.deploy} now={now} />}
    </div>
  );
}

type PullRequestCardProps = {
  pr: ProjectPullRequest;
  expanded: boolean;
  machines: readonly WorkbenchMachineSummary[];
  sessionTitle: (nodeId: string, sessionId: string) => string;
  now: number;
  onToggle: () => void;
  onOpenSession: (nodeId: string, sessionId: string) => void;
};

function PullRequestCard({ pr, expanded, machines, sessionTitle, now, onToggle, onOpenSession }: PullRequestCardProps) {
  const title = pullRequestTitle(pr);
  const platform = pr.platform === 'ado' ? 'ADO' : 'GitHub';
  const created = relativeTime(pr.createdAt, now);
  const sessions = pr.sessions ?? [];
  const drives = pr.drives ?? [];
  const autoDrive = autoDriveNote(pr);
  return (
    <div className="overflow-hidden rounded-lg border border-border bg-card transition-colors">
      <div className="flex items-start justify-between gap-3 px-4 py-3">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={onToggle}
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
              {pullRequestBadges(pr).map((badge) => (
                <ToneBadge key={badge.label} badge={badge} />
              ))}
            </div>
            <p className="text-xs text-muted-foreground">
              {[
                platform,
                pr.repository,
                pr.number ? `#${pr.number}` : '',
                created ? `创建于 ${created}` : '',
                `${sessions.length} 个会话`,
              ]
                .filter(Boolean)
                .join(' · ')}
            </p>
          </div>
        </button>
        <a
          href={pr.url}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`在 ${platform} 打开 ${title}`}
          className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
        >
          打开
          <ExternalLink className="size-3" />
        </a>
      </div>

      {expanded && (
        <div className="space-y-3 border-t border-border bg-muted/20 px-4 py-3 text-xs">
          {drives.map((drive) => (
            <DriveProgress
              key={`${drive.nodeId}/${drive.sessionId}`}
              drive={drive}
              machineName={machineNameOf(machines, drive.nodeId)}
              now={now}
              onOpenSession={onOpenSession}
            />
          ))}
          {autoDrive && (
            <p className={autoDrive.tone === 'failed' ? 'text-destructive' : 'text-muted-foreground'}>{autoDrive.title}</p>
          )}
          <div className="space-y-1.5">
            <div className="font-medium text-foreground">会话</div>
            {sessions.length === 0 ? (
              <p className="text-muted-foreground">没有会话</p>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {sessions.map((session) => (
                  <button
                    key={`${sessionKey(session.nodeId, session.sessionId)}-${session.role}`}
                    type="button"
                    onClick={() => onOpenSession(session.nodeId, session.sessionId)}
                    className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 text-left transition-colors hover:border-primary/50 hover:bg-muted/50"
                  >
                    <span className="truncate font-medium text-foreground">
                      {sessionTitle(session.nodeId, session.sessionId)}
                    </span>
                    <span className="shrink-0 text-[11px] text-muted-foreground">
                      {machineNameOf(machines, session.nodeId)}
                    </span>
                    <Badge variant="outline" className="shrink-0 px-1 py-0 text-[10px]">
                      {ROLE_LABELS[session.role] ?? session.role}
                    </Badge>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * The project page's PR tab: every pull request the project's sessions created
 * or were linked to. Only the time window is read anew; status and repository
 * filter what was read. A PR unfolds into its 持续攻坚 and 深化落实 progress and
 * its sessions.
 */
export function ProjectPrsTab({
  project,
  machines,
  sessions,
  portalApi,
  onOpenSession,
  onNotify,
  onCountChange,
}: ProjectPrsTabProps) {
  const now = useNowMs(60_000);
  const [filter, setFilter] = useKeptState<PrFilter>(`prs-filter:${project.id}`, () => DEFAULT_PR_FILTER);
  const [searchText, setSearchText] = useKeptState(`prs-search:${project.id}`, () => '');
  const [expandedKeys, setExpandedKeys] = useKeptState<ReadonlySet<string>>(`prs-expanded:${project.id}`, () => new Set());
  // The window the last read was for, and whether that read asks the machines again.
  const [request, setRequest] = useState({ refresh: false, nonce: 0 });
  const [state, setState] = useState<{ key: string; range: string; list: ProjectPullRequestList | null; error: string }>({
    key: '',
    range: '',
    list: null,
    error: '',
  });

  const range = rangeQuery(filter);
  const requestKey = `${project.id}|${range}|${request.nonce}`;
  const loading = state.key !== requestKey;
  // What was read is for another window.
  const list = state.range === `${project.id}|${range}` ? state.list : null;

  useEffect(() => {
    const controller = new AbortController();
    readProjectPullRequests(portalApi, project.id, range, { refresh: request.refresh, signal: controller.signal }).then(
      (next) => {
        if (controller.signal.aborted) return;
        setState({ key: requestKey, range: `${project.id}|${range}`, list: next, error: '' });
        onCountChange?.(next.pullRequests.length);
      },
      (err: unknown) => {
        if (controller.signal.aborted) return;
        const message = errorMessage(err, '加载 PR 列表失败');
        setState((prev) => ({ ...prev, key: requestKey, error: message }));
        onNotify?.(message, 'error');
      },
    );
    return () => controller.abort();
  }, [onCountChange, onNotify, portalApi, project.id, range, request.refresh, requestKey]);

  const changeFilter = (change: Partial<PrFilter>) => {
    const next = changePrFilter(filter, change);
    setFilter(next);
    // Another window is read from the Portal's cache; only 刷新 asks the machines again.
    if (rangeQuery(next) !== range) setRequest((prev) => ({ ...prev, refresh: false }));
  };
  const refresh = () => setRequest((prev) => ({ refresh: true, nonce: prev.nonce + 1 }));

  const titles = useMemo(
    () => new Map(sessions.map((session) => [sessionKey(session.nodeId, session.sessionId), session.title || session.summary])),
    [sessions],
  );
  const sessionTitle = useCallback(
    (nodeId: string, sessionId: string) => titles.get(sessionKey(nodeId, sessionId)) || sessionId.slice(0, 12),
    [titles],
  );

  const repositories = useMemo(() => {
    const names = new Set((list?.pullRequests ?? []).map((pr) => pr.repository ?? '').filter(Boolean));
    // A chosen repository stays on offer when this window has no PR of it.
    if (filter.repository) names.add(filter.repository);
    return [...names].sort((a, b) => a.localeCompare(b));
  }, [filter.repository, list]);

  const shown = useMemo(() => {
    const needle = searchText.trim().toLowerCase();
    return (list?.pullRequests ?? []).filter(
      (pr) =>
        matchesPrFilter(pr, filter)
        && (!needle || `${pr.title ?? ''} ${pr.number ?? ''} ${pr.repository ?? ''} ${pr.url}`.toLowerCase().includes(needle)),
    );
  }, [filter, list, searchText]);

  const toggle = (key: string) =>
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });

  const total = list?.pullRequests.length ?? 0;
  const emptyText = total
    ? '没有符合筛选条件的 PR。'
    : list?.nodes.some((node) => !node.ok)
      ? '能读到的机器上没有 PR。'
      : range
        ? '这段时间里项目的会话没有创建或关联 PR。'
        : '项目的会话还没有创建或关联 PR。';

  return (
    <div className="space-y-4" data-testid="project-prs-tab">
      <p className="text-xs text-muted-foreground">
        项目会话创建或手动关联的 PR，以及在后台推进它们的会话。点 PR 展开它的推进进度和会话，点会话打开。
        {Boolean(project.autoDrive) && ' 自动推进已打开：项目会话新建的 PR 会自动持续攻坚（在设置里改）。'}
      </p>

      <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-border bg-card p-3">
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="PR 时间范围"
            value={filter.range}
            onChange={(event) => changeFilter({ range: event.target.value as PrFilter['range'] })}
            className={controlClass}
          >
            {RANGE_OPTIONS.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>

          {filter.range === 'custom' && (
            <div className="flex items-center gap-1.5">
              <Input
                type="date"
                aria-label="开始日期"
                value={filter.from}
                max={filter.to || undefined}
                onChange={(event) => changeFilter({ from: event.target.value })}
                className="h-8 w-36 text-xs"
              />
              <span className="text-xs text-muted-foreground">至</span>
              <Input
                type="date"
                aria-label="结束日期"
                value={filter.to}
                min={filter.from || undefined}
                onChange={(event) => changeFilter({ to: event.target.value })}
                className="h-8 w-36 text-xs"
              />
            </div>
          )}

          <select
            aria-label="PR 状态筛选"
            value={filter.status}
            onChange={(event) => changeFilter({ status: event.target.value as PrFilter['status'] })}
            className={controlClass}
          >
            {STATUS_OPTIONS.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>

          {repositories.length > 0 && (
            <select
              aria-label="PR 仓库筛选"
              value={filter.repository}
              onChange={(event) => changeFilter({ repository: event.target.value })}
              className={controlClass}
            >
              <option value="">全部仓库</option>
              {repositories.map((repository) => (
                <option key={repository} value={repository}>
                  {repository}
                </option>
              ))}
            </select>
          )}

          <Input
            type="search"
            aria-label="搜索 PR"
            value={searchText}
            onChange={(event) => setSearchText(event.target.value)}
            placeholder="搜索标题、编号或仓库…"
            className="h-8 w-44 text-xs"
          />
        </div>

        <div className="flex items-center gap-2">
          {list?.generatedAt && (
            <span className="text-[11px] text-muted-foreground">{relativeTime(list.generatedAt, now)}读取</span>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8 gap-1.5 text-xs"
            disabled={loading}
            onClick={refresh}
          >
            {loading ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
            {loading ? '读取中…' : '刷新'}
          </Button>
        </div>
      </div>

      {list && total > 0 && (
        <p className="text-xs text-muted-foreground">
          {shown.length === total ? `${total} 个 PR` : `显示 ${shown.length} / ${total} 个 PR`}
        </p>
      )}

      {state.error && !loading && (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          {list ? `刷新失败，以下是上次读取的结果：${state.error}` : `读取失败：${state.error}`}
          <Button type="button" variant="outline" size="sm" className="h-6 px-2 text-xs" onClick={refresh}>
            重试
          </Button>
        </div>
      )}

      {list && <NodeNotes nodes={list.nodes} machines={machines} />}

      {!list ? (
        loading && (
          <div className="flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            正在读取各台机器上的 PR…
          </div>
        )
      ) : shown.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border bg-muted/20 px-6 py-10 text-center">
          <GitPullRequest className="mx-auto size-7 text-muted-foreground/60" />
          <p className="mt-2 text-sm text-foreground">{emptyText}</p>
        </div>
      ) : (
        <div className="space-y-2.5">
          {shown.map((pr) => {
            const key = pullRequestKey(pr.url);
            return (
              <PullRequestCard
                key={key}
                pr={pr}
                expanded={expandedKeys.has(key)}
                machines={machines}
                sessionTitle={sessionTitle}
                now={now}
                onToggle={() => toggle(key)}
                onOpenSession={onOpenSession}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}

import type { ReactNode } from 'react';
import { ExternalLink, GitPullRequest, MoreHorizontal } from 'lucide-react';

import { adoTaskName, taskHome } from '@/modules/workbench-shell/model';
import {
  CONFIDENCE_LABELS,
  DIAGNOSIS_LABELS,
  INTAKE_STATUS_LABELS,
  TRIAGE_LABELS,
  agentSummary,
  intakeActions,
  intakeGroup,
} from '@/modules/workbench-shell/panels/project/ado/adoIntake';
import type {
  AdoDirectoryRef,
  AdoIntakeItem,
  AdoIntakeSettings,
  AdoLinkEntry,
  IntakeAction,
} from '@/modules/workbench-shell/panels/project/ado/adoIntake';
import {
  PR_TONE_CLASSES,
  pullRequestBadges,
  pullRequestTitle,
} from '@/modules/workbench-shell/panels/project/projectPullRequests';
import type { ProjectPullRequest } from '@/modules/workbench-shell/panels/project/projectPullRequests';
import type { WorkbenchProject } from '@/modules/workbench-shell/store';
import { ActionMenu, Badge, Button } from '@/shared/ui';
import { cn } from '@/shared/utils';

const RECEIVED_BY: Readonly<Record<string, string>> = Object.freeze({ manual: '手动接收', item: '直接添加', forward: '转来' });
const REPORT_STATUSES = new Set(['diagnosed', 'diagnosing', 'cross_checking']);

function intakeStatusTone(status: string): string {
  if (status === 'triage_failed' || status === 'diagnose_failed') return PR_TONE_CLASSES.failed;
  if (status === 'proposed' || status === 'diagnosed' || status === 'asked') return PR_TONE_CLASSES.waiting;
  if (['started', 'diagnosing', 'cross_checking', 'triaging', 'starting'].includes(status)) return PR_TONE_CLASSES.active;
  return status === 'done' ? PR_TONE_CLASSES.open : PR_TONE_CLASSES.idle;
}

const confidenceText = (confidence?: string) =>
  confidence ? `（置信度${CONFIDENCE_LABELS[confidence] ?? confidence}）` : '';

function Steps({ steps }: { steps?: string[] }) {
  if (!steps?.length) return null;
  return (
    <ol className="list-inside list-decimal space-y-0.5 text-muted-foreground">
      {steps.map((step, index) => (
        <li key={`${index}-${step}`}>{step}</li>
      ))}
    </ol>
  );
}

/** Long text, folded; it comes from models and work items, so it is never markup. */
function FoldedText({ summary, text }: { summary: string; text?: string }) {
  if (!text) return null;
  return (
    <details className="text-muted-foreground">
      <summary className="cursor-pointer">{summary}</summary>
      <p className="mt-1 whitespace-pre-wrap break-words">{text}</p>
    </details>
  );
}

function DiagnosisReport({ found }: { found: NonNullable<AdoIntakeItem['diagnosis']> }) {
  const concluded = Boolean(found.verdict || found.summary);
  return (
    <div className="space-y-1 rounded-md border border-border/70 bg-muted/30 p-2.5 text-xs">
      {concluded && (
        <p className="whitespace-pre-wrap text-foreground">
          {found.verdict && <strong className="font-medium">诊断：{DIAGNOSIS_LABELS[found.verdict] ?? found.verdict}</strong>}
          {confidenceText(found.confidence)}
          {found.summary}
        </p>
      )}
      {found.rootCause && <p className="whitespace-pre-wrap text-muted-foreground">根因：{found.rootCause}</p>}
      <Steps steps={found.plan} />
      {found.risk && <p className="text-muted-foreground">风险：{found.risk}</p>}
      {found.question && <p className="text-muted-foreground">要问创建者：{found.question}</p>}
      <FoldedText summary={concluded ? '诊断全文' : '诊断回复（没有诊断块）'} text={found.text} />
      <FoldedText summary="会话里的最新回复" text={found.latest} />
    </div>
  );
}

/** Another model's diagnosis of a fixable item, made on its own before the item executes by itself. */
function CrossCheck({ item, onOpenSession }: { item: AdoIntakeItem; onOpenSession: (nodeId: string, sessionId: string) => void }) {
  const check = item.crossCheck;
  if (!check) return null;
  const { nodeId, sessionId } = check;
  const runs = agentSummary(check);
  const open = nodeId && sessionId && (
    <Button type="button" variant="outline" size="sm" className="h-6 px-2 text-xs" onClick={() => onOpenSession(nodeId, sessionId)}>
      打开验证会话
    </Button>
  );
  if (item.status === 'cross_checking') {
    return (
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {sessionId
          ? `正在交叉验证：${runs} 独立诊断，结论也是可以修且置信度高就在诊断会话里自动执行`
          : `正在开交叉验证会话，用 ${runs}…`}
        {open}
      </div>
    );
  }
  const checked = check.result;
  if (!checked || !['diagnosed', 'started'].includes(item.status)) return null;
  const outcome = !checked.agrees
    ? '结论不同，由你决定'
    : checked.confidence === 'high' && (!item.diagnosis?.confidence || item.diagnosis.confidence === 'high')
      ? '结论一致'
      : '结论一致但置信度非高，由你决定';
  const hasDetail = !checked.error && Boolean(checked.rootCause || checked.plan?.length || checked.text);
  return (
    <div className="space-y-1 rounded-md border border-border/70 bg-muted/20 px-2.5 py-2 text-xs">
      {checked.error ? (
        <p className="text-destructive">
          交叉验证没有完成（{runs}）：{checked.error}；没有自动执行
        </p>
      ) : (
        <p className="whitespace-pre-wrap text-foreground">
          <strong className="font-medium">交叉验证：{DIAGNOSIS_LABELS[checked.verdict ?? ''] ?? '没有给出结论'}</strong>
          {confidenceText(checked.confidence)}
          {checked.summary} · 用 {runs} · {outcome}
        </p>
      )}
      {(hasDetail || open) && (
        <details className="text-muted-foreground">
          <summary className="cursor-pointer">交叉验证详情</summary>
          <div className="mt-1 space-y-1">
            {hasDetail && (
              <>
                {checked.rootCause && <p className="whitespace-pre-wrap">根因：{checked.rootCause}</p>}
                <Steps steps={checked.plan} />
                {checked.text && <p className="whitespace-pre-wrap break-words">{checked.text}</p>}
              </>
            )}
            {open}
          </div>
        </details>
      )}
    </div>
  );
}

function PullRequestRow({ pr }: { pr: ProjectPullRequest }) {
  const name = pr.repository && pr.number ? `${pr.repository}#${pr.number}` : pr.number ? `PR #${pr.number}` : '';
  const label = name && (pr.title || pr.repository) ? [name, pr.title].filter(Boolean).join(' ') : pullRequestTitle(pr);
  const badges = pullRequestBadges(pr);
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <GitPullRequest className="size-3.5 shrink-0 text-muted-foreground" />
      <a
        href={pr.url}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex min-w-0 items-center gap-1 font-medium text-foreground hover:text-primary hover:underline"
      >
        <span className="break-words">{label}</span>
        <ExternalLink className="size-3 shrink-0 opacity-70" />
      </a>
      {(badges.length ? badges : [{ label: '待检查状态', tone: 'idle' as const, title: undefined }]).map((badge) => (
        <Badge
          key={badge.label}
          variant="outline"
          title={badge.title}
          className={cn('px-1.5 py-0 text-[11px]', PR_TONE_CLASSES[badge.tone])}
        >
          {badge.label}
        </Badge>
      ))}
    </div>
  );
}

export type AdoItemCardProps = {
  project: WorkbenchProject;
  item: AdoIntakeItem;
  pullRequests: readonly ProjectPullRequest[];
  settings: AdoIntakeSettings;
  links: readonly AdoLinkEntry[];
  busy: boolean;
  machineName: (nodeId: string) => string;
  projectName: (projectId: string) => string | undefined;
  onAction: (item: AdoIntakeItem, action: IntakeAction) => void;
  onOpenSession: (nodeId: string, sessionId: string) => void;
};

/** One received work item: what triage and diagnosis found, where Codey is with it, its PRs, and what the user can decide. */
export function AdoItemCard({
  project,
  item,
  pullRequests,
  settings,
  links,
  busy,
  machineName,
  projectName,
  onAction,
  onOpenSession,
}: AdoItemCardProps) {
  const group = intakeGroup(item.status);
  const { triage, diagnosis: found, diagnosisSession: session } = item;
  const directoryName = (directory: AdoDirectoryRef) => `${machineName(directory.nodeId)} · ${directory.path}`;
  const withBranch = (place: { nodeId: string; path?: string; branch?: string | null }) =>
    `${directoryName({ nodeId: place.nodeId, path: place.path ?? '' })}${place.branch ? `，分支 ${place.branch}` : ''}`;

  const receivedBy = item.receivedBy === 'auto'
    ? `由 Query「${links.find((link) => link.id === item.sourceLinkId)?.name ?? '已移除的 Query'}」自动接收`
    : RECEIVED_BY[item.receivedBy ?? ''];
  const showsReport = Boolean(found) && REPORT_STATUSES.has(item.status);

  const place = session ?? item.diagnosisPlace;
  // The agent, model and effort the diagnosis runs with; before it starts, what it will use.
  const runs = agentSummary(session ?? item.diagnosisOptions ?? settings);
  let progress = '';
  if (item.status === 'diagnosing') {
    progress = place ? `正在 ${directoryName(place)} 诊断，用 ${runs}` : `正在开诊断会话，用 ${runs}…`;
  } else if (item.status === 'diagnose_queued') {
    progress = `排队诊断：项目同时最多 ${settings.maxDiagnoses} 个诊断${place ? `，在 ${directoryName(place)}` : ''}，用 ${runs}`;
  } else if (session && ['diagnosed', 'diagnose_failed', 'cross_checking'].includes(item.status)) {
    progress = `诊断会话在 ${withBranch(session)}，用 ${runs}`;
  } else if (item.status === 'started' && item.session) {
    progress = `在 ${withBranch(item.session)}`;
  }

  const note = item.note && group !== 'started' ? (item.status === 'asked' ? `已问：${item.note}` : item.note) : '';

  const { shown, more } = intakeActions(item);
  // One entry left over is a button of its own, not a menu.
  const buttons = more.length === 1 ? [...shown, ...more] : shown;
  const firstEnding = more.findIndex((entry) => entry.ends);

  const triageLines: ReactNode[] = triage && group === 'pending' && !showsReport
    ? [
        <p key="verdict" className="whitespace-pre-wrap text-foreground">
          <strong className="font-medium">{TRIAGE_LABELS[triage.verdict ?? ''] ?? triage.verdict}</strong>
          （置信度{CONFIDENCE_LABELS[triage.confidence ?? ''] ?? '低'}）{triage.reason}
        </p>,
        triage.directory && (
          <p key="directory">
            建议工作区：{directoryName(triage.directory)}
            {taskHome(project, triage.directory)
              ? `（在任务目录 ${adoTaskName(item.id)} 里）`
              : triage.worktree === false
                ? '（直接在目录里）'
                : '（新建 worktree）'}
            {triage.alternatives?.length ? `；备选：${triage.alternatives.map(directoryName).join('、')}` : ''}
          </p>
        ),
        triage.goal && <p key="goal">目标：{triage.goal}</p>,
        triage.acceptance?.length ? (
          <ul key="acceptance" className="list-inside list-disc">
            {triage.acceptance.map((entry) => (
              <li key={entry}>{entry}</li>
            ))}
          </ul>
        ) : null,
        triage.question && <p key="question">建议问创建者：{triage.question}</p>,
        triage.project && (
          <p key="project">
            建议转给：{projectName(triage.project.id ?? '') ?? triage.project.name ?? triage.project.tag}
          </p>
        ),
        triage.duplicateOf && <p key="duplicate">和 #{triage.duplicateOf} 重复</p>,
      ]
    : [];

  return (
    <article
      data-testid={`ado-item-${item.id}`}
      className={cn('space-y-2.5 rounded-lg border border-border bg-card p-3.5', group === 'decided' && 'opacity-80')}
    >
      <div className="space-y-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="outline" className={cn('px-1.5 py-0 text-[11px]', intakeStatusTone(item.status))}>
            {INTAKE_STATUS_LABELS[item.status] ?? item.status}
          </Badge>
          <a
            href={item.url}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 text-sm font-medium text-foreground hover:text-primary hover:underline"
          >
            <span>
              #{item.id} {item.title}
            </span>
            <ExternalLink className="size-3 shrink-0 opacity-70" />
          </a>
        </div>
        <p className="text-xs text-muted-foreground">
          {[item.type, item.state, item.createdBy ? `创建者 ${item.createdBy}` : '', item.areaPath, receivedBy]
            .filter(Boolean)
            .join(' · ')}
        </p>
      </div>

      {showsReport && found && <DiagnosisReport found={found} />}
      {triageLines.length > 0 && <div className="space-y-1 text-xs text-muted-foreground">{triageLines}</div>}
      {progress && <p className="text-xs text-muted-foreground">{progress}</p>}
      <CrossCheck item={item} onOpenSession={onOpenSession} />
      {pullRequests.length > 0 && (
        <div className="space-y-1.5 rounded-md border border-border/70 bg-muted/20 px-2.5 py-2 text-xs">
          {pullRequests.map((pr) => (
            <PullRequestRow key={pr.url} pr={pr} />
          ))}
        </div>
      )}
      {note && <p className="whitespace-pre-wrap text-xs text-muted-foreground">{note}</p>}
      {item.error && <p className="text-xs text-destructive">{item.error}</p>}

      {(buttons.length > 0 || more.length > 1) && (
        <div className="flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-2.5">
          {buttons.map((entry) => (
            <Button
              key={entry.action}
              type="button"
              variant={entry.primary ? 'default' : 'outline'}
              size="sm"
              className="h-7 text-xs"
              disabled={busy && entry.action !== 'open-session'}
              onClick={() => onAction(item, entry)}
            >
              {entry.label}
            </Button>
          ))}
          {more.length > 1 && (
            <ActionMenu
              label="更多操作"
              ariaLabel={`#${item.id}：更多操作`}
              icon={MoreHorizontal}
              iconOnly
              portal
              variant="ghost"
              triggerClassName="h-7 w-7 p-0"
              disabled={busy}
              items={more.map((entry, index) => ({
                key: `${entry.action}-${entry.label}`,
                label: entry.label,
                showDividerBefore: index > 0 && index === firstEnding,
                onSelect: () => onAction(item, entry),
              }))}
            />
          )}
        </div>
      )}
    </article>
  );
}

import { Check, Copy, ExternalLink, GitBranch, Loader2, RefreshCw, Unlink, X } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import DeliveryActions from '@/modules/delivery-map/DeliveryActions';
import { useStepText } from '@/modules/delivery-map/hooks/useStepText';
import { DeployChip, RingIcon, STEP_ICONS, TONE_TEXT, ToneChip, ToneIcon } from '@/modules/delivery-map/DeliveryStatus';
import { usePullRequestDetail } from '@/modules/delivery-map/hooks/usePullRequestDetail';
import { ACTIVE_DRIVE_STATUSES, type SessionPullRequestsState, type usePrReviewChat } from '@/modules/delivery-map/hooks/useSessionPullRequests';
import ReviewRequestLine from '@/modules/delivery-map/ReviewRequestLine';
import type { DeliveryLane, DeliveryStepId, DeliveryTone } from '@/modules/delivery-map/utils/deliveryLanes';
import type { PrDeployStage, PullRequestDetail } from '@/shared/types';
import { cn, formatCompactMoment } from '@/shared/utils';

const CHECK_TONES: Record<PullRequestDetail['checks'][number]['state'], DeliveryTone> = { failed: 'failed', pending: 'active', passed: 'done' };
const VOTE_TONES: Record<PullRequestDetail['reviewers'][number]['vote'], DeliveryTone> = {
  approved: 'done', rejected: 'failed', commented: 'active', waiting: 'waiting',
};
/** Passed checks shown before the rest fold away. */
const PASSED_SHOWN = 3;

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-1.5">
      <h4 className="text-xs font-semibold text-muted-foreground">{title}</h4>
      {children}
    </section>
  );
}

/** A row that opens its page on the platform when it has one. */
function LinkRow({ url, children }: { url?: string; children: ReactNode }) {
  const className = 'flex min-w-0 items-start gap-1.5 rounded-md px-1.5 py-1 text-xs text-foreground';
  if (!url) return <div className={className}>{children}</div>;
  return (
    <a href={url} target="_blank" rel="noopener noreferrer" className={cn(className, 'outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-primary/60')}>
      {children}
      <ExternalLink className="ml-auto mt-0.5 h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
    </a>
  );
}

function Checks({ lane, detail }: { lane: DeliveryLane; detail: PullRequestDetail | null }) {
  const { t } = useTranslation();
  // Whether the passed checks beyond the first few are unfolded.
  const [showAll, setShowAll] = useState(false);
  // A node without the detail still names what fails and runs, from the drive's last look.
  const summary = lane.drive?.lastSummary;
  const checks = detail?.checks ?? [
    ...(summary?.failingChecks ?? []).map((name) => ({ name, state: 'failed' as const, isBlocking: true, url: undefined })),
    ...(summary?.pendingChecks ?? []).map((name) => ({ name, state: 'pending' as const, isBlocking: true, url: undefined })),
  ];
  if (checks.length === 0) return null;
  const passed = checks.filter((check) => check.state === 'passed');
  const shown = showAll ? checks : [...checks.filter((check) => check.state !== 'passed'), ...passed.slice(0, PASSED_SHOWN)];
  return (
    <Section title={t('deliveryMap.panel.checks')}>
      <ul>
        {shown.map((check, index) => (
          <li key={`${check.name}-${index}`}>
            <LinkRow url={check.url}>
              <ToneIcon tone={CHECK_TONES[check.state]} className="mt-0.5" />
              <span className="min-w-0 break-words">{check.name}</span>
              {!check.isBlocking && <span className="shrink-0 text-muted-foreground">{t('deliveryMap.panel.optional')}</span>}
            </LinkRow>
          </li>
        ))}
      </ul>
      {checks.length > shown.length && (
        <button type="button" onClick={() => setShowAll(true)} className="px-1.5 text-xs font-medium text-primary hover:underline">
          {t('deliveryMap.panel.morePassed', { count: checks.length - shown.length })}
        </button>
      )}
    </Section>
  );
}

function Threads({ detail }: { detail: PullRequestDetail | null }) {
  const { t } = useTranslation();
  if (!detail || detail.threads.length === 0) return null;
  return (
    <Section title={t('deliveryMap.panel.threads', { count: detail.threads.length })}>
      <ul className="space-y-1.5">
        {detail.threads.map((thread) => (
          <li key={thread.id} className="rounded-md border border-border/60">
            <LinkRow url={thread.url}>
              <span className="min-w-0 space-y-0.5">
                <span className="flex flex-wrap items-center gap-x-1.5 text-muted-foreground">
                  {thread.author && <span className="font-medium text-foreground">{thread.author}</span>}
                  {thread.isBot && <span>{t('deliveryMap.panel.bot')}</span>}
                  {thread.updatedAt && <span>{formatCompactMoment(thread.updatedAt)}</span>}
                </span>
                {thread.filePath && <span className="block break-all font-mono text-[11px] text-muted-foreground">{thread.filePath}{thread.line ? `:${thread.line}` : ''}</span>}
                <span className="line-clamp-4 block break-words">{thread.excerpt}</span>
              </span>
            </LinkRow>
          </li>
        ))}
      </ul>
    </Section>
  );
}

function Reviewers({ detail }: { detail: PullRequestDetail | null }) {
  const { t } = useTranslation();
  if (!detail || detail.reviewers.length === 0) return null;
  return (
    <Section title={t('deliveryMap.panel.reviewers')}>
      <ul>
        {detail.reviewers.map((reviewer, index) => (
          <li key={`${reviewer.name}-${index}`} className="flex items-center gap-1.5 px-1.5 py-1 text-xs">
            <ToneIcon tone={VOTE_TONES[reviewer.vote]} />
            <span className="min-w-0 truncate text-foreground">{reviewer.name}</span>
            {reviewer.required && <span className="shrink-0 text-muted-foreground">{t('deliveryMap.panel.required')}</span>}
            <span className={cn('ml-auto shrink-0', TONE_TEXT[VOTE_TONES[reviewer.vote]])}>{t(`deliveryMap.vote.${reviewer.vote}`)}</span>
          </li>
        ))}
      </ul>
    </Section>
  );
}

function Merge({ lane, state }: { lane: DeliveryLane; state: SessionPullRequestsState }) {
  const { t } = useTranslation();
  const stepText = useStepText();
  const { drive, status, pr } = lane;
  if (lane.prState === 'merged' || lane.prState === 'closed') return null;
  const driving = drive && ACTIVE_DRIVE_STATUSES.has(drive.status);
  return (
    <>
      <Section title={t('deliveryMap.panel.beforeMerge')}>
        <ul>
          {(['checks', 'discussion', 'review'] as const).map((id) => (
            <li key={id} className="flex items-center gap-1.5 px-1.5 py-1 text-xs">
              <ToneIcon tone={lane.steps[id].tone} working={lane.steps[id].working} />
              <span className="text-foreground">{t(`deliveryMap.step.${id}`)}</span>
              <span className={cn('ml-auto min-w-0 truncate', TONE_TEXT[lane.steps[id].tone])}>{stepText(lane.steps[id])}</span>
            </li>
          ))}
        </ul>
      </Section>
      {status?.autoMergeEnabled ? (
        <p className="text-xs text-muted-foreground">{t('deliveryMap.panel.platformAutoMerge')}</p>
      ) : driving && state.canConfigureDrive ? (
        <label className="flex items-start gap-2 text-xs text-foreground">
          <input
            type="checkbox"
            className="mt-0.5 h-3.5 w-3.5 accent-primary"
            checked={drive.config.autoMerge}
            disabled={state.busyPrUrl === pr.url}
            onChange={(event) => { void state.updateDrive(pr.url, { autoMerge: event.target.checked }); }}
          />
          <span>
            {t('deliveryMap.panel.autoMerge')}
            <span className="block text-muted-foreground">{t('deliveryMap.panel.autoMergeHint')}</span>
          </span>
        </label>
      ) : !driving && lane.steps.merge.state === 'ready' ? (
        <p className="text-xs leading-relaxed text-muted-foreground">{t('deliveryMap.panel.readyHint')}</p>
      ) : null}
    </>
  );
}

function Ring({ stage }: { stage: PrDeployStage }) {
  const { t } = useTranslation();
  return (
    <LinkRow url={stage.url}>
      <span className="mt-0.5"><RingIcon state={stage.state} /></span>
      <span className="min-w-0">
        <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
          <span className="font-medium">{stage.name}</span>
          <span className="text-muted-foreground">{t(`sessionPullRequests.deploy.stage.${stage.state}`, { defaultValue: stage.state.replace('_', ' ') })}</span>
          {stage.e2e && stage.e2e !== 'n/a' && (
            <ToneChip tone={stage.e2e === 'passed' ? 'done' : stage.e2e === 'failed' ? 'failed' : 'idle'}>
              {t(`sessionPullRequests.deploy.e2e.${stage.e2e}`, { defaultValue: `E2E ${stage.e2e}` })}
            </ToneChip>
          )}
        </span>
        {stage.detail && <span className="mt-0.5 block break-words text-muted-foreground">{stage.detail}</span>}
      </span>
    </LinkRow>
  );
}

function Rollout({ lane }: { lane: DeliveryLane }) {
  const { t } = useTranslation();
  const deploy = lane.drive?.deploy ?? null;
  if (!deploy) {
    return (
      <p className="text-xs leading-relaxed text-muted-foreground">
        {t('sessionPullRequests.deploy.hint', {
          defaultValue: 'After the merge the Overseer follows the rollout (for example TIP → Canary → Prod) in a background session and runs E2E checks in each ring; it checks every 2 hours, for up to a week',
        })}
      </p>
    );
  }
  const tracking = deploy.status === 'tracking';
  const next = tracking ? formatCompactMoment(deploy.nextCheckAt) : '';
  const until = tracking ? formatCompactMoment(deploy.endsAt) : '';
  const markedDone = formatCompactMoment(deploy.markedDoneAt);
  const stages = deploy.report?.stages ?? [];
  return (
    <>
      <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
        <DeployChip deploy={deploy} />
        {[
          next ? t('sessionPullRequests.deploy.nextCheck', { time: next, defaultValue: `Next check ${next}` }) : '',
          until ? t('sessionPullRequests.deploy.until', { time: until, defaultValue: `until ${until}` }) : '',
          markedDone ? t('sessionPullRequests.deploy.markedDoneAt', { time: markedDone, defaultValue: `You marked it done at ${markedDone}; the rings show the last check` }) : '',
        ].filter(Boolean).join(' · ')}
      </div>
      {deploy.report?.summary && <p className="whitespace-pre-line break-words text-xs leading-relaxed text-foreground">{deploy.report.summary}</p>}
      {stages.length > 0 ? (
        <Section title={t('sessionPullRequests.deploy.stages', { defaultValue: 'Deployment rings' })}>
          <ol>{stages.map((stage, index) => <li key={`${stage.name}-${index}`}><Ring stage={stage} /></li>)}</ol>
        </Section>
      ) : tracking ? (
        <p className="text-xs text-muted-foreground">
          {t('sessionPullRequests.deploy.firstCheck', { defaultValue: 'The Overseer is working out how this repository deploys…' })}
        </p>
      ) : null}
    </>
  );
}

function Submit({ lane, state, detail }: { lane: DeliveryLane; state: SessionPullRequestsState; detail: PullRequestDetail | null }) {
  const { t } = useTranslation();
  // Shows a checkmark for a moment after the link was copied.
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const { pr, drive } = lane;
  const copy = async () => {
    try {
      await navigator.clipboard?.writeText(pr.url);
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard may be unavailable in non-secure contexts.
    }
  };
  const created = formatCompactMoment(pr.createdAt);
  const row = 'inline-flex items-center gap-1.5 rounded-md px-1.5 py-1 text-xs font-medium text-primary outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-primary/60 disabled:opacity-50';
  return (
    <>
      {(detail?.sourceBranch || created) && (
        <div className="space-y-1 text-xs text-muted-foreground">
          {detail?.sourceBranch && (
            <p className="flex items-start gap-1.5">
              <GitBranch className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span className="break-all font-mono">{detail.sourceBranch}{detail.targetBranch ? ` → ${detail.targetBranch}` : ''}</span>
            </p>
          )}
          {created && <p>{t('deliveryMap.panel.created', { time: created })}</p>}
        </div>
      )}
      <div className="-mx-1.5 flex flex-wrap">
        <a href={pr.url} target="_blank" rel="noopener noreferrer" className={row}>
          <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />{t('sessionPullRequests.openInNewTab', { defaultValue: 'Open PR in new tab' })}
        </a>
        <button type="button" onClick={() => { void copy(); }} className={row}>
          {copied ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
          {copied ? t('sessionPullRequests.copied', { defaultValue: 'Copied' }) : t('sessionPullRequests.copyUrl', { defaultValue: 'Copy PR link' })}
        </button>
        {pr.source === 'linked' && (
          <button type="button" disabled={state.busyPrUrl === pr.url} onClick={() => { void state.unlinkPullRequest(pr.url); }} className={row}>
            <Unlink className="h-3.5 w-3.5" aria-hidden="true" />{t('sessionPullRequests.link.remove', { defaultValue: 'Unlink from this session' })}
          </button>
        )}
      </div>
      {(drive?.lastError || drive?.lastSummary?.detail) && (
        <Section title={t('deliveryMap.panel.lastWord')}>
          <p className={cn('break-words px-1.5 text-xs leading-relaxed', drive.lastError ? TONE_TEXT.failed : 'text-foreground')}>
            {drive.lastError ?? drive.lastSummary?.detail}
          </p>
        </Section>
      )}
    </>
  );
}

type DeliveryStepPanelProps = {
  sessionId: string;
  lane: DeliveryLane;
  stepId: DeliveryStepId;
  state: SessionPullRequestsState;
  reviewChat: ReturnType<typeof usePrReviewChat>;
  onClose: () => void;
  onSetChat: () => void;
  onOpenSession?: (sessionId: string) => void;
};

/**
 * Rendered by DeliveryMap beside the lanes for the step the user opened: what
 * it consists of, item by item and linked, and what can be done about it.
 */
export default function DeliveryStepPanel({ sessionId, lane, stepId, state, reviewChat, onClose, onSetChat, onOpenSession }: DeliveryStepPanelProps) {
  const { t } = useTranslation();
  const stepText = useStepText();
  const { pr, drive, prState } = lane;
  const step = lane.steps[stepId];
  const Icon = STEP_ICONS[stepId];
  const reads = state.canReadDetail && stepId !== 'rollout' && (stepId === 'submit' || (prState !== 'merged' && prState !== 'closed'));
  // Another look is worth it once the PR's counts or its drive moved.
  const revision = JSON.stringify([
    prState, lane.status?.ciFailed, lane.status?.ciPending, lane.status?.unresolvedComments, lane.status?.approvalSatisfied, drive?.status, drive?.wakeups,
  ]);
  const { detail, error, loading, refresh } = usePullRequestDetail(sessionId, reads ? pr.url : null, revision);

  return (
    <aside
      aria-label={t('deliveryMap.panel.label', { step: t(`deliveryMap.step.${stepId}`), number: pr.number })}
      className="absolute inset-0 z-20 flex flex-col border-border/60 bg-background lg:static lg:w-[380px] lg:shrink-0 lg:border-l"
    >
      <header className="flex items-start gap-2 border-b border-border/60 px-4 py-3">
        <Icon className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <h3 className="flex flex-wrap items-center gap-1.5 text-sm font-semibold text-foreground">
            {t(`deliveryMap.step.${stepId}`)}
            <ToneChip tone={step.tone}>{stepText(step)}</ToneChip>
          </h3>
          <p className="mt-0.5 truncate text-xs text-muted-foreground" title={pr.title}>#{pr.number} {pr.title}</p>
        </div>
        {reads && (
          <button
            type="button"
            onClick={refresh}
            disabled={loading}
            aria-label={t('deliveryMap.panel.refresh')}
            title={t('deliveryMap.panel.refresh')}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/60 disabled:opacity-50"
          >
            <RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} aria-hidden="true" />
          </button>
        )}
        <button
          type="button"
          onClick={onClose}
          aria-label={t('deliveryMap.panel.close')}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/60"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </header>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-3">
        {step.working && <p className="flex items-center gap-1.5 text-xs text-primary"><Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />{t('deliveryMap.workingHint')}</p>}
        {stepId === 'submit' && <Submit lane={lane} state={state} detail={detail} />}
        {stepId === 'checks' && <Checks lane={lane} detail={detail} />}
        {stepId === 'discussion' && (
          <>
            {step.state === 'conflict' && <p className={cn('text-xs', TONE_TEXT.failed)}>{t('deliveryMap.panel.conflict')}</p>}
            <Threads detail={detail} />
          </>
        )}
        {stepId === 'review' && (
          <>
            <Reviewers detail={detail} />
            {drive && <ReviewRequestLine drive={drive} state={state} reviewChat={reviewChat} onSetChat={onSetChat} />}
          </>
        )}
        {stepId === 'merge' && <Merge lane={lane} state={state} />}
        {stepId === 'rollout' && <Rollout lane={lane} />}
        {reads && loading && !detail && (
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground"><Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />{t('deliveryMap.panel.loading')}</p>
        )}
        {error && <p className={cn('break-words text-xs', TONE_TEXT.failed)}>{error}</p>}
      </div>
      <footer className="border-t border-border/60 px-4 py-3 empty:hidden">
        <DeliveryActions lane={lane} state={state} onOpenSession={onOpenSession} />
      </footer>
    </aside>
  );
}

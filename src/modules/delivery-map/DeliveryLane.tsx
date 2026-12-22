import { ChevronRight, ExternalLink, Link2 } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import DeliveryActions, { type LaneControls } from '@/modules/delivery-map/DeliveryActions';
import { DeployChip, DriveChip, RingIcon, STEP_ICONS, TONE_TEXT, ToneChip, ToneIcon } from '@/modules/delivery-map/DeliveryStatus';
import { useStepText } from '@/modules/delivery-map/hooks/useStepText';
import type { DeliveryLane, DeliveryStep, DeliveryStepId, DeliveryTone } from '@/modules/delivery-map/utils/deliveryLanes';
import type { PrDeployStage } from '@/shared/types';
import { cn } from '@/shared/utils';

const STEP_BORDERS: Record<DeliveryTone, string> = {
  done: 'border-emerald-500/40',
  active: 'border-sky-500/50',
  waiting: 'border-amber-500/50',
  failed: 'border-red-500/60',
  idle: 'border-dashed border-border',
};

/** Vertical centers of the side-by-side steps, in percent of the lane's height. */
const PARALLEL_CENTERS = [100 / 6, 50, 500 / 6];

/** Used by a lane to draw the lines between two columns of steps: solid once what they leave is done, dashed until then. */
function Connector({ kind, done }: { kind: 'fork' | 'join' | 'line'; done: boolean[] }) {
  const paths = kind === 'line'
    ? ['M 0 50 L 100 50']
    : PARALLEL_CENTERS.map((y) => (kind === 'fork' ? `M 0 50 C 50 50, 50 ${y}, 100 ${y}` : `M 0 ${y} C 50 ${y}, 50 50, 100 50`));
  return (
    <svg className="hidden w-7 shrink-0 self-stretch md:block" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
      {paths.map((path, index) => {
        const solid = done[index] ?? done[0];
        return (
          <path
            key={path}
            d={path}
            fill="none"
            vectorEffect="non-scaling-stroke"
            strokeWidth={1.5}
            strokeDasharray={solid ? undefined : '4 4'}
            className={solid ? 'stroke-emerald-500/60' : 'stroke-border'}
          />
        );
      })}
    </svg>
  );
}

function StepButton({ lane, step, selected, onSelect, className }: {
  lane: DeliveryLane;
  step: DeliveryStep;
  selected: boolean;
  onSelect: (step: DeliveryStepId) => void;
  className?: string;
}) {
  const { t } = useTranslation();
  const stepText = useStepText();
  const Icon = STEP_ICONS[step.id];
  const text = stepText(step);
  const name = t(`deliveryMap.step.${step.id}`);
  return (
    <button
      type="button"
      onClick={() => onSelect(step.id)}
      aria-pressed={selected}
      aria-label={`#${lane.pr.number} ${name}: ${text}`}
      className={cn(
        'flex min-h-[52px] min-w-0 flex-col justify-center gap-1 rounded-lg border bg-background px-2.5 py-1.5 text-left outline-none transition-colors hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-primary/60',
        STEP_BORDERS[step.tone],
        selected && 'bg-accent/70 ring-2 ring-primary/50',
        className,
      )}
    >
      <span className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-foreground">
        <Icon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="truncate">{name}</span>
        <ToneIcon tone={step.tone} working={step.working} className="ml-auto" />
      </span>
      <span className={cn('truncate text-[11px] leading-snug', TONE_TEXT[step.tone])} title={text}>
        {step.working ? t('deliveryMap.working') : text}
      </span>
    </button>
  );
}

function Rings({ stages }: { stages: PrDeployStage[] }) {
  const { t } = useTranslation();
  return (
    <ol className="flex flex-wrap items-center gap-x-1 gap-y-1.5" aria-label={t('sessionPullRequests.deploy.stages', { defaultValue: 'Deployment rings' })}>
      {stages.map((stage, index) => (
        <li key={`${stage.name}-${index}`} className="flex min-w-0 items-center gap-1">
          {index > 0 && <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground/60" aria-hidden="true" />}
          <span
            title={[
              stage.name,
              t(`sessionPullRequests.deploy.stage.${stage.state}`, { defaultValue: stage.state.replace('_', ' ') }),
              stage.e2e && stage.e2e !== 'n/a' ? t(`sessionPullRequests.deploy.e2e.${stage.e2e}`, { defaultValue: `E2E ${stage.e2e}` }) : '',
              stage.detail,
            ].filter(Boolean).join('\n')}
            className="inline-flex max-w-56 items-center gap-1 rounded-md border border-border/70 bg-background px-1.5 py-1 text-[11px] text-foreground"
          >
            <RingIcon state={stage.state} />
            <span className="truncate">{stage.name}</span>
            {stage.e2e === 'passed' && <span className={cn('font-medium', TONE_TEXT.done)}>E2E</span>}
            {stage.e2e === 'failed' && <span className={cn('font-medium', TONE_TEXT.failed)}>E2E</span>}
          </span>
        </li>
      ))}
    </ol>
  );
}

type DeliveryLaneProps = {
  lane: DeliveryLane;
  state: LaneControls;
  selectedStep: DeliveryStepId | null;
  onSelect: (step: DeliveryStepId) => void;
  onOpenSession?: (sessionId: string) => void;
  /** On the project page: the session the PR belongs to, and what became of the last button. */
  children?: ReactNode;
};

/**
 * Rendered by DeliveryMap for each PR: what it is and what to do about it on
 * top, and under that its way out, left to right — submit, then checks,
 * discussion and review side by side until it is merged, the merge, and the
 * rollout ring by ring.
 */
export default function DeliveryLaneCard({ lane, state, selectedStep, onSelect, onOpenSession, children }: DeliveryLaneProps) {
  const { t } = useTranslation();
  const { pr, drive, steps, need, advance } = lane;
  const deploy = drive?.deploy ?? null;
  const stages = deploy?.report?.stages ?? [];
  const title = pr.title || t('sessionPullRequests.fallbackTitle', { number: pr.number, defaultValue: `Pull Request #${pr.number}` });
  const stepProps = (id: DeliveryStepId) => ({ lane, step: steps[id], selected: selectedStep === id, onSelect });
  const parallel = [steps.checks, steps.discussion, steps.review];
  // Once merged or closed there is nothing left of them to act on, so the lane goes straight to what comes after.
  const settled = lane.prState === 'merged' || lane.prState === 'closed';

  return (
    <article className="rounded-xl border border-border/70 bg-card text-card-foreground shadow-sm" aria-label={`#${pr.number} ${title}`}>
      <header className="flex flex-wrap items-start gap-x-3 gap-y-2 px-3 pt-3 sm:px-4">
        <div className="min-w-0 flex-1 basis-64">
          <a
            href={pr.url}
            target="_blank"
            rel="noopener noreferrer"
            className="group inline-flex max-w-full items-center gap-1.5 rounded-sm text-sm font-semibold text-foreground outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-primary/60"
          >
            <span className="truncate">{title}</span>
            <ExternalLink className="h-3 w-3 shrink-0 opacity-50 group-hover:opacity-100" aria-hidden="true" />
          </a>
          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <span className="font-mono font-medium text-foreground/80">#{pr.number}</span>
            <span className="min-w-0 truncate">{[t(`sessionPullRequests.${pr.platform}`), pr.repository].filter(Boolean).join(' · ')}</span>
            {pr.source === 'linked' && (
              <ToneChip tone="idle" title={t('sessionPullRequests.link.badgeHint', { defaultValue: 'Linked to this session by hand' })}>
                <Link2 className="h-2.5 w-2.5" aria-hidden="true" />
                {t('sessionPullRequests.link.badge', { defaultValue: 'Linked' })}
              </ToneChip>
            )}
            {drive && !(drive.status === 'closed' && lane.prState === 'closed') && <DriveChip drive={drive} />}
            {deploy && <DeployChip deploy={deploy} />}
            {drive && drive.wakeups > 0 && (
              <span className="tabular-nums">
                {t('sessionPullRequests.autoDrive.rounds', { current: drive.wakeups, max: drive.maxWakeups, defaultValue: `Round ${drive.wakeups}/${drive.maxWakeups}` })}
              </span>
            )}
          </div>
          {children}
        </div>
        <DeliveryActions lane={lane} state={state} onOpenSession={onOpenSession} />
      </header>

      {need && (
        <button
          type="button"
          onClick={() => onSelect(need.step)}
          className="mx-3 mt-2.5 flex w-[calc(100%-1.5rem)] items-start gap-1.5 rounded-md bg-amber-500/10 px-2.5 py-1.5 text-left text-xs text-amber-800 outline-none hover:bg-amber-500/15 focus-visible:ring-2 focus-visible:ring-primary/60 dark:text-amber-200 sm:mx-4 sm:w-[calc(100%-2rem)]"
        >
          <span className="shrink-0 font-semibold">{t('deliveryMap.needsYou')}</span>
          <span className="line-clamp-2 min-w-0 break-words">{[t(`deliveryMap.need.${need.kind}`), need.text].filter(Boolean).join(' ')}</span>
        </button>
      )}
      {!need && advance && (
        <p className={cn('mx-3 mt-2.5 text-xs sm:mx-4', advance.state === 'failed' ? TONE_TEXT.failed : 'text-muted-foreground')}>
          {advance.state === 'failed'
            ? t('deliveryMap.auto.failed', { detail: advance.detail ?? '' })
            : t('deliveryMap.auto.pending')}
        </p>
      )}

      <div className="overflow-x-auto px-3 py-3 sm:px-4">
        <div className="flex flex-col gap-2 md:min-w-[620px] md:flex-row md:items-stretch md:gap-0">
          {/* As tall as the steps side by side, however tall the rollout beside it gets, so the lines keep meeting their middles. */}
          <div className="flex flex-col gap-2 md:shrink-0 md:flex-row md:items-stretch md:gap-0 md:self-center">
            <StepButton {...stepProps('submit')} className="md:w-24 md:shrink-0 md:self-center" />
            {settled ? <Connector kind="line" done={[lane.prState === 'merged']} /> : (
              <>
                <Connector kind="fork" done={[steps.submit.tone === 'done']} />
                <div className="grid grid-cols-1 gap-2 md:w-44 md:shrink-0 md:grid-rows-3">
                  <StepButton {...stepProps('checks')} />
                  <StepButton {...stepProps('discussion')} />
                  <StepButton {...stepProps('review')} />
                </div>
                <Connector kind="join" done={parallel.map((entry) => entry.tone === 'done')} />
              </>
            )}
            <StepButton {...stepProps('merge')} className="md:w-[116px] md:shrink-0 md:self-center" />
          </div>
          <Connector kind="line" done={[steps.merge.tone === 'done']} />
          <div
            className={cn(
              'flex min-w-0 flex-col justify-center gap-2 rounded-lg md:flex-1 md:self-center',
              stages.length > 0 && 'border border-border/60 bg-muted/30 p-2',
            )}
          >
            <StepButton {...stepProps('rollout')} className={stages.length > 0 ? 'border-transparent bg-transparent' : undefined} />
            {stages.length > 0 && <Rings stages={stages} />}
          </div>
        </div>
      </div>
    </article>
  );
}

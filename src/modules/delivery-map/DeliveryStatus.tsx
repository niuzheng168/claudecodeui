import {
  AlertCircle, CheckCircle2, CircleDashed, Clock, GitMerge, GitPullRequest, Hourglass, ListChecks, Loader2, MessagesSquare, MinusCircle,
  Rocket, UserCheck, XCircle, type LucideIcon,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { DeliveryStepId, DeliveryTone } from '@/modules/delivery-map/utils/deliveryLanes';
import type { PrAutoDriveState, PrDeployStage, PrDeployState } from '@/shared/types';
import { cn } from '@/shared/utils';

export const STEP_ICONS: Record<DeliveryStepId, LucideIcon> = {
  submit: GitPullRequest, checks: ListChecks, discussion: MessagesSquare, review: UserCheck, merge: GitMerge, rollout: Rocket,
};

/** Text and icon color of a tone; the state is always written out too, so color is never alone. */
export const TONE_TEXT: Record<DeliveryTone, string> = {
  done: 'text-emerald-700 dark:text-emerald-300',
  active: 'text-sky-700 dark:text-sky-300',
  waiting: 'text-amber-700 dark:text-amber-300',
  failed: 'text-red-700 dark:text-red-300',
  idle: 'text-muted-foreground',
};

const TONE_ICONS: Record<DeliveryTone, LucideIcon> = {
  done: CheckCircle2, active: Clock, waiting: Hourglass, failed: AlertCircle, idle: CircleDashed,
};

/** Used by the steps, the panel and the merge checklist for a step's state; a spinner while the background session is on it. */
export function ToneIcon({ tone, working = false, className }: { tone: DeliveryTone; working?: boolean; className?: string }) {
  const Icon = working ? Loader2 : TONE_ICONS[tone];
  return <Icon className={cn('h-3.5 w-3.5 shrink-0', working ? 'animate-spin text-primary' : TONE_TEXT[tone], className)} aria-hidden="true" />;
}

const CHIP_TONES: Record<DeliveryTone, string> = {
  done: 'bg-emerald-500/15',
  active: 'bg-sky-500/15',
  waiting: 'bg-amber-500/15',
  failed: 'bg-red-500/15',
  idle: 'bg-muted',
};

/** Used across the map for a short label in a tone's color. */
export function ToneChip({ tone, children, title }: { tone: DeliveryTone; children: React.ReactNode; title?: string }) {
  return (
    <span title={title} className={cn('inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium leading-none', CHIP_TONES[tone], TONE_TEXT[tone])}>
      {children}
    </span>
  );
}

const DRIVE_CHIPS: Record<PrAutoDriveState['status'], { tone: DeliveryTone; key: string; fallback: string }> = {
  driving: { tone: 'active', key: 'driving', fallback: 'Fixing PR…' },
  watching: { tone: 'active', key: 'watching', fallback: 'Watching' },
  waiting_approval: { tone: 'waiting', key: 'waitingApproval', fallback: 'Waiting approval' },
  merged: { tone: 'done', key: 'merged', fallback: 'Landed' },
  closed: { tone: 'idle', key: 'closed', fallback: 'Closed' },
  error: { tone: 'failed', key: 'error', fallback: 'Needs attention' },
  stopped: { tone: 'idle', key: 'stopped', fallback: 'Stopped' },
};

/** Used by a lane's header: where its drive (持续攻坚) stands. */
export function DriveChip({ drive }: { drive: PrAutoDriveState }) {
  const { t } = useTranslation();
  const { tone, key, fallback } = DRIVE_CHIPS[drive.status];
  return (
    <ToneChip tone={tone}>
      {drive.status === 'driving' && <Loader2 className="h-2.5 w-2.5 animate-spin" aria-hidden="true" />}
      {t(`sessionPullRequests.autoDrive.status.${key}`, { defaultValue: fallback })}
    </ToneChip>
  );
}

const DEPLOY_CHIPS: Record<PrDeployState['status'], { tone: DeliveryTone; fallback: string }> = {
  tracking: { tone: 'active', fallback: 'Following rollout' },
  succeeded: { tone: 'done', fallback: 'Rolled out' },
  failed: { tone: 'failed', fallback: 'Rollout failed' },
  needs_human: { tone: 'waiting', fallback: 'Needs you' },
  stopped: { tone: 'idle', fallback: 'Paused' },
  error: { tone: 'failed', fallback: 'Needs attention' },
};

/** Used by a lane's header and the rollout panel: where following the rollout (深化落实) stands. */
export function DeployChip({ deploy }: { deploy: PrDeployState }) {
  const { t } = useTranslation();
  const { tone, fallback } = DEPLOY_CHIPS[deploy.status];
  return (
    <ToneChip tone={tone}>
      {deploy.markedDoneAt
        ? t('sessionPullRequests.deploy.status.markedDone', { defaultValue: 'Marked done' })
        : t(`sessionPullRequests.deploy.status.${deploy.status === 'needs_human' ? 'needsHuman' : deploy.status}`, { defaultValue: fallback })}
    </ToneChip>
  );
}

const RING_ICONS: Record<PrDeployStage['state'], { icon: LucideIcon; className: string }> = {
  succeeded: { icon: CheckCircle2, className: TONE_TEXT.done },
  deployed: { icon: CheckCircle2, className: TONE_TEXT.active },
  in_progress: { icon: Loader2, className: 'animate-spin text-primary' },
  blocked: { icon: Hourglass, className: TONE_TEXT.waiting },
  failed: { icon: XCircle, className: TONE_TEXT.failed },
  skipped: { icon: MinusCircle, className: TONE_TEXT.idle },
  pending: { icon: CircleDashed, className: TONE_TEXT.idle },
};

/** Used by the rings in the map and in the rollout panel. */
export function RingIcon({ state }: { state: PrDeployStage['state'] }) {
  const { icon: Icon, className } = RING_ICONS[state];
  return <Icon className={cn('h-3.5 w-3.5 shrink-0', className)} aria-hidden="true" />;
}

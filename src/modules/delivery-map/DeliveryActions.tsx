import { ArrowUpRight, Check, Loader2, Play, RefreshCw, Rocket, Square } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { ACTIVE_DRIVE_STATUSES, type SessionPullRequestsState } from '@/modules/delivery-map/hooks/useSessionPullRequests';
import { ROLLOUT_NEEDS_USER, type DeliveryLane } from '@/modules/delivery-map/utils/deliveryLanes';
import { cn } from '@/shared/utils';

const BUTTON_TONES = {
  primary: 'border-primary/35 bg-primary/10 text-primary hover:bg-primary/15',
  plain: 'border-border/80 bg-background text-foreground hover:bg-accent',
  danger: 'border-red-500/30 bg-red-500/10 text-red-700 hover:bg-red-500/15 dark:text-red-300',
} as const;

/** Used by the lane actions and the panel for every button that changes something. */
export function ActionButton({ tone = 'plain', busy = false, icon, children, ...props }: {
  tone?: keyof typeof BUTTON_TONES;
  busy?: boolean;
  icon?: ReactNode;
  children: ReactNode;
  disabled?: boolean;
  title?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      {...props}
      disabled={busy || props.disabled}
      className={cn(
        'inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-primary/60 disabled:opacity-50',
        BUTTON_TONES[tone],
      )}
    >
      {busy ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" /> : icon}
      <span>{children}</span>
    </button>
  );
}

/** What the lane's buttons need: a session's PRs on its own page, or one lane's drives on the project's (hooks/useProjectDelivery.ts). */
export type LaneControls = Pick<SessionPullRequestsState,
  'busyPrUrl' | 'canTrackDeployment' | 'canMarkRolloutDone' | 'canStopStuck' | 'canConfigureDrive'
  | 'checkAutoDriveNow' | 'stopAutoDrive' | 'markRolloutDone' | 'startAutoDrive' | 'updateDrive'>;

type DeliveryActionsProps = {
  lane: DeliveryLane;
  state: LaneControls;
  onOpenSession?: (sessionId: string) => void;
};

/**
 * Used by each lane and its panel: everything that moves this PR — start, stop
 * or check its drive (持续攻坚), follow its rollout (深化落实), and open the
 * background session that does the work.
 */
export default function DeliveryActions({ lane, state, onOpenSession }: DeliveryActionsProps) {
  const { t } = useTranslation();
  const { pr, drive, prState } = lane;
  const busy = state.busyPrUrl === pr.url;
  const deploy = drive?.deploy ?? null;
  const rolloutHint = t('sessionPullRequests.deploy.hint', {
    defaultValue: 'After the merge the Overseer follows the rollout (for example TIP → Canary → Prod) in a background session and runs E2E checks in each ring; it checks every 2 hours, for up to a week',
  });
  const rocket = <Rocket className="h-3 w-3" aria-hidden="true" />;
  const checkNow = (
    <ActionButton busy={busy} icon={<RefreshCw className="h-3 w-3" aria-hidden="true" />} onClick={() => { void state.checkAutoDriveNow(pr.url); }}>
      {t('sessionPullRequests.autoDrive.checkNow', { defaultValue: 'Check now' })}
    </ActionButton>
  );
  const stop = (label: string) => (
    <ActionButton
      tone="danger"
      disabled={busy}
      title={t('sessionPullRequests.autoDrive.stopHint', {
        defaultValue: 'Codey stops working on this PR, and ends Zagara\'s turn and the tasks it left running; you can start again later',
      })}
      icon={<Square className="h-2.5 w-2.5 fill-current" aria-hidden="true" />}
      onClick={() => { void state.stopAutoDrive(pr.url); }}
    >
      {label}
    </ActionButton>
  );

  let actions: ReactNode = null;
  if (prState === 'merged') {
    const markDone = deploy && deploy.status !== 'succeeded' && state.canMarkRolloutDone && (
      <ActionButton
        disabled={busy}
        title={t('sessionPullRequests.deploy.markDoneHint', {
          defaultValue: 'For example when the last regions fail for reasons of their own: counts as done and is followed no more, and the rings keep what the last check found',
        })}
        icon={<Check className="h-3 w-3" aria-hidden="true" />}
        onClick={() => { void state.markRolloutDone(pr.url); }}
      >
        {t('sessionPullRequests.deploy.markDone', { defaultValue: 'Mark as done' })}
      </ActionButton>
    );
    const stopVerifying = stop(t('sessionPullRequests.deploy.stop', { defaultValue: 'Stop overseeing' }));
    if (deploy?.status === 'tracking') {
      actions = <>{checkNow}{markDone}{stopVerifying}</>;
    } else if (state.canTrackDeployment) {
      actions = (
        <>
          <ActionButton tone="primary" busy={busy} title={rolloutHint} icon={rocket} onClick={() => { void state.startAutoDrive(pr, { trackDeployment: true }); }}>
            {deploy
              ? t('sessionPullRequests.deploy.restart', { defaultValue: 'Oversee again' })
              : t('sessionPullRequests.deploy.start', { defaultValue: 'Oversee rollout' })}
          </ActionButton>
          {markDone}
          {deploy && ROLLOUT_NEEDS_USER.has(deploy.status) && state.canStopStuck && stopVerifying}
        </>
      );
    }
  } else if (prState !== 'closed' && drive && ACTIVE_DRIVE_STATUSES.has(drive.status)) {
    actions = (
      <>
        {checkNow}
        {stop(t('sessionPullRequests.autoDrive.stop', { defaultValue: 'Lift siege' }))}
        {state.canTrackDeployment && !drive.config.trackDeployment && (
          <ActionButton
            tone="primary"
            disabled={busy}
            title={rolloutHint}
            icon={rocket}
            onClick={() => {
              // An older node takes the change only by starting the drive over.
              void (state.canConfigureDrive
                ? state.updateDrive(pr.url, { trackDeployment: true })
                : state.startAutoDrive(pr, { ...drive.config, trackDeployment: true }));
            }}
          >
            {t('sessionPullRequests.deploy.add', { defaultValue: '+ Oversee rollout' })}
          </ActionButton>
        )}
      </>
    );
  } else if (prState !== 'closed') {
    actions = (
      <>
        <ActionButton tone="primary" busy={busy} icon={<Play className="h-2.5 w-2.5 fill-current" aria-hidden="true" />} onClick={() => { void state.startAutoDrive(pr); }}>
          {drive?.status === 'error' || drive?.status === 'stopped'
            ? t('sessionPullRequests.autoDrive.resume', { defaultValue: 'Resume siege' })
            : t('sessionPullRequests.autoDrive.start', { defaultValue: 'Siege' })}
        </ActionButton>
        {state.canTrackDeployment && (
          <ActionButton tone="primary" disabled={busy} title={rolloutHint} icon={rocket} onClick={() => { void state.startAutoDrive(pr, { trackDeployment: true }); }}>
            {t('sessionPullRequests.autoDrive.startWithDeploy', { defaultValue: 'Siege & oversee' })}
          </ActionButton>
        )}
        {drive?.status === 'error' && stop(t('sessionPullRequests.autoDrive.stop', { defaultValue: 'Lift siege' }))}
      </>
    );
  }

  const workerSessionId = drive?.workerSessionId ?? null;
  if (!actions && !(onOpenSession && workerSessionId)) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {actions}
      {onOpenSession && workerSessionId && (
        <button
          type="button"
          onClick={() => onOpenSession(workerSessionId)}
          title={t('sessionPullRequests.autoDrive.openWorkerHint', {
            defaultValue: 'Zagara\'s fixing and the Overseer\'s rollout checks happen in this background session; open it to see everything they did',
          })}
          className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-xs font-medium text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/60"
        >
          {drive?.workerBusy
            ? <Loader2 className="h-3 w-3 animate-spin text-primary" aria-hidden="true" />
            : <ArrowUpRight className="h-3 w-3" aria-hidden="true" />}
          <span>
            {drive?.workerBusy
              ? t('sessionPullRequests.autoDrive.workerBusy', { defaultValue: 'Working in background' })
              : t('sessionPullRequests.autoDrive.openWorker', { defaultValue: 'Background session' })}
          </span>
        </button>
      )}
    </div>
  );
}

import { ACTIVE_DRIVE_STATUSES, isDriveActive, normalizePrUrlKey } from '@/modules/delivery-map/hooks/useSessionPullRequests';
import type { AutoAdvanceState } from '@/modules/delivery-map/hooks/useAutoAdvance';
import type { PrAutoDriveState, PrDeployStatus, PullRequestLiveStatus, SessionPullRequest } from '@/shared/types';

/** The steps a PR goes through, in order; checks, discussion and review run side by side and all have to pass before the merge. */
export type DeliveryStepId = 'submit' | 'checks' | 'discussion' | 'review' | 'merge' | 'rollout';

/** How a step looks: passed, moving, waiting on someone, stuck, or not reached. */
export type DeliveryTone = 'done' | 'active' | 'waiting' | 'failed' | 'idle';

export type DeliveryStep = {
  id: DeliveryStepId;
  tone: DeliveryTone;
  /** Names the step's text, `deliveryMap.state.<id>.<state>`. */
  state: string;
  /** What the text counts: failed checks, open threads, rings done, conditions unmet. */
  count: number;
  total: number;
  /** The drive's background session is on this step now. */
  working: boolean;
};

/** Why a lane stops until the user acts, named by `deliveryMap.need.<kind>`; `text` is the drive's own word on it. */
export type DeliveryNeed = {
  step: DeliveryStepId;
  kind: 'driveStopped' | 'rollout' | 'conflict' | 'checks' | 'discussion' | 'changesRequested' | 'merge';
  text?: string;
};

export type DeliveryPhase = 'needsYou' | 'active' | 'waiting' | 'done' | 'closed';

export type DeliveryLane = {
  key: string;
  pr: SessionPullRequest;
  drive: PrAutoDriveState | null;
  status: PullRequestLiveStatus | null;
  prState: 'open' | 'draft' | 'merged' | 'closed' | 'unknown';
  steps: Record<DeliveryStepId, DeliveryStep>;
  phase: DeliveryPhase;
  need: DeliveryNeed | null;
  /** 自动推进 will start on this PR once its session stops (`pending`), or could not. */
  advance: { state: 'pending' | 'failed'; detail?: string } | null;
};

export const DELIVERY_STEPS: readonly DeliveryStepId[] = ['submit', 'checks', 'discussion', 'review', 'merge', 'rollout'];

const CHANGES_REQUESTED = new Set(['changes_requested', 'reviewer_rejected']);
const APPROVED = new Set(['approved', 'approved_with_suggestions']);
const RINGS_DONE = new Set(['deployed', 'succeeded', 'skipped']);
const ROLLOUT_TONES: Record<PrDeployStatus, DeliveryTone> = {
  tracking: 'active', succeeded: 'done', failed: 'failed', needs_human: 'waiting', stopped: 'idle', error: 'failed',
};
/** A rollout that ended without reaching every ring by itself. */
export const ROLLOUT_NEEDS_USER = new Set<PrDeployStatus>(['failed', 'needs_human', 'error']);

function driveStatus(drive: PrAutoDriveState | null): PullRequestLiveStatus | null {
  const summary = drive?.lastSummary;
  if (!summary) return null;
  const { prState, isDraft, hasConflicts, ciPending, ciFailed, ciPassed, unresolvedComments, approvalSatisfied, autoMergeEnabled } = summary;
  return { state: prState, isDraft, hasConflicts, ciPending, ciFailed, ciPassed, unresolvedComments, approvalSatisfied, autoMergeEnabled };
}

const step = (id: DeliveryStepId, tone: DeliveryTone, state: string, count = 0, total = 0): DeliveryStep =>
  ({ id, tone, state, count, total, working: false });

function checksStep(status: PullRequestLiveStatus | null): DeliveryStep {
  if (!status) return step('checks', 'idle', 'unknown');
  const total = status.ciFailed + status.ciPending + status.ciPassed;
  if (status.ciFailed > 0) return step('checks', 'failed', 'failed', status.ciFailed, total);
  if (status.ciPending > 0) return step('checks', 'active', 'running', status.ciPassed, total);
  return status.ciPassed > 0 ? step('checks', 'done', 'passed', status.ciPassed, total) : step('checks', 'done', 'none');
}

function discussionStep(status: PullRequestLiveStatus | null): DeliveryStep {
  if (!status) return step('discussion', 'idle', 'unknown');
  if (status.hasConflicts) return step('discussion', 'failed', 'conflict', status.unresolvedComments);
  if (status.unresolvedComments > 0) return step('discussion', 'waiting', 'open', status.unresolvedComments);
  return step('discussion', 'done', 'clear');
}

function reviewStep(status: PullRequestLiveStatus | null, isDraft: boolean): DeliveryStep {
  if (!status) return step('review', 'idle', 'unknown');
  const detail = status.approvalDetail?.toLowerCase() ?? '';
  if (CHANGES_REQUESTED.has(detail)) return step('review', 'failed', 'changesRequested');
  if (status.approvalSatisfied) return step('review', 'done', APPROVED.has(detail) ? 'approved' : 'notRequired');
  return isDraft ? step('review', 'idle', 'draft') : step('review', 'waiting', 'pending');
}

function rolloutStep(drive: PrAutoDriveState | null, prState: DeliveryLane['prState']): DeliveryStep {
  const deploy = drive?.deploy ?? null;
  if (deploy) {
    const stages = deploy.report?.stages ?? [];
    return step('rollout', ROLLOUT_TONES[deploy.status], deploy.markedDoneAt ? 'marked_done' : deploy.status, stages.filter((stage) => RINGS_DONE.has(stage.state)).length, stages.length);
  }
  if (prState === 'closed') return step('rollout', 'idle', 'closed');
  return step('rollout', 'idle', drive?.config.trackDeployment && ACTIVE_DRIVE_STATUSES.has(drive.status) ? 'planned' : 'off');
}

/** Marks what the drive's background session works on: whatever blocks the merge, or the rollout. */
function markWorking(steps: DeliveryLane['steps'], drive: PrAutoDriveState | null, prState: DeliveryLane['prState']): void {
  if (!drive || (drive.status !== 'driving' && !drive.workerBusy)) return;
  if (prState === 'merged') {
    if (drive.deploy?.status === 'tracking') steps.rollout.working = true;
    return;
  }
  const blocked = (['checks', 'discussion'] as const).filter((id) => ['failed', 'waiting'].includes(steps[id].tone));
  for (const id of blocked.length > 0 ? blocked : ['submit' as const]) steps[id].working = true;
}

function findNeed(lane: Omit<DeliveryLane, 'need' | 'phase'>): DeliveryNeed | null {
  const { drive, prState, steps, advance } = lane;
  if (drive?.deploy && ROLLOUT_NEEDS_USER.has(drive.deploy.status)) {
    return { step: 'rollout', kind: 'rollout', text: drive.deploy.report?.summary ?? drive.lastError ?? undefined };
  }
  if (prState === 'merged' || prState === 'closed') return null;
  const blocked = steps.discussion.state === 'conflict' ? 'conflict' as const
    : steps.checks.tone === 'failed' ? 'checks' as const
      : steps.discussion.tone === 'waiting' ? 'discussion' as const
        : steps.review.tone === 'failed' ? 'changesRequested' as const
          : null;
  const at: DeliveryStepId = blocked === 'conflict' ? 'discussion' : blocked === 'changesRequested' ? 'review' : blocked ?? 'submit';
  if (drive?.status === 'error') return { step: at, kind: 'driveStopped', text: drive.lastError ?? undefined };
  // A running drive fixes what blocks the PR, and one that is about to start will.
  const handled = Boolean(drive && ACTIVE_DRIVE_STATUSES.has(drive.status)) || advance?.state === 'pending';
  if (blocked && !handled) return { step: at, kind: blocked };
  return steps.merge.state === 'ready' && advance?.state !== 'pending' ? { step: 'merge', kind: 'merge' } : null;
}

function phaseOf(lane: Omit<DeliveryLane, 'phase'>): DeliveryPhase {
  if (lane.need) return 'needsYou';
  if (lane.prState === 'closed') return 'closed';
  if (lane.prState === 'merged') return lane.drive?.deploy?.status === 'tracking' ? 'active' : 'done';
  // Everything else passed: only a reviewer can move it.
  if (lane.steps.review.state === 'pending' && lane.steps.checks.tone === 'done' && lane.steps.discussion.tone === 'done') return 'waiting';
  return (lane.drive && isDriveActive(lane.drive)) || lane.advance?.state === 'pending' || lane.steps.checks.tone === 'active' ? 'active' : 'waiting';
}

/**
 * What the delivery map draws for each PR: the state of every step, whether
 * the background session is on it, and what waits for the user. Pure, from the
 * PRs, their drives and what the Portal says about 自动推进. The Portal's
 * project page follows the same rules in plain JavaScript (codey's
 * public/workbench-delivery-model.js): change both together.
 */
export function buildDeliveryLanes(
  pullRequests: SessionPullRequest[],
  drives: PrAutoDriveState[],
  autoAdvance: Pick<AutoAdvanceState, 'goal' | 'since' | 'projectSince' | 'pending'> | null = null,
): DeliveryLane[] {
  const driveByKey = new Map(drives.map((drive) => [normalizePrUrlKey(drive.prUrl), drive]));
  return pullRequests.map((pr) => {
    const key = normalizePrUrlKey(pr.url);
    const drive = driveByKey.get(key) ?? null;
    const status = pr.status ?? driveStatus(drive);
    const isDraft = status ? status.isDraft : Boolean(pr.isDraft);
    const settled = status?.state === 'merged' || status?.state === 'closed' ? status.state
      : drive?.status === 'merged' || drive?.status === 'closed' ? drive.status : null;
    const prState: DeliveryLane['prState'] = settled ?? (isDraft ? 'draft' : status?.state === 'open' ? 'open' : 'unknown');

    let steps: DeliveryLane['steps'];
    if (settled) {
      // The platform keeps no checks to act on once a PR is settled.
      const [tone, state] = settled === 'merged' ? ['done', 'settled'] as const : ['idle', 'closed'] as const;
      steps = {
        submit: step('submit', tone, settled === 'merged' ? 'open' : 'closed'),
        checks: step('checks', tone, state),
        discussion: step('discussion', tone, state),
        review: step('review', tone, state),
        merge: step('merge', tone, settled),
        rollout: rolloutStep(drive, prState),
      };
    } else {
      const live = status?.state === 'open' ? status : null;
      const checks = checksStep(live);
      const discussion = discussionStep(live);
      const review = reviewStep(live, isDraft);
      const unmet = [checks, discussion, review].filter((entry) => entry.tone !== 'done').length;
      const merges = Boolean(drive && ACTIVE_DRIVE_STATUSES.has(drive.status) && drive.config.autoMerge);
      const merge = !live ? step('merge', 'idle', 'unknown')
        : isDraft ? step('merge', 'idle', 'draft')
          : live.autoMergeEnabled ? step('merge', 'active', 'auto', unmet)
            : unmet > 0 ? step('merge', 'idle', merges ? 'planned' : 'blocked', unmet)
              : merges ? step('merge', 'active', 'merging') : step('merge', 'waiting', 'ready');
      steps = {
        submit: step('submit', prState === 'unknown' ? 'idle' : isDraft ? 'waiting' : 'done', prState === 'unknown' ? 'unknown' : isDraft ? 'draft' : 'open'),
        checks, discussion, review, merge,
        rollout: rolloutStep(drive, prState),
      };
    }
    markWorking(steps, drive, prState);

    // Once a drive exists it speaks for itself.
    const reported = drive || settled ? null : autoAdvance?.pending.get(key) ?? null;
    const created = pr.source === 'linked' ? Number.NaN : Date.parse(pr.createdAt ?? '');
    const covered = [autoAdvance?.goal !== 'off' ? autoAdvance?.since : null, autoAdvance?.projectSince]
      .some((since) => Boolean(since) && created >= Date.parse(since!));
    const advance: DeliveryLane['advance'] = reported ?? (!drive && !settled && covered ? { state: 'pending' } : null);

    const partial = { key, pr, drive, status, prState, steps, advance };
    const need = findNeed(partial);
    return { ...partial, need, phase: phaseOf({ ...partial, need }) };
  });
}

/** A rollout that got stuck leaves the project page this long after its last report: nothing moves it by then. */
const STUCK_ROLLOUT_MS = 14 * 86_400_000;

/** Whether a PR is still on its way: open, driven, or merged with a rollout that is followed or stuck. */
export function isInProgress({ prState, drive, advance }: DeliveryLane, now = Date.now()): boolean {
  if (prState === 'open' || prState === 'draft') return true;
  if (prState === 'unknown') return Boolean(drive && ACTIVE_DRIVE_STATUSES.has(drive.status)) || advance?.state === 'pending';
  const deploy = drive?.deploy ?? null;
  if (prState === 'closed' || !deploy) return false;
  if (deploy.status === 'tracking') return true;
  return ROLLOUT_NEEDS_USER.has(deploy.status) && now - (Date.parse(deploy.report?.reportedAt || deploy.endsAt || '') || 0) < STUCK_ROLLOUT_MS;
}

/** Whether there is something to stop: a drive or rollout at work, or one that got stuck and waits for the user. */
export function canStopDrive({ status, deploy }: PrAutoDriveState): boolean {
  return ACTIVE_DRIVE_STATUSES.has(status) || status === 'error' || deploy?.status === 'tracking' || Boolean(deploy && ROLLOUT_NEEDS_USER.has(deploy.status));
}

/** Whether the user can say its rollout is done, although not every ring is. */
export function canMarkDriveDone({ deploy }: PrAutoDriveState): boolean {
  return Boolean(deploy) && deploy!.status !== 'succeeded';
}

/** How many lanes are in each phase, for the map's headline and its tab. */
export function countPhases(lanes: DeliveryLane[]): Record<DeliveryPhase, number> {
  const counts: Record<DeliveryPhase, number> = { needsYou: 0, active: 0, waiting: 0, done: 0, closed: 0 };
  for (const lane of lanes) counts[lane.phase] += 1;
  return counts;
}

const PHASE_ORDER: readonly DeliveryPhase[] = ['needsYou', 'active', 'waiting', 'done', 'closed'];

/** Lanes that need the user first, finished ones last; otherwise newest first. */
export function orderLanes(lanes: DeliveryLane[]): DeliveryLane[] {
  const created = (lane: DeliveryLane) => Date.parse(lane.pr.createdAt ?? '') || 0;
  return [...lanes].sort((a, b) => PHASE_ORDER.indexOf(a.phase) - PHASE_ORDER.indexOf(b.phase) || created(b) - created(a));
}

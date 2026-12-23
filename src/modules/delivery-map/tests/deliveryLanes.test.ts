import assert from 'node:assert/strict';

import { test } from 'vitest';

import { buildDeliveryLanes, countPhases, orderLanes, type DeliveryLane } from '@/modules/delivery-map/utils/deliveryLanes';
import type { PrAutoDriveState, PullRequestLiveStatus, SessionPullRequest } from '@/shared/types';

const status = (overrides: Partial<PullRequestLiveStatus> = {}): PullRequestLiveStatus => ({
  state: 'open', isDraft: false, hasConflicts: false, ciPending: 0, ciFailed: 0, ciPassed: 3, unresolvedComments: 0,
  approvalSatisfied: true, autoMergeEnabled: false, ...overrides,
});
const pr = (number: number, overrides: Partial<SessionPullRequest> = {}): SessionPullRequest => ({
  url: `https://github.com/acme/app/pull/${number}`, platform: 'github', number, createdAt: '2026-12-22T09:00:00Z', status: status(), ...overrides,
});
const drive = (number: number, overrides: Partial<PrAutoDriveState> = {}): PrAutoDriveState => ({
  id: `d${number}`, sessionId: 's', prUrl: `https://github.com/acme/app/pull/${number}`, platform: 'github', prNumber: number, status: 'watching',
  config: { fixCi: true, addressComments: true, resolveConflicts: true, autoMerge: true, trackDeployment: false, requestReview: true },
  wakeups: 0, maxWakeups: 10, lastCheckedAt: null, lastWakeupAt: null, lastSummary: null, lastError: null, workerSessionId: null, workerBusy: false,
  deploy: null, reviewRequest: null, createdAt: '', updatedAt: '', ...overrides,
});
const deploy = (overrides: Partial<NonNullable<PrAutoDriveState['deploy']>> = {}): NonNullable<PrAutoDriveState['deploy']> => ({
  status: 'tracking', mergeCommitSha: null, startedAt: null, endsAt: null, nextCheckAt: null, checks: 1,
  report: {
    state: 'tracking', reportedAt: '', summary: 'Canary needs an approval.',
    stages: [{ name: 'TIP', state: 'succeeded' }, { name: 'Canary', state: 'blocked' }, { name: 'Gov', state: 'skipped' }],
  },
  ...overrides,
});
const only = (pullRequest: SessionPullRequest, drives: PrAutoDriveState[] = [], auto?: Parameters<typeof buildDeliveryLanes>[2]): DeliveryLane =>
  buildDeliveryLanes([pullRequest], drives, auto)[0]!;
const states = (lane: DeliveryLane) => Object.fromEntries(Object.entries(lane.steps).map(([id, step]) => [id, step.state]));

test('checks, discussion and review stand side by side, and the merge counts what is left of them', () => {
  const lane = only(pr(1, { status: status({ ciFailed: 1, ciPending: 1, unresolvedComments: 2, approvalSatisfied: false }) }));
  assert.deepEqual(states(lane), { submit: 'open', checks: 'failed', discussion: 'open', review: 'pending', merge: 'blocked', rollout: 'off' });
  assert.deepEqual([lane.steps.checks.count, lane.steps.checks.total, lane.steps.discussion.count, lane.steps.merge.count], [1, 5, 2, 3]);
  assert.deepEqual([lane.need, lane.phase], [{ step: 'checks', kind: 'checks' }, 'needsYou']);

  // A conflict comes before everything else: nothing can be judged until it is gone.
  assert.deepEqual(only(pr(1, { status: status({ hasConflicts: true, ciFailed: 1 }) })).need, { step: 'discussion', kind: 'conflict' });
});

test('a running drive takes what blocks the PR off the user, and shows where its session works', () => {
  const blocked = pr(1, { status: status({ ciFailed: 1, approvalSatisfied: false }) });
  const driving = only(blocked, [drive(1, { status: 'driving' })]);
  assert.equal(driving.need, null);
  assert.equal(driving.phase, 'active');
  assert.deepEqual([driving.steps.checks.working, driving.steps.discussion.working, driving.steps.review.working], [true, false, false]);
  assert.equal(driving.steps.merge.state, 'planned');

  const stopped = only(blocked, [drive(1, { status: 'error', lastError: 'Reached max rounds.' })]);
  assert.deepEqual(stopped.need, { step: 'checks', kind: 'driveStopped', text: 'Reached max rounds.' });
  assert.deepEqual(only(blocked, [drive(1, { status: 'stopped' })]).need, { step: 'checks', kind: 'checks' });
});

test('waiting for a reviewer is not the user’s turn; a PR that passed everything is, unless something merges it', () => {
  const review = only(pr(1, { status: status({ approvalSatisfied: false, approvalDetail: 'REVIEW_REQUIRED' }) }));
  assert.deepEqual([review.need, review.phase], [null, 'waiting']);
  assert.deepEqual(only(pr(1)).need, { step: 'merge', kind: 'merge' });
  assert.equal(only(pr(1), [drive(1)]).steps.merge.state, 'merging');
  assert.equal(only(pr(1, { status: status({ autoMergeEnabled: true }) })).need, null);
  assert.deepEqual(only(pr(1), [drive(1, { config: { ...drive(1).config, autoMerge: false } })]).need, { step: 'merge', kind: 'merge' });
  // A draft is not ready, however green.
  const draft = only(pr(1, { status: status({ isDraft: true, approvalSatisfied: false }) }));
  assert.deepEqual([draft.steps.submit.state, draft.steps.merge.state, draft.steps.review.state, draft.need], ['draft', 'draft', 'draft', null]);
});

test('after the merge only the rollout counts, and it asks for the user when it cannot go on', () => {
  const merged = pr(1, { status: status({ state: 'merged' }) });
  assert.deepEqual(states(only(merged)), { submit: 'open', checks: 'settled', discussion: 'settled', review: 'settled', merge: 'merged', rollout: 'off' });
  assert.equal(only(merged).phase, 'done');
  const tracking = only(merged, [drive(1, { status: 'merged', deploy: deploy(), workerBusy: true })]);
  assert.deepEqual([tracking.phase, tracking.steps.rollout.count, tracking.steps.rollout.total, tracking.steps.rollout.working], ['active', 2, 3, true]);
  const stuck = only(merged, [drive(1, { status: 'merged', deploy: deploy({ status: 'needs_human' }) })]);
  assert.deepEqual([stuck.phase, stuck.need], ['needsYou', { step: 'rollout', kind: 'rollout', text: 'Canary needs an approval.' }]);
  assert.equal(only(pr(1, { status: undefined }), [drive(1, { status: 'merged' })]).prState, 'merged');
  assert.equal(only(pr(1, { status: status({ state: 'closed' }) })).phase, 'closed');
});

test('自动推进 covers PRs the session created since it was turned on, and those it gave up on are the user’s again', () => {
  const since = '2026-12-22T08:00:00Z';
  const failing = { status: status({ ciFailed: 1 }) };
  const auto = { goal: 'merge' as const, since, projectSince: null, pending: new Map() };
  assert.deepEqual(only(pr(1, failing), [], auto).advance, { state: 'pending' });
  assert.equal(only(pr(1), [], auto).need, null);
  assert.equal(only(pr(1, failing), [], auto).need, null);
  assert.equal(only(pr(1, { ...failing, createdAt: '2026-12-22T07:00:00Z' }), [], auto).advance, null);
  assert.equal(only(pr(1, { ...failing, source: 'linked' }), [], auto).advance, null);
  assert.equal(only(pr(1, failing), [], { ...auto, goal: 'off', since: null }).advance, null);
  assert.deepEqual(only(pr(1, failing), [], { ...auto, goal: 'off', since: null, projectSince: since }).advance, { state: 'pending' });
  assert.equal(only(pr(1, failing), [drive(1)], auto).advance, null, 'a drive speaks for itself');

  const gaveUp = only(pr(1, failing), [], { ...auto, pending: new Map([['https://github.com/acme/app/pull/1', { state: 'failed' as const, detail: 'too old' }]]) });
  assert.deepEqual([gaveUp.advance, gaveUp.need], [{ state: 'failed', detail: 'too old' }, { step: 'checks', kind: 'checks' }]);
});

test('says it is still reading a PR whose status is not known yet, and lists what needs the user first', () => {
  const unknown = only(pr(1, { status: undefined }));
  assert.deepEqual(states(unknown), { submit: 'unknown', checks: 'unknown', discussion: 'unknown', review: 'unknown', merge: 'unknown', rollout: 'off' });
  assert.equal(unknown.need, null);
  const lanes = orderLanes(buildDeliveryLanes([
    pr(1, { status: status({ state: 'merged' }) }), pr(2, { status: status({ approvalSatisfied: false }) }),
    pr(3, { status: status({ ciFailed: 1 }), createdAt: '2026-12-22T08:00:00Z' }), pr(4, { status: status({ ciFailed: 1 }) }),
  ], []));
  assert.deepEqual(lanes.map((lane) => lane.pr.number), [4, 3, 2, 1]);
  assert.deepEqual(countPhases(lanes), { needsYou: 2, active: 0, waiting: 1, done: 1, closed: 0 });
});

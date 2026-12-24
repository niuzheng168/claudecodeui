import assert from 'node:assert/strict';

import { test } from 'vitest';

import { normalizePrUrlKey } from '@/modules/delivery-map/hooks/useSessionPullRequests';
import { buildDeliveryLanes } from '@/modules/delivery-map/utils/deliveryLanes';
import { lanesOf, plansOf, readDeliveryPlans, shownStep, workedOn } from '@/modules/delivery-map/utils/deliveryPlans';
import type { PullRequestLiveStatus, SessionPullRequest } from '@/shared/types';

const status = (overrides: Partial<PullRequestLiveStatus> = {}): PullRequestLiveStatus => ({
  state: 'open', isDraft: false, hasConflicts: false, ciPending: 0, ciFailed: 0, ciPassed: 3, unresolvedComments: 0, approvalSatisfied: false, autoMergeEnabled: false, ...overrides,
});
const pull = (number: number, overrides: Partial<SessionPullRequest> = {}): SessionPullRequest => ({
  url: `https://github.com/acme/app/pull/${number}`, platform: 'github', number, title: `PR ${number}`, status: status(), ...overrides,
});
const item = (id: number, overrides: Record<string, unknown> = {}) => ({
  id, title: `Item ${id}`, url: `https://dev.azure.com/contoso/P/_workitems/edit/${id}`, status: 'active', type: 'Task', state: 'Active', assignedTo: '', group: false, after: [], pullRequests: [], ...overrides,
});
const plan = (overrides: Record<string, unknown> = {}) => ({
  organization: 'contoso', truncated: false, counts: { total: 1, done: 0, ready: 0 }, root: item(1), nodes: [item(2)], outside: [],
  layout: { width: 260, height: 94, boxes: [{ id: 2, x: 12, y: 12, width: 236, height: 70 }], edges: [] }, ...overrides,
});

test('takes a Portal that has no plans apart from one that has none to show', () => {
  assert.equal(readDeliveryPlans(null), null);
  assert.equal(readDeliveryPlans('<!doctype html>'), null);
  assert.deepEqual(readDeliveryPlans({ plans: [] }), { projectId: '', plans: [], listed: new Map() });
});

test('leaves out what could not be drawn or opened', () => {
  const read = readDeliveryPlans({
    plans: [
      plan({
        nodes: [item(2, { after: [3, 'x'], pullRequests: ['https://github.com/acme/app/pull/1', 'javascript:alert(1)'] }), item(3, { url: 'javascript:alert(1)' }), item(4, { status: 'odd' })],
        layout: { width: 500, height: 94, boxes: [{ id: 2, x: 12, y: 12, width: 236, height: 70 }, { id: 3, x: 0, y: 0, width: 1, height: 1 }, { id: 2, x: 'left', y: 0, width: 1, height: 1 }], edges: [] },
      }),
      plan({ root: item(5), layout: null }), plan({ root: null }), 'plan',
    ],
    pullRequests: [{ url: 'javascript:alert(1)', number: 1 }, { url: 'https://github.com/acme/app/pull/9' }],
  })!;
  assert.deepEqual(read.plans.map((entry) => entry.key), ['contoso/1']);
  assert.deepEqual(read.plans[0]!.nodes.map(({ id, after, pullRequests }) => ({ id, after, pullRequests })), [{ id: 2, after: [3], pullRequests: ['https://github.com/acme/app/pull/1'] }]);
  assert.deepEqual(read.plans[0]!.layout.boxes, [{ id: 2, x: 12, y: 12, width: 236, height: 70 }]);
  assert.equal(read.listed.size, 0);
});

test('a plan being carried out says what its items do until their PR says more', () => {
  const run = {
    id: 'r-1', status: 'running', counts: { total: 3, working: 1, needsUser: 'x' }, problem: '主节点离线',
    steps: [
      { id: 2, step: 'working', session: { nodeId: 'n-a', sessionId: 's-1' } }, { id: 3, step: 'waiting', waitsFor: [2, 'x'] },
      { id: 4, step: 'needs_user', needsUser: true, detail: '选哪个？', actions: ['confirm', 'explode'] }, { step: 'working' }, 'step',
    ],
  };
  const read = readDeliveryPlans({ projectId: 'p-1', plans: [plan({ run }), plan({ root: item(5), run: { ...run, status: 'odd' } }), plan({ root: item(6), run: { ...run, status: 'stopped' } })] })!;
  assert.equal(read.projectId, 'p-1');
  const [going, odd, stopped] = read.plans;
  assert.deepEqual(going!.run!.counts, { total: 3, done: 0, working: 1, pullRequests: 0, queued: 0, waiting: 0, needsUser: 0 });
  assert.deepEqual([going!.run!.steps.size, going!.run!.problem, going!.run!.steps.get(4)!.actions, going!.run!.steps.get(3)!.waitsFor], [3, '主节点离线', ['confirm'], [2]]);
  assert.equal(odd!.run, null);
  assert.deepEqual([shownStep(going!, 2, false)?.step, shownStep(going!, 2, true), shownStep(going!, 3, false), shownStep(going!, 4, true)?.step], ['working', null, null, 'needs_user']);
  assert.equal(shownStep(stopped!, 2, false), null);
  // A session the run opened works on the plan before it has a PR.
  assert.deepEqual(plansOf(read.plans, new Set(), 's-1').map((entry) => entry.key), ['contoso/1', 'contoso/6']);
});

test('what came onto a plan during its run says who brought it, and what waits for the user is never kept quiet', () => {
  const run = {
    id: 'r-1', status: 'running', counts: {},
    steps: [
      { id: 2, step: 'working', added: { by: 'Cloud worker', why: 'Found while doing #3', source: 3, needed: true } }, { id: 3, step: 'pr' },
      { id: 4, step: 'pr', needsUser: true, detail: 'PR #7 等批准已经 2 小时', actions: [] }, { id: 5, step: 'new_item', needsUser: true, actions: ['exclude', 'include'] },
    ],
  };
  const read = readDeliveryPlans({ plans: [plan({ run })] })!.plans[0]!;
  assert.deepEqual([...read.run!.steps.values()].map((step) => step.added), [{ by: 'Cloud worker', why: 'Found while doing #3', source: 3, needed: true }, null, null, null]);
  assert.deepEqual(read.run!.steps.get(5)!.actions, ['include', 'exclude']);
  assert.deepEqual([shownStep(read, 3, false), shownStep(read, 4, true)?.step, shownStep(read, 5, false)?.step], [null, 'pr', 'new_item']);
});

test('a PR of another session follows the same rules as one of this session', () => {
  const read = readDeliveryPlans({
    plans: [],
    pullRequests: [
      {
        ...pull(7, { status: status({ state: 'merged' }) }), sessions: [{ nodeId: 'n-other', sessionId: 'creator', role: 'created' }],
        drives: [{
          nodeId: 'n-other', sessionId: 'driver', status: 'merged', workerSessionId: 'worker',
          progress: { wakeups: 1, maxWakeups: 5, deploy: { status: 'tracking', checks: 2, nextCheckAt: '2026-12-22T13:00:00Z', stages: [{ name: 'TIP', state: 'deployed' }, { name: 'Prod', state: 'pending' }] } },
        }],
      },
      { ...pull(8, { status: status({ ciFailed: 1 }) }), sessions: [{ nodeId: 'n-other', sessionId: 'hidden', role: 'worker' }, { nodeId: 'n-other', sessionId: 'creator', role: 'created' }] },
      { ...pull(9), status: undefined },
    ],
  })!;
  const merged = read.listed.get(normalizePrUrlKey(pull(7).url))!;
  assert.deepEqual(merged.session, { nodeId: 'n-other', sessionId: 'driver' });
  assert.deepEqual([merged.lane.phase, merged.lane.steps.rollout.tone, merged.lane.steps.rollout.count, merged.lane.steps.rollout.total], ['active', 'active', 1, 2]);
  const failed = read.listed.get(normalizePrUrlKey(pull(8).url))!;
  assert.deepEqual([failed.session?.sessionId, failed.lane.phase, failed.lane.need?.kind], ['creator', 'needsYou', 'checks']);
  const unknown = read.listed.get(normalizePrUrlKey(pull(9).url))!;
  assert.deepEqual([unknown.session, unknown.lane.prState], [null, 'unknown']);
});

test('an item shows this session\'s PRs first, and only plans that have one are its work', () => {
  const lanes = buildDeliveryLanes([pull(1), pull(2, { status: status({ ciFailed: 2 }) })], []);
  const own = new Map(lanes.map((lane) => [lane.key, lane]));
  const read = readDeliveryPlans({
    plans: [
      plan({ nodes: [item(2, { pullRequests: [pull(3).url, pull(1).url, `${pull(2).url}/`, pull(4).url] })] }),
      plan({ root: item(6, { pullRequests: [pull(1).url] }), nodes: [] }),
      plan({ root: item(7), nodes: [item(8, { pullRequests: [pull(3).url] })] }),
    ],
    pullRequests: [{ ...pull(3), sessions: [{ nodeId: 'n-other', sessionId: 'creator', role: 'created' }, { nodeId: 'n-other', sessionId: 'worker', role: 'worker' }] }],
  })!;
  assert.deepEqual(plansOf(read.plans, workedOn('mine', own, read.listed)).map((entry) => entry.key), ['contoso/1', 'contoso/6']);
  // A drive's background session has no PR of its own, but works on one.
  assert.deepEqual(plansOf(read.plans, workedOn('worker', new Map(), read.listed)).map((entry) => entry.key), ['contoso/1', 'contoso/7']);
  assert.deepEqual(plansOf(read.plans, workedOn('elsewhere', new Map(), read.listed)), []);
  // The session that made a plan has it from the start.
  assert.deepEqual(plansOf(read.plans, new Set(), 'planner', ['contoso/7', 'contoso/70']).map((entry) => entry.key), ['contoso/7']);
  // #2 has failed checks; #4 is of no session at all.
  assert.deepEqual(lanesOf(read.plans[0]!.nodes[0]!, own, read.listed).map((lane) => lane.pr.number), [2, 1, 3]);
});

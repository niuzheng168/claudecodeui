import assert from 'node:assert/strict';

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import type { AppTab, Project, ProjectSession, ServerEvent } from '@/shared/types';

type WsListener = (event: ServerEvent) => void;

const wsListeners = new Set<WsListener>();
const sessionPullRequestsMock = vi.fn();
const startPrAutoDriveMock = vi.fn();
const stopPrAutoDriveMock = vi.fn();
const markPrRolloutDoneMock = vi.fn();
const checkPrAutoDriveMock = vi.fn();
const linkPullRequestsMock = vi.fn();
const unlinkPullRequestMock = vi.fn();
const updateDriveMock = vi.fn();
const detailMock = vi.fn();
const autoAdvanceGetMock = vi.fn();
const autoAdvanceSetMock = vi.fn();
const deliveryPlansMock = vi.fn();
const planRunsMock = { options: vi.fn(), machine: vi.fn(), startDraft: vi.fn(), readDraft: vi.fn(), save: vi.fn(), stop: vi.fn(), act: vi.fn() };
const reviewChatMock = vi.fn();
const setReviewChatMock = vi.fn();
const wsContextValue = {
  ws: null,
  isConnected: true,
  connectionPhase: 'connected',
  sendMessage: () => undefined,
  subscribe: (listener: WsListener) => {
    wsListeners.add(listener);
    return () => {
      wsListeners.delete(listener);
    };
  },
};

vi.mock('@/modules/plugins', () => ({
  usePlugins: () => ({ plugins: [] }),
  PluginIcon: () => null,
}));

vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => wsContextValue,
}));

// The background-work menu beside the map's tab reads which sessions are busy.
vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useProcessingSessions: () => new Map(),
}));

vi.mock('@/shared/api', () => ({
  api: {
    autoAdvance: {
      get: (...args: unknown[]) => autoAdvanceGetMock(...args),
      set: (...args: unknown[]) => autoAdvanceSetMock(...args),
    },
    deliveryPlans: (...args: unknown[]) => deliveryPlansMock(...args),
    get planRuns() { return planRunsMock; },
    providers: {
      sessionPullRequests: (...args: unknown[]) => sessionPullRequestsMock(...args),
      startPrAutoDrive: (...args: unknown[]) => startPrAutoDriveMock(...args),
      stopPrAutoDrive: (...args: unknown[]) => stopPrAutoDriveMock(...args),
      markPrRolloutDone: (...args: unknown[]) => markPrRolloutDoneMock(...args),
      checkPrAutoDrive: (...args: unknown[]) => checkPrAutoDriveMock(...args),
      linkSessionPullRequests: (...args: unknown[]) => linkPullRequestsMock(...args),
      unlinkSessionPullRequest: (...args: unknown[]) => unlinkPullRequestMock(...args),
      updatePrAutoDrive: (...args: unknown[]) => updateDriveMock(...args),
      pullRequestDetail: (...args: unknown[]) => detailMock(...args),
      prReviewChat: (...args: unknown[]) => reviewChatMock(...args),
      setPrReviewChat: (...args: unknown[]) => setReviewChatMock(...args),
      clearPrReviewChat: async () => new Response(JSON.stringify({ success: true, data: { chat: null } }), { status: 200 }),
      sessionChildren: async () => new Response(JSON.stringify({ success: true, data: { sessions: [] } }), { status: 200 }),
    },
  },
}));

const { default: WorkspaceHeader } = await import('@/modules/project-workspace/WorkspaceHeader');
const { DeliveryMap, PlanRunNotice, useSessionPullRequests } = await import('@/modules/delivery-map');

const PROJECT: Project = {
  projectId: 'project-1',
  path: '/repo',
  fullPath: '/repo',
  displayName: 'repo',
  isStarred: false,
  sessions: [],
  sessionMeta: { hasMore: false, total: 0 },
};

const SESSION: ProjectSession = {
  id: 'session-pr-1',
  summary: 'Ship PR feature',
  __provider: 'claude',
  __projectId: 'project-1',
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** The header and the map as WorkspaceMain wires them, without the chat and files beside them. */
function Workspace({ session, onOpenSession }: { session: ProjectSession | null; onOpenSession?: (sessionId: string) => void }) {
  const [activeTab, setActiveTab] = useState<AppTab>('chat');
  const pullRequests = useSessionPullRequests(session?.id ?? null);
  return (
    <>
      <WorkspaceHeader
        activeTab={activeTab}
        setActiveTab={setActiveTab}
        selectedProject={PROJECT}
        selectedSession={session}
        shouldShowTasksTab={false}
        shouldShowBrowserTab={false}
        isMobile={false}
        onMenuClick={() => undefined}
        onRenameSession={async () => true}
        pullRequests={pullRequests}
        onOpenSession={onOpenSession}
      />
      {activeTab === 'delivery' && session && <DeliveryMap sessionId={session.id} state={pullRequests} onOpenSession={onOpenSession} />}
    </>
  );
}

const renderWorkspace = (session: ProjectSession | null, onOpenSession?: (sessionId: string) => void) =>
  render(<Workspace session={session} onOpenSession={onOpenSession} />);

/** Opens the map once its tab shows `count` PRs. */
async function openMap(count: number) {
  fireEvent.click(await screen.findByRole('tab', { name: count > 0 ? new RegExp(`Delivery map · ${count} PR`) : /^Delivery map$/ }));
}

const lane = (number: number) => within(screen.getByRole('article', { name: new RegExp(`^#${number} `) }));

const DRIVE_CONFIG = { fixCi: true, addressComments: true, resolveConflicts: true, autoMerge: true, trackDeployment: false, requestReview: true };

const liveStatus = (overrides: Record<string, unknown> = {}) => ({
  state: 'open', isDraft: false, hasConflicts: false, ciPending: 0, ciFailed: 0, ciPassed: 2, unresolvedComments: 0,
  approvalSatisfied: true, autoMergeEnabled: false, ...overrides,
});

beforeEach(() => {
  wsListeners.clear();
  sessionPullRequestsMock.mockReset();
  startPrAutoDriveMock.mockReset();
  stopPrAutoDriveMock.mockReset();
  markPrRolloutDoneMock.mockReset();
  checkPrAutoDriveMock.mockReset();
  linkPullRequestsMock.mockReset();
  unlinkPullRequestMock.mockReset();
  updateDriveMock.mockReset();
  detailMock.mockReset();
  autoAdvanceGetMock.mockReset();
  autoAdvanceSetMock.mockReset();
  deliveryPlansMock.mockReset();
  Object.values(planRunsMock).forEach((mock) => mock.mockReset());
  window.localStorage.clear();
  deliveryPlansMock.mockImplementation(async () => jsonResponse({ error: 'Not found' }, 404));
  reviewChatMock.mockReset();
  setReviewChatMock.mockReset();
  reviewChatMock.mockImplementation(async () => jsonResponse({ success: true, data: { chat: null, available: true } }));
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  Element.prototype.scrollIntoView = () => undefined;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function driveFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: 'drive-9',
    sessionId: SESSION.id,
    prUrl: 'https://dev.azure.com/contoso/Platform/_git/svc/pullrequest/950',
    platform: 'ado',
    prNumber: 950,
    status: 'merged',
    config: { fixCi: true, addressComments: true, resolveConflicts: true, autoMerge: true, trackDeployment: true },
    wakeups: 1,
    maxWakeups: 10,
    lastCheckedAt: '2026-12-10T08:00:00.000Z',
    lastWakeupAt: '2026-12-10T08:00:00.000Z',
    lastSummary: null,
    lastError: null,
    workerSessionId: 'worker-950',
    workerBusy: false,
    deploy: {
      status: 'tracking',
      mergeCommitSha: 'abc1234',
      startedAt: '2026-12-10T08:00:00.000Z',
      endsAt: '2026-12-17T08:00:00.000Z',
      nextCheckAt: '2026-12-10T10:00:00.000Z',
      checks: 1,
      report: {
        state: 'tracking',
        summary: 'TIP verified, Canary rolling out',
        reportedAt: '2026-12-10T08:05:00.000Z',
        stages: [
          { name: 'TIP', state: 'succeeded', e2e: 'passed', detail: '24/24 passed', url: 'https://dev.azure.com/contoso/_build/results?buildId=1' },
          { name: 'Canary', state: 'in_progress', e2e: 'pending' },
          { name: 'Prod', state: 'pending' },
        ],
      },
    },
    createdAt: '2026-12-10T07:00:00.000Z',
    updatedAt: '2026-12-10T08:05:00.000Z',
    ...overrides,
  };
}

test('has no delivery map while no session is selected', () => {
  renderWorkspace(null);
  assert.equal(screen.queryByRole('tab', { name: /Delivery map/i }) === null, true);
  assert.equal(sessionPullRequestsMock.mock.calls.length, 0);
});

test('opens as a view of its own from the chat group of the tab bar, with a lane per GitHub and ADO PR', async () => {
  sessionPullRequestsMock.mockImplementation(async () =>
    jsonResponse({
      success: true,
      data: {
        pullRequests: [
          {
            url: 'https://dev.azure.com/contoso/Engineering/_git/portal/pullrequest/901',
            platform: 'ado', number: 901, title: 'Add ADO telemetry', repository: 'Engineering/portal', isDraft: true, createdAt: '2026-12-01T10:30:00.000Z',
          },
          {
            url: 'https://github.com/acme/codey/pull/42',
            platform: 'github', number: 42, title: 'Show session PRs in header', repository: 'acme/codey', createdAt: '2026-12-01T10:00:00.000Z',
          },
        ],
      },
    }),
  );
  renderWorkspace(SESSION);
  const tab = await screen.findByRole('tab', { name: /Delivery map · 2 PR/ });

  // In the tab bar's chat group: after Chat, before Files.
  const tabBar = screen.getByRole('tablist', { name: /Workspace views/i });
  assert.ok(tabBar.contains(tab), 'the map is inside the tab bar');
  const chatTab = screen.getByRole('tab', { name: /^Chat$/i });
  const filesTab = screen.getByRole('tab', { name: /^Files$/i });
  assert.ok(Boolean(chatTab.compareDocumentPosition(tab) & Node.DOCUMENT_POSITION_FOLLOWING), 'after the Chat tab');
  assert.ok(Boolean(filesTab.compareDocumentPosition(tab) & Node.DOCUMENT_POSITION_PRECEDING), 'before the Files tab');
  assert.ok(screen.getByRole('button', { name: /Background work/i }), 'the background-work menu is beside it');
  assert.equal(tab.getAttribute('aria-selected'), 'false');

  // The arrow keys reach it like the other tabs.
  chatTab.focus();
  fireEvent.keyDown(chatTab, { key: 'ArrowRight' });
  assert.equal(screen.getByRole('tab', { name: /Delivery map/ }).getAttribute('aria-selected'), 'true');

  const link = lane(901).getByRole('link', { name: /Add ADO telemetry/ });
  assert.equal(link.getAttribute('href'), 'https://dev.azure.com/contoso/Engineering/_git/portal/pullrequest/901');
  assert.equal(link.getAttribute('target'), '_blank');
  assert.equal(link.getAttribute('rel'), 'noopener noreferrer');
  lane(901).getByRole('button', { name: '#901 Submit: Draft' });
  for (const step of ['Submit', 'Checks', 'Discussion & conflicts', 'Review', 'Merge', 'Rollout']) {
    lane(42).getByRole('button', { name: new RegExp(`^#42 ${step}: `) });
  }
});

test('opens at the step the project page asked for, once', async () => {
  const prUrl = 'https://github.com/acme/codey/pull/42';
  sessionPullRequestsMock.mockImplementation(async () => jsonResponse({
    success: true,
    data: { pullRequests: [{ url: prUrl, platform: 'github', number: 42, title: 'Show session PRs in header', repository: 'acme/codey' }] },
  }));
  function Requested() {
    const state = useSessionPullRequests(SESSION.id);
    const [request, setRequest] = useState<{ prUrl: string; step: string } | null>({ prUrl: `${prUrl}/`, step: 'merge' });
    return <DeliveryMap sessionId={SESSION.id} state={state} request={request} onRequestShown={() => setRequest(null)} />;
  }
  render(<Requested />);
  await screen.findByRole('complementary', { name: /Merge.*42|42.*Merge/ });
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  assert.equal(screen.queryByRole('complementary') === null, true, 'closed, it stays closed');
});

test('lights up when the session opens a PR, until the map is looked at', async () => {
  sessionPullRequestsMock
    .mockResolvedValueOnce(jsonResponse({ success: true, data: { pullRequests: [] } }))
    .mockImplementation(async () => jsonResponse({
      success: true,
      data: { pullRequests: [{ url: 'https://github.com/acme/codey/pull/55', platform: 'github', number: 55, title: 'Live created PR', repository: 'acme/codey' }] },
    }));
  renderWorkspace(SESSION);
  await screen.findByRole('tab', { name: /^Delivery map$/ });
  await waitFor(() => assert.equal(sessionPullRequestsMock.mock.calls.length, 1));

  await act(async () => {
    for (const listener of wsListeners) {
      listener({ kind: 'tool_result', sessionId: SESSION.id, content: 'https://github.com/acme/codey/pull/55' } as ServerEvent);
    }
  });
  fireEvent.click(await screen.findByRole('tab', { name: /Delivery map · 1 PR\(s\) · new PR/ }));
  await waitFor(() => assert.equal(screen.queryByRole('tab', { name: /new PR/ }) === null, true));
  lane(55);
});

test('treats older-node 404 responses as an empty map without showing an error', async () => {
  sessionPullRequestsMock.mockImplementation(async () => new Response('Not Found', { status: 404 }));
  renderWorkspace(SESSION);
  await openMap(0);
  await screen.findByText('No pull requests yet');
  assert.equal(screen.queryByText(/Failed to load/) === null, true);
});

test('starts and stops a drive from its lane', async () => {
  const prUrl = 'https://dev.azure.com/contoso/Platform/_git/orchestrator/pullrequest/30113';
  sessionPullRequestsMock.mockImplementation(async () =>
    jsonResponse({
      success: true,
      data: { pullRequests: [{ url: prUrl, platform: 'ado', number: 30113, title: 'Export orders', repository: 'Platform/orchestrator' }], drives: [] },
    }),
  );
  const drive = driveFixture({
    id: 'drive-1', prUrl, prNumber: 30113, status: 'watching', deploy: null, config: DRIVE_CONFIG,
    lastSummary: {
      prState: 'open', isDraft: false, hasConflicts: false, ciPending: 1, ciFailed: 0, ciPassed: 2, unresolvedComments: 3,
      approvalSatisfied: false, autoMergeEnabled: false, failingChecks: [], pendingChecks: ['Build'], detail: 'Waiting on 1 CI check(s)…',
    },
  });
  startPrAutoDriveMock.mockResolvedValueOnce(jsonResponse({ success: true, data: { drive } }));
  stopPrAutoDriveMock.mockResolvedValueOnce(jsonResponse({ success: true, data: { drives: [{ ...drive, status: 'stopped' }] } }));

  renderWorkspace(SESSION);
  await openMap(1);
  fireEvent.click(await screen.findByRole('button', { name: /^Auto-Land$/ }));
  await lane(30113).findByText('Watching');
  lane(30113).getByRole('button', { name: '#30113 Checks: 2 of 3 passed, running' });
  lane(30113).getByRole('button', { name: '#30113 Discussion & conflicts: 3 open' });
  lane(30113).getByRole('button', { name: '#30113 Merge: Merges by itself once ready' });
  assert.equal(startPrAutoDriveMock.mock.calls.length, 1);

  fireEvent.click(screen.getByRole('button', { name: /Stop Auto-Land/ }));
  await lane(30113).findByText('Stopped');
  assert.equal(stopPrAutoDriveMock.mock.calls.length, 1);
  screen.getByRole('button', { name: /Resume Auto-Land/ });
});

test('reads live status when it opens and on refresh, and says what needs the user', async () => {
  sessionPullRequestsMock.mockImplementation(async (_sessionId: string, opts?: { includeStatus?: boolean }) =>
    jsonResponse({
      success: true,
      data: {
        pullRequests: [
          {
            url: 'https://dev.azure.com/contoso/Engineering/_git/portal/pullrequest/901', platform: 'ado', number: 901, title: 'Completed ADO PR',
            ...(opts?.includeStatus ? { status: liveStatus({ state: 'merged' }) } : {}),
          },
          {
            url: 'https://github.com/acme/codey/pull/88', platform: 'github', number: 88, title: 'Conflicting GitHub PR',
            ...(opts?.includeStatus
              ? { status: liveStatus({ hasConflicts: true, ciFailed: 1, ciPassed: 3, unresolvedComments: 2, approvalSatisfied: false, approvalDetail: 'CHANGES_REQUESTED' }) }
              : {}),
          },
        ],
        drives: [],
      },
    }),
  );
  renderWorkspace(SESSION);
  const tab = await screen.findByRole('tab', { name: /Delivery map · 2 PR/ });
  assert.equal(sessionPullRequestsMock.mock.calls.length, 1);
  assert.equal((sessionPullRequestsMock.mock.calls[0]?.[1] as { includeStatus?: boolean } | undefined)?.includeStatus, undefined);

  fireEvent.click(tab);
  await lane(88).findByRole('button', { name: '#88 Discussion & conflicts: Merge conflict' });
  lane(88).getByRole('button', { name: '#88 Checks: 1 of 4 failed' });
  lane(88).getByRole('button', { name: '#88 Review: Changes requested' });
  lane(88).getByRole('button', { name: '#88 Merge: 3 step(s) to go' });
  lane(88).getByText(/It conflicts with the target branch/);
  lane(901).getByRole('button', { name: '#901 Merge: Merged' });
  // Nothing is left to do about what came before the merge.
  assert.equal(lane(901).queryByRole('button', { name: /^#901 Checks/ }) === null, true);
  screen.getByText('1 need you');
  assert.deepEqual(sessionPullRequestsMock.mock.calls[1]?.[1]?.includeStatus, true);

  // The one that needs the user comes first; the merged one offers nothing to start.
  assert.deepEqual(screen.getAllByRole('article').map((article) => article.getAttribute('aria-label')?.slice(0, 4)), ['#88 ', '#901']);
  assert.equal(screen.getAllByRole('button', { name: /^Auto-Land$/ }).length, 1);

  fireEvent.click(screen.getByRole('button', { name: /Refresh pull requests and status/i }));
  await waitFor(() => assert.equal(sessionPullRequestsMock.mock.calls.at(-1)?.[1]?.refresh, true));
});

test('opens a step to its checks, comments and reviewers, item by item and linked', async () => {
  const url = 'https://github.com/acme/codey/pull/88';
  sessionPullRequestsMock.mockImplementation(async () =>
    jsonResponse({
      success: true,
      data: {
        pullRequests: [{ url, platform: 'github', number: 88, title: 'Add retries', status: liveStatus({ ciFailed: 1, unresolvedComments: 1, approvalSatisfied: false }) }],
        drives: [],
        driveFeatures: ['background-worker', 'deploy-tracking', 'pr-detail', 'drive-config'],
      },
    }),
  );
  detailMock.mockImplementation(async () => jsonResponse({
    success: true,
    data: { detail: {
      url, canMergeNow: false, sourceBranch: 'feat/retries', targetBranch: 'main',
      checks: [
        { name: 'unit', state: 'failed', isBlocking: true, url: 'https://github.com/acme/codey/actions/runs/1' },
        ...['a', 'b', 'c', 'd', 'e'].map((name) => ({ name: `ok-${name}`, state: 'passed', isBlocking: true })),
      ],
      threads: [{ id: 't1', excerpt: 'Please guard against empty input.', filePath: 'src/index.ts', line: 42, author: 'alice', url: `${url}#discussion_r1` }],
      reviewers: [{ name: 'alice', vote: 'rejected' }, { name: 'bob', vote: 'waiting', required: true }],
    } },
  }));
  renderWorkspace(SESSION);
  await openMap(1);

  fireEvent.click(await lane(88).findByRole('button', { name: '#88 Checks: 1 of 3 failed' }));
  const checks = within(screen.getByRole('complementary', { name: 'Checks of PR #88' }));
  assert.equal((await checks.findByRole('link', { name: /unit/ })).getAttribute('href'), 'https://github.com/acme/codey/actions/runs/1');
  assert.equal(checks.queryByText('ok-e') === null, true);
  fireEvent.click(checks.getByRole('button', { name: '2 more passed' }));
  checks.getByText('ok-e');
  assert.deepEqual(detailMock.mock.calls[0]?.slice(0, 2), [SESSION.id, url]);

  fireEvent.click(lane(88).getByRole('button', { name: '#88 Discussion & conflicts: 1 open' }));
  const discussion = within(screen.getByRole('complementary', { name: 'Discussion & conflicts of PR #88' }));
  assert.equal((await discussion.findByRole('link', { name: /Please guard/ })).getAttribute('href'), `${url}#discussion_r1`);
  discussion.getByText('src/index.ts:42');

  fireEvent.click(lane(88).getByRole('button', { name: /^#88 Review: / }));
  const review = within(screen.getByRole('complementary', { name: 'Review of PR #88' }));
  await review.findByText('asked for changes');
  review.getByText('required');

  fireEvent.keyDown(document, { key: 'Escape' });
  await waitFor(() => assert.equal(screen.queryByRole('complementary') === null, true));
});

test('says so when the machine cannot read a PR, and asks nothing of an older node', async () => {
  const url = 'https://github.com/acme/codey/pull/88';
  let features = ['background-worker', 'deploy-tracking', 'pr-detail'];
  sessionPullRequestsMock.mockImplementation(async () => jsonResponse({
    success: true,
    data: {
      pullRequests: [{ url, platform: 'github', number: 88, title: 'Add retries', status: liveStatus({ ciFailed: 1 }) }],
      drives: [driveFixture({
        prUrl: url, platform: 'github', prNumber: 88, status: 'error', deploy: null, workerSessionId: null, lastError: 'Reached max auto-drive rounds (10).',
        lastSummary: { ...liveStatus({ ciFailed: 1 }), prState: 'open', failingChecks: ['unit gate'], pendingChecks: [] },
      })],
      driveFeatures: features,
    },
  }));
  detailMock.mockImplementation(async () => jsonResponse({ error: { message: 'GitHub did not return this PR.' } }, 502));
  const first = renderWorkspace(SESSION);
  await openMap(1);
  // The strip under the lane's title leads to the step that is stuck.
  fireEvent.click(await lane(88).findByRole('button', { name: /Needs you.*Auto-Land stopped.*max auto-drive rounds/ }));
  await screen.findByText('GitHub did not return this PR.');
  // The failing check is still named, from the drive's last look.
  screen.getByText('unit gate');
  first.unmount();

  features = ['background-worker', 'deploy-tracking'];
  detailMock.mockClear();
  renderWorkspace(SESSION);
  await openMap(1);
  fireEvent.click(await lane(88).findByRole('button', { name: '#88 Checks: 1 of 3 failed' }));
  screen.getByText('unit gate');
  assert.equal(detailMock.mock.calls.length, 0);
});

test('leaves the merge to the user when they want it, on nodes that change a running drive', async () => {
  const url = 'https://github.com/acme/codey/pull/61';
  const drive = driveFixture({ prUrl: url, platform: 'github', prNumber: 61, status: 'watching', deploy: null, config: DRIVE_CONFIG });
  sessionPullRequestsMock.mockImplementation(async () => jsonResponse({
    success: true,
    data: {
      pullRequests: [{ url, platform: 'github', number: 61, title: 'Ready one', status: liveStatus() }],
      drives: [drive],
      driveFeatures: ['background-worker', 'deploy-tracking', 'drive-config'],
    },
  }));
  updateDriveMock.mockImplementation(async (_session: string, _url: string, change: Record<string, unknown>) =>
    jsonResponse({ success: true, data: { drive: { ...drive, config: { ...DRIVE_CONFIG, ...change } } } }));
  renderWorkspace(SESSION);
  await openMap(1);
  fireEvent.click(await lane(61).findByRole('button', { name: '#61 Merge: Merging…' }));
  fireEvent.click(screen.getByRole('checkbox', { name: /Merge it once everything passes/ }));
  await lane(61).findByText(/Everything passed; it is ready to merge/);
  assert.deepEqual(updateDriveMock.mock.calls[0], [SESSION.id, url, { autoMerge: false }]);

  // Following the rollout is added in place too, not by starting over.
  fireEvent.click(lane(61).getByRole('button', { name: /\+ Verify rollout/ }));
  await waitFor(() => assert.deepEqual(updateDriveMock.mock.calls[1], [SESSION.id, url, { trackDeployment: true }]));
  assert.equal(startPrAutoDriveMock.mock.calls.length, 0);
});

test('the map and its controls have Chinese names in the vocabulary of 统筹规划, 持续攻坚 and 深化落实', async () => {
  const { default: zhCN } = await import('@/modules/i18n/locales/zh-CN/common.json');
  const { default: zhTW } = await import('@/modules/i18n/locales/zh-TW/common.json');
  const { default: en } = await import('@/modules/i18n/locales/en/common.json');

  assert.equal(zhCN.deliveryMap.title, '全面贯彻');
  assert.equal(zhTW.deliveryMap.title, '全面貫徹');
  assert.match(zhCN.deliveryMap.graph.howTo, /统筹规划.*流程图/);
  assert.match(zhTW.deliveryMap.graph.howTo, /統籌規劃.*流程圖/);
  assert.equal(zhCN.sessionPullRequests.autoDrive.start, '持续攻坚');
  assert.equal(zhCN.sessionPullRequests.autoDrive.status.driving, '攻坚中…');
  assert.equal(zhCN.sessionPullRequests.autoDrive.status.watching, '有序推进');
  assert.equal(zhCN.sessionPullRequests.autoDrive.status.waitingApproval, '待批复');
  assert.equal(zhCN.sessionPullRequests.autoDrive.status.merged, '顺利收官');
  assert.equal(zhCN.sessionPullRequests.autoDrive.status.error, '请示汇报');
  assert.equal(zhCN.sessionPullRequests.deploy.start, '深化落实');
  assert.equal(zhTW.sessionPullRequests.autoDrive.start, '持續攻堅');
  assert.equal(zhTW.sessionPullRequests.autoDrive.status.driving, '攻堅中…');
  assert.equal(zhTW.sessionPullRequests.autoDrive.status.watching, '有序推進');
  assert.doesNotMatch(JSON.stringify([zhCN.deliveryMap, zhCN.sessionPullRequests]), /上岸|护送|清障|统筹推进|依赖图/);
  assert.doesNotMatch(JSON.stringify([zhTW.deliveryMap, zhTW.sessionPullRequests]), /上岸|護送|清障|統籌推進|依賴圖/);

  // Every state has its text in each language: a missing one would show its key.
  const keys = (value: object, prefix = ''): string[] => Object.entries(value)
    .flatMap(([key, child]) => (child && typeof child === 'object' ? keys(child, `${prefix}${key}.`) : [`${prefix}${key}`])).sort();
  assert.deepEqual(keys(zhCN.deliveryMap), keys(en.deliveryMap));
  assert.deepEqual(keys(zhTW.deliveryMap), keys(en.deliveryMap));
});

test('offers 深化落实 only on nodes that follow deployments, and starts it with trackDeployment', async () => {
  const prUrl = 'https://github.com/acme/service/pull/12';
  let features: string[] | undefined;
  sessionPullRequestsMock.mockImplementation(async () =>
    jsonResponse({
      success: true,
      data: {
        pullRequests: [{ url: prUrl, platform: 'github', number: 12, title: 'Add retries' }],
        drives: [],
        ...(features ? { driveFeatures: features } : {}),
      },
    }),
  );
  startPrAutoDriveMock.mockResolvedValue(jsonResponse({ success: true, data: { drive: null } }));

  // An older node announces no features: only the plain Auto-Land button.
  const older = renderWorkspace(SESSION);
  await openMap(1);
  await screen.findByRole('button', { name: /^Auto-Land$/i });
  assert.equal(screen.queryByRole('button', { name: /Land & verify rollout/i }), null);
  older.unmount();

  features = ['background-worker', 'deploy-tracking'];
  renderWorkspace(SESSION);
  await openMap(1);
  fireEvent.click(await screen.findByRole('button', { name: /Land & verify rollout/i }));
  await waitFor(() => assert.equal(startPrAutoDriveMock.mock.calls.length, 1));
  const [, body] = startPrAutoDriveMock.mock.calls[0] as [string, { prUrl: string; config?: { trackDeployment?: boolean } }];
  assert.equal(body.prUrl, prUrl);
  assert.equal(body.config?.trackDeployment, true);
});

test('shows the rollout ring by ring after the merge, and opens the background session', async () => {
  const drive = driveFixture();
  sessionPullRequestsMock.mockImplementation(async () =>
    jsonResponse({
      success: true,
      data: {
        pullRequests: [{ url: drive.prUrl, platform: 'ado', number: 950, title: 'Retry queue' }],
        drives: [drive],
        driveFeatures: ['background-worker', 'deploy-tracking'],
      },
    }),
  );
  stopPrAutoDriveMock.mockResolvedValue(jsonResponse({
    success: true,
    data: { drives: [driveFixture({ deploy: { ...drive.deploy, status: 'stopped', nextCheckAt: null } })] },
  }));
  const opened: string[] = [];
  renderWorkspace(SESSION, (id) => opened.push(id));
  await openMap(1);

  await lane(950).findByText('Following rollout');
  const map = lane(950).getByRole('list', { name: 'Deployment rings' });
  assert.match(map.textContent ?? '', /TIP.*Canary.*Prod/);
  fireEvent.click(lane(950).getByRole('button', { name: '#950 Rollout: 1 of 3 rings done' }));
  const panel = within(screen.getByRole('complementary', { name: 'Rollout of PR #950' }));
  panel.getByText('TIP verified, Canary rolling out');
  // When it looks again and until when it follows the rollout; no count of checks.
  panel.getByText(/Next check .+ · until .+$/);
  const rings = panel.getByRole('list');
  assert.match(rings.textContent ?? '', /TIP.*verified.*E2E passed.*24\/24 passed/);
  assert.match(rings.textContent ?? '', /Canary.*rolling out/);
  assert.match(rings.textContent ?? '', /Prod.*not yet/);
  assert.equal(panel.getByRole('link', { name: /TIP/ }).getAttribute('href'), 'https://dev.azure.com/contoso/_build/results?buildId=1');

  fireEvent.click(lane(950).getByRole('button', { name: /Stop verifying/i }));
  await lane(950).findAllByText('Stopped');
  assert.equal(stopPrAutoDriveMock.mock.calls.length, 1);
  fireEvent.click(lane(950).getByRole('button', { name: /Background session/i }));
  assert.deepEqual(opened, ['worker-950']);
});

test('a rollout that waits for the user can be stopped as well, on nodes that take it', async () => {
  const waiting = driveFixture();
  Object.assign(waiting.deploy, { status: 'needs_human', nextCheckAt: null });
  let driveFeatures = ['background-worker', 'deploy-tracking'];
  sessionPullRequestsMock.mockImplementation(async () => jsonResponse({
    success: true,
    data: { pullRequests: [{ url: waiting.prUrl, platform: 'ado', number: 950, title: 'Retry queue' }], drives: [waiting], driveFeatures },
  }));
  stopPrAutoDriveMock.mockResolvedValue(jsonResponse({
    success: true,
    data: { drives: [driveFixture({ deploy: { ...waiting.deploy, status: 'stopped' } })] },
  }));
  const older = renderWorkspace(SESSION);
  await openMap(1);
  await lane(950).findByRole('button', { name: /Verify rollout again/ });
  assert.equal(lane(950).queryByRole('button', { name: /Stop verifying/ }) === null, true, 'an older node would leave it as it is');
  older.unmount();

  driveFeatures = [...driveFeatures, 'stop-stuck'];
  renderWorkspace(SESSION);
  await openMap(1);
  fireEvent.click(await lane(950).findByRole('button', { name: /Stop verifying/ }));
  await waitFor(() => assert.equal(lane(950).queryByRole('button', { name: /Stop verifying/ }) === null, true));
  lane(950).getByRole('button', { name: /Verify rollout again/ });
});

test('the user marks a rollout done although a ring failed; it says so, and the ring stays failed', async () => {
  const stuck = driveFixture();
  Object.assign(stuck.deploy, { status: 'needs_human', nextCheckAt: null });
  stuck.deploy.report.stages = [{ name: 'Canary', state: 'succeeded' }, { name: 'South India', state: 'failed' }] as typeof stuck.deploy.report.stages;
  let driveFeatures = ['background-worker', 'deploy-tracking', 'stop-stuck'];
  sessionPullRequestsMock.mockImplementation(async () => jsonResponse({
    success: true,
    data: { pullRequests: [{ url: stuck.prUrl, platform: 'ado', number: 950, title: 'Retry queue' }], drives: [stuck], driveFeatures },
  }));
  markPrRolloutDoneMock.mockResolvedValue(jsonResponse({
    success: true,
    data: { drives: [{ ...stuck, deploy: { ...stuck.deploy, status: 'succeeded', markedDoneAt: '2026-12-10T09:00:00.000Z' } }] },
  }));
  const older = renderWorkspace(SESSION);
  await openMap(1);
  await lane(950).findByRole('button', { name: /Verify rollout again/ });
  assert.equal(lane(950).queryByRole('button', { name: 'Mark as done' }) === null, true);
  older.unmount();

  driveFeatures = [...driveFeatures, 'mark-done'];
  renderWorkspace(SESSION);
  await openMap(1);
  fireEvent.click(await lane(950).findByRole('button', { name: 'Mark as done' }));
  await lane(950).findByText('Marked done');
  assert.deepEqual(markPrRolloutDoneMock.mock.calls, [[SESSION.id, stuck.prUrl]]);
  assert.equal(lane(950).queryByRole('button', { name: /Mark as done|Stop verifying/ }) === null, true);
  lane(950).getByRole('button', { name: /Verify rollout again/ });
  fireEvent.click(lane(950).getByRole('button', { name: '#950 Rollout: You marked it done' }));
  const panel = within(screen.getByRole('complementary', { name: 'Rollout of PR #950' }));
  panel.getByText(/You marked it done at .+; the rings show the last check/);
  assert.match(panel.getByRole('list').textContent ?? '', /South India.*failed/);
});

test('links PRs to the session by hand, reports what was not a PR link, and unlinks them', async () => {
  const linkedUrl = 'https://dev.azure.com/fabrikam/Harbor/_git/harbor/pullrequest/3000108';
  let linked = false;
  sessionPullRequestsMock.mockImplementation(async () =>
    jsonResponse({
      success: true,
      data: {
        pullRequests: linked
          ? [{ url: linkedUrl, platform: 'ado', number: 3000108, title: 'MCP tools in the cart', repository: 'harbor', source: 'linked' }]
          : [],
        drives: [],
        driveFeatures: ['background-worker', 'deploy-tracking', 'review-request', 'pr-links'],
      },
    }),
  );
  linkPullRequestsMock.mockImplementation(async () => {
    linked = true;
    return jsonResponse({ success: true, data: { linked: [linkedUrl], invalid: ['nope'] } }, 201);
  });
  unlinkPullRequestMock.mockImplementation(async () => {
    linked = false;
    return jsonResponse({ success: true, data: { removed: true } });
  });

  renderWorkspace(SESSION);
  await openMap(0);
  const input = await screen.findByRole('textbox', { name: /Paste PR links/i });
  fireEvent.change(input, { target: { value: `${linkedUrl}\nnope` } });
  fireEvent.click(screen.getByRole('button', { name: /^Link$/ }));

  await screen.findByText(/Not PR links: nope/);
  assert.deepEqual(linkPullRequestsMock.mock.calls[0], [SESSION.id, [linkedUrl, 'nope']]);
  await screen.findByRole('article', { name: /#3000108 MCP tools in the cart/ });
  assert.ok(screen.getByText('Linked'));
  assert.equal((input as HTMLInputElement).value, '');

  fireEvent.click(lane(3000108).getByRole('button', { name: /^#3000108 Submit: / }));
  fireEvent.click(screen.getByRole('button', { name: /Unlink from this session/i }));
  // Compare booleans: a failed assert.equal on a jsdom element inspects the whole window and runs out of memory.
  await waitFor(() => {
    assert.equal(screen.queryByRole('article') === null, true);
  });
  assert.deepEqual(unlinkPullRequestMock.mock.calls[0], [SESSION.id, linkedUrl]);
});

test('hides linking and the Teams review chat on nodes that do not offer them', async () => {
  sessionPullRequestsMock.mockImplementation(async () =>
    jsonResponse({ success: true, data: { pullRequests: [], drives: [], driveFeatures: ['background-worker', 'deploy-tracking'] } }),
  );
  renderWorkspace(SESSION);
  await openMap(0);
  await screen.findByText('No pull requests yet');
  assert.equal(screen.queryByRole('textbox', { name: /Paste PR links/i }) === null, true);
  assert.equal(screen.queryByText(/Teams review chat/i) === null, true);
  assert.equal(reviewChatMock.mock.calls.length, 0);
});

test('shows each drive\'s Teams review request and lets the user turn it off or set the chat', async () => {
  const pendingUrl = 'https://dev.azure.com/contoso/Platform/_git/orchestrator/pullrequest/77';
  const sentUrl = 'https://dev.azure.com/contoso/Platform/_git/orchestrator/pullrequest/78';
  const drive = (prUrl: string, prNumber: number, extra: Record<string, unknown> = {}) => ({
    id: `drive-${prNumber}`,
    sessionId: SESSION.id,
    prUrl,
    platform: 'ado',
    prNumber,
    status: 'waiting_approval',
    config: { fixCi: true, addressComments: true, resolveConflicts: true, autoMerge: true, trackDeployment: false, requestReview: true },
    wakeups: 0,
    maxWakeups: 10,
    lastCheckedAt: '2026-12-15T08:00:00.000Z',
    lastWakeupAt: null,
    lastSummary: null,
    lastError: null,
    workerSessionId: null,
    workerBusy: false,
    deploy: null,
    reviewRequest: null,
    createdAt: '2026-12-15T08:00:00.000Z',
    updatedAt: '2026-12-15T08:00:00.000Z',
    ...extra,
  });
  sessionPullRequestsMock.mockImplementation(async () =>
    jsonResponse({
      success: true,
      data: {
        pullRequests: [
          { url: pendingUrl, platform: 'ado', number: 77, title: 'Export orders' },
          { url: sentUrl, platform: 'ado', number: 78, title: 'Detach calls' },
        ],
        drives: [
          drive(pendingUrl, 77),
          drive(sentUrl, 78, {
            reviewRequest: {
              state: 'sent',
              at: '2026-12-15T08:05:00.000Z',
              chatTopic: 'Checkout automated PR review',
              messageUrl: 'https://teams.microsoft.com/l/message/19%3Areview%40thread.v2/1797',
            },
          }),
        ],
        driveFeatures: ['background-worker', 'deploy-tracking', 'review-request', 'pr-links'],
      },
    }),
  );
  reviewChatMock.mockImplementation(async () =>
    jsonResponse({ success: true, data: { chat: { chatId: '19:review@thread.v2', topic: 'Checkout automated PR review' }, available: true } }),
  );
  updateDriveMock.mockImplementation(async () =>
    jsonResponse({ success: true, data: { drive: drive(pendingUrl, 77, { config: { fixCi: true, addressComments: true, resolveConflicts: true, autoMerge: true, trackDeployment: false, requestReview: false } }) } }),
  );
  setReviewChatMock.mockImplementation(async () =>
    jsonResponse({ success: true, data: { chat: { chatId: '19:other@thread.v2', topic: 'Other reviews' } } }),
  );

  renderWorkspace(SESSION);
  await openMap(2);

  fireEvent.click(await lane(77).findByRole('button', { name: /^#77 Review: / }));
  await screen.findByText(/Once CI passes and it needs approval, ask for review in Teams "Checkout automated PR review"/);
  fireEvent.click(screen.getByRole('button', { name: /Don't post/i }));
  await screen.findByText(/Not asking for review in Teams/);
  assert.deepEqual(updateDriveMock.mock.calls[0], [SESSION.id, pendingUrl, { requestReview: false }]);

  fireEvent.click(lane(78).getByRole('button', { name: /^#78 Review: / }));
  const sent = screen.getByText(/Review requested in Teams "Checkout automated PR review"/);
  assert.ok(sent);
  assert.equal(
    screen.getByRole('link', { name: /Open message/i }).getAttribute('href'),
    'https://teams.microsoft.com/l/message/19%3Areview%40thread.v2/1797',
  );

  // The chat itself is set by name.
  fireEvent.click(screen.getByRole('button', { name: /^Change$/ }));
  fireEvent.change(screen.getByRole('textbox', { name: /Group chat name/i }), { target: { value: 'Other reviews' } });
  fireEvent.click(screen.getByRole('button', { name: /^Save$/ }));
  await screen.findByText('Other reviews');
  assert.deepEqual(setReviewChatMock.mock.calls[0], ['Other reviews', undefined]);
});

test('says on an active drive that nobody is asked to review while no Teams review chat is set', async () => {
  const url = 'https://github.com/acme/codey/pull/91';
  sessionPullRequestsMock.mockImplementation(async () =>
    jsonResponse({
      success: true,
      data: {
        pullRequests: [{ url, platform: 'github', number: 91, title: 'Retry attach' }],
        drives: [{
          id: 'drive-91', sessionId: SESSION.id, prUrl: url, platform: 'github', prNumber: 91, status: 'watching',
          config: { fixCi: true, addressComments: true, resolveConflicts: true, autoMerge: true, trackDeployment: false, requestReview: true },
          wakeups: 0, maxWakeups: 10, lastCheckedAt: null, lastWakeupAt: null, lastSummary: null, lastError: null,
          workerSessionId: null, workerBusy: false, deploy: null, reviewRequest: null,
          createdAt: '2026-12-16T08:00:00.000Z', updatedAt: '2026-12-16T08:00:00.000Z',
        }],
        driveFeatures: ['background-worker', 'deploy-tracking', 'review-request', 'pr-links'],
      },
    }),
  );
  renderWorkspace(SESSION);
  await openMap(1);
  fireEvent.click(await lane(91).findByRole('button', { name: /^#91 Review: / }));
  await screen.findByText(/No Teams review chat is set on this machine/);
  fireEvent.click(screen.getByRole('button', { name: /^Set it$/ }));
  assert.ok(await screen.findByRole('textbox', { name: /Group chat name/i }));
});

test('自动推进 is set from the map for every session, and a new PR says it waits its turn', async () => {
  vi.stubEnv('VITE_CODEY_PORTAL_SSO', 'true');
  (window as Window & { __CLOUDCLI_BASE_PATH__?: string }).__CLOUDCLI_BASE_PATH__ = '/cloudcli/n-0123456789abcdef01234567/';
  try {
    let goal = 'off';
    const since = '2026-12-22T08:00:00.000Z';
    sessionPullRequestsMock.mockImplementation(async () => jsonResponse({
      success: true,
      data: {
        pullRequests: [
          { url: 'https://github.com/acme/codey/pull/70', platform: 'github', number: 70, title: 'After', createdAt: '2026-12-22T09:00:00Z', status: liveStatus({ ciFailed: 1 }) },
          { url: 'https://github.com/acme/codey/pull/69', platform: 'github', number: 69, title: 'Before', createdAt: '2026-12-22T07:00:00Z', status: liveStatus({ ciFailed: 1 }) },
          { url: 'https://github.com/acme/codey/pull/71', platform: 'github', number: 71, title: 'Refused', createdAt: '2026-12-22T09:00:00Z', status: liveStatus() },
        ],
        drives: [],
      },
    }));
    autoAdvanceGetMock.mockImplementation(async () => jsonResponse({
      goal, since: goal === 'off' ? null : since,
      session: { projectSince: null, pullRequests: goal === 'off' ? [] : [{ url: 'https://github.com/acme/codey/pull/71', state: 'failed', detail: '机器上的 Codey 版本太旧' }] },
    }));
    autoAdvanceSetMock.mockImplementation(async (next: string) => {
      goal = next;
      return jsonResponse({ goal, since });
    });
    renderWorkspace(SESSION);
    await openMap(3);
    const control = await screen.findByRole('radiogroup', { name: 'Drive new PRs' });
    assert.equal(within(control).getByRole('radio', { name: 'Off' }).getAttribute('aria-checked'), 'true');
    assert.deepEqual(autoAdvanceGetMock.mock.calls[0], ['n-0123456789abcdef01234567', SESSION.id]);

    fireEvent.click(within(control).getByRole('radio', { name: 'To production' }));
    await lane(70).findByText(/driven by itself once this session stops/);
    assert.deepEqual(autoAdvanceSetMock.mock.calls, [['rollout']]);
    screen.getByText(/followed ring by ring to production/);
    // One from before it was turned on stays the user's, and one the Portal could not start says why.
    lane(69).getByText(/Checks failed, and nobody is on it/);
    assert.equal(lane(70).queryByText(/nobody is on it/) === null, true);
    lane(71).getByText(/Everything passed; it is ready to merge/);
  } finally {
    delete (window as Window & { __CLOUDCLI_BASE_PATH__?: string }).__CLOUDCLI_BASE_PATH__;
  }
});

test('has no 自动推进 outside the Portal, or on one too old to have it', async () => {
  sessionPullRequestsMock.mockImplementation(async () => jsonResponse({ success: true, data: { pullRequests: [], drives: [] } }));
  renderWorkspace(SESSION);
  await openMap(0);
  await screen.findByText('No pull requests yet');
  assert.equal(screen.queryByRole('radiogroup') === null, true);
  assert.equal(autoAdvanceGetMock.mock.calls.length, 0);
});

test('matches ADO *.visualstudio.com PRs against canonical dev.azure.com Auto-Drive records', async () => {
  const harborVstsUrl = 'https://fabrikam.visualstudio.com/Harbor/_git/harbor/pullrequest/3000110';
  const harborCanonicalUrl = 'https://dev.azure.com/fabrikam/Harbor/_git/harbor/pullrequest/3000110';
  const northwindVstsUrl = 'https://northwind.visualstudio.com/DefaultCollection/Storefront/_git/orchestrator/pullrequest/30129';
  const northwindCanonicalUrl = 'https://dev.azure.com/northwind/Storefront/_git/orchestrator/pullrequest/30129';

  const harborDrive = driveFixture({
    id: 'drive-harbor',
    prUrl: harborCanonicalUrl,
    prNumber: 3000110,
    status: 'watching',
    workerSessionId: 'worker-harbor',
    deploy: null,
    lastSummary: {
      prState: 'open',
      isDraft: false,
      hasConflicts: false,
      ciPending: 1,
      ciFailed: 0,
      ciPassed: 2,
      unresolvedComments: 0,
      approvalSatisfied: false,
      autoMergeEnabled: false,
      failingChecks: [],
      pendingChecks: ['Build'],
      detail: 'Waiting on 1 CI check(s)…',
    },
  });
  const northwindDrive = driveFixture({
    id: 'drive-northwind',
    prUrl: northwindCanonicalUrl,
    prNumber: 30129,
    status: 'driving',
    workerSessionId: 'worker-northwind',
    deploy: null,
    lastSummary: null,
  });

  sessionPullRequestsMock.mockImplementation(async () =>
    jsonResponse({
      success: true,
      data: {
        pullRequests: [
          { url: harborVstsUrl, platform: 'ado', number: 3000110, title: 'Harbor PR', repository: 'harbor' },
          { url: northwindVstsUrl, platform: 'ado', number: 30129, title: 'Orchestrator PR', repository: 'Storefront/orchestrator' },
        ],
        drives: [harborDrive, northwindDrive],
        driveFeatures: ['background-worker', 'deploy-tracking'],
      },
    }),
  );
  stopPrAutoDriveMock.mockResolvedValueOnce(
    jsonResponse({
      success: true,
      data: {
        drives: [
          { ...harborDrive, status: 'stopped' },
          northwindDrive,
        ],
      },
    }),
  );

  const opened: string[] = [];
  renderWorkspace(SESSION, (id) => opened.push(id));
  await openMap(2);

  await screen.findByText('Watching');
  await screen.findByText(/Fixing PR/);
  // Neither active PR should appear as unstarted.
  assert.equal(screen.queryByRole('button', { name: /^Auto-Land$/i }) === null, true);

  const stopButtons = screen.getAllByRole('button', { name: /Stop Auto-Land/i });
  assert.equal(stopButtons.length, 2);
  fireEvent.click(stopButtons[0]);
  await screen.findByText(/Stopped/i);
  assert.equal(stopPrAutoDriveMock.mock.calls.length, 1);

  const workerButtons = screen.getAllByRole('button', { name: /Background session/i });
  assert.equal(workerButtons.length, 2);
  fireEvent.click(workerButtons[0]);
  assert.deepEqual(opened, ['worker-harbor']);
});

const NODE_ID = 'n-0123456789abcdef01234567';

/** The plan of a session with a merged service PR whose rollout is stuck and a TypeSpec PR with failed checks, as the Portal answers it. */
function planFixture() {
  const item = (id: number, title: string, status: string, extra: Record<string, unknown> = {}) => ({
    id, title, status, url: `https://dev.azure.com/contoso/Platform/_workitems/edit/${id}`, type: 'Task', state: 'Active', assignedTo: 'Ann', group: false, after: [], parent: 1, pullRequests: [], ...extra,
  });
  return {
    organization: 'contoso', truncated: false, counts: { total: 4, done: 1, ready: 0, needsYou: 0 },
    root: { ...item(1, 'MCP tools in the cart', 'active'), pullRequests: [] },
    nodes: [
      item(10, 'Service', 'active', { pullRequests: ['https://dev.azure.com/contoso/Platform/_git/svc/pullrequest/950'] }),
      item(11, 'TypeSpec', 'active', { after: [10], pullRequests: ['https://github.com/acme/specs/pull/42'] }),
      item(12, 'SDK', 'new', { after: [11, 99], state: 'New' }),
      item(13, 'Demo app', 'done', { after: [10], assignedTo: 'Bo', pullRequests: ['https://github.com/acme/demo/pull/7', 'https://github.com/acme/demo/pull/8'] }),
    ],
    outside: [{ id: 99, title: 'Another team', status: 'done', url: 'https://dev.azure.com/contoso/Platform/_workitems/edit/99' }],
    layout: {
      width: 796, height: 250,
      boxes: [10, 11, 13, 12].map((id, index) => ({ id, x: index * 200, y: 0, width: 236, height: id === 12 ? 70 : 118 })),
      edges: [{ from: 10, to: 11, path: 'M 0 0 L 1 1', open: true }, { from: 11, to: 12, path: 'M 0 0 L 2 2', open: true }, { from: 10, to: 13, path: 'M 0 0 L 3 3', open: true }],
    },
  };
}

/** Runs with the app as the Portal serves it for this machine. */
async function throughPortal(run: () => Promise<void>) {
  vi.stubEnv('VITE_CODEY_PORTAL_SSO', 'true');
  const page = window as Window & { __CLOUDCLI_BASE_PATH__?: string };
  page.__CLOUDCLI_BASE_PATH__ = `/cloudcli/${NODE_ID}/`;
  autoAdvanceGetMock.mockImplementation(async () => jsonResponse({}, 404));
  try {
    await run();
  } finally {
    delete page.__CLOUDCLI_BASE_PATH__;
  }
}

const PLANNED_PRS = [
  { url: 'https://dev.azure.com/contoso/Platform/_git/svc/pullrequest/950', platform: 'ado', number: 950, title: 'Service PR', repository: 'Platform/svc', status: liveStatus({ state: 'merged' }) },
  { url: 'https://github.com/acme/specs/pull/42', platform: 'github', number: 42, title: 'TypeSpec PR', repository: 'acme/specs', status: liveStatus({ ciFailed: 1 }) },
  { url: 'https://github.com/acme/misc/pull/5', platform: 'github', number: 5, title: 'Loose PR', repository: 'acme/misc', status: liveStatus() },
  { url: 'https://github.com/acme/misc/pull/6', platform: 'github', number: 6, title: 'Dropped PR', repository: 'acme/misc', status: liveStatus({ state: 'closed' }) },
];

test('draws the work the session is part of as one graph, with the lane of the item that needs someone soonest', () => throughPortal(async () => {
  sessionPullRequestsMock.mockImplementation(async () => jsonResponse({ success: true, data: { pullRequests: PLANNED_PRS, drives: [driveFixture()] } }));
  deliveryPlansMock.mockImplementation(async () => jsonResponse({
    plans: [planFixture(), { ...planFixture(), root: { ...planFixture().root, id: 2, title: 'Somebody else\'s plan' }, nodes: [], layout: { width: 0, height: 0, boxes: [], edges: [] } }],
    pullRequests: [{
      url: 'https://github.com/acme/demo/pull/7', platform: 'github', number: 7, title: 'Demo PR', status: liveStatus({ state: 'merged' }),
      sessions: [{ nodeId: 'n-bbbbbbbbbbbbbbbbbbbbbbbb', sessionId: 'other-session', role: 'created' }],
    }],
  }));
  renderWorkspace(SESSION);
  await openMap(4);
  const graph = within(await screen.findByRole('group', { name: 'What waits for what in MCP tools in the cart' }));
  assert.deepEqual(deliveryPlansMock.mock.calls[0], [NODE_ID, SESSION.id, false, []]);
  assert.equal(screen.queryByText('Somebody else\'s plan') === null, true, 'a plan without a PR of this session is not its work');
  graph.getByRole('button', { name: '#10 Service, In progress, Rollout · 1 of 3 rings done' });
  graph.getByRole('button', { name: /^#11 TypeSpec, In progress, Needs you · Checks failed/ });
  graph.getByRole('button', { name: '#12 SDK, Not started' });
  graph.getByRole('button', { name: /^#13 Demo app, Done, Merge · Merged/ });
  assert.equal(document.querySelectorAll('svg path[marker-end]').length, 3);

  // The one that needs the user is open, with its lane; PRs of no plan follow, closed ones by name only.
  const spec = screen.getByRole('region', { name: 'TypeSpec' });
  within(spec).getByRole('article', { name: '#42 TypeSpec PR' });
  within(spec).getByRole('button', { name: 'Service' });
  within(spec).getByRole('button', { name: 'SDK' });
  assert.deepEqual(screen.getAllByRole('article').map((entry) => entry.getAttribute('aria-label')), ['#42 TypeSpec PR', '#5 Loose PR']);
  screen.getByText('PRs in no graph (1)');
  screen.getByRole('link', { name: '#6 Dropped PR' });

  // Another item: its PR belongs to a session on another machine.
  fireEvent.click(graph.getByRole('button', { name: /^#13 / }));
  const demo = within(screen.getByRole('region', { name: 'Demo app' }));
  demo.getByRole('link', { name: /#7 Demo PR/ });
  assert.equal(demo.getByRole('link', { name: 'In another session' }).getAttribute('href'), '/workbench?node=n-bbbbbbbbbbbbbbbbbbbbbbbb&session=other-session');
  assert.equal(screen.queryByRole('article', { name: '#42 TypeSpec PR' }) === null, true);
  fireEvent.click(graph.getByRole('button', { name: /^#12 / }));
  screen.getByText(/No PR is linked yet/);
  assert.equal(within(screen.getByRole('region', { name: 'SDK' })).getByRole('link', { name: 'Another team' }).getAttribute('target'), '_blank');
  fireEvent.click(screen.getByRole('button', { name: 'Collapse' }));
  assert.equal(screen.queryByRole('region', { name: 'SDK' }) === null, true);

  // A step still opens the side panel, and the refresh reads the work items again too.
  fireEvent.click(graph.getByRole('button', { name: /^#10 / }));
  fireEvent.click(lane(950).getByRole('button', { name: /^#950 Rollout: / }));
  await screen.findByRole('complementary');
  fireEvent.click(screen.getByRole('button', { name: /Refresh pull requests and status/ }));
  await waitFor(() => assert.deepEqual(deliveryPlansMock.mock.calls.at(-1), [NODE_ID, SESSION.id, true, []]));
}));

test('a session a plan\'s run opened shows the plan before it has a PR, with who is at work on its item, and can answer for it', () => throughPortal(async () => {
  sessionPullRequestsMock.mockImplementation(async () => jsonResponse({ success: true, data: { pullRequests: [], drives: [] } }));
  const run = {
    id: 'r-1', status: 'running', counts: { total: 3, done: 1, working: 1, waiting: 1, needsUser: 1 },
    steps: [
      { id: 12, step: 'working', how: 'cloud', atWork: { zh: '云端在做', en: 'The cloud is on it' }, session: { nodeId: NODE_ID, sessionId: SESSION.id } },
      { id: 10, step: 'no_pr', needsUser: true, actions: ['confirm'], session: { nodeId: NODE_ID, sessionId: 'session-other' }, added: { by: 'Cloud worker', why: 'Found on the way', source: 12, needed: true } },
      { id: 13, step: 'new_item', needsUser: true, detail: 'Made by Sam', actions: ['include', 'exclude'] },
    ],
  };
  deliveryPlansMock.mockImplementation(async () => jsonResponse({ projectId: 'p-1', plans: [{ ...planFixture(), run }], pullRequests: [] }));
  renderWorkspace(SESSION);
  await openMap(0);
  const graph = within(await screen.findByRole('group', { name: 'What waits for what in MCP tools in the cart' }));
  screen.getByText('1/3 items done · 1 session(s) at work · 1 waiting for others');
  screen.getByText('Needs you 1');
  fireEvent.click(graph.getByRole('button', { name: '#12 SDK, Not started, The cloud is on it' }));
  within(screen.getByRole('region', { name: 'SDK' })).getByText(/The cloud is on it/);

  // What came onto the plan since: one that joined says where it came from, one that may not is the user's to decide.
  fireEvent.click(graph.getByRole('button', { name: /^#10 / }));
  const joined = within(screen.getByRole('region', { name: 'Service' }));
  joined.getByText(/#12 is not done before it is/);
  fireEvent.click(joined.getByRole('button', { name: '#12' }));
  screen.getByRole('region', { name: 'SDK' });
  planRunsMock.act.mockImplementationOnce(async () => jsonResponse({ ok: true }));
  fireEvent.click(graph.getByRole('button', { name: /^#13 Demo app, .*Needs you · New on the plan: do it\?/ }));
  within(screen.getByRole('region', { name: 'Demo app' })).getByRole('button', { name: 'Not this time' });
  fireEvent.click(within(screen.getByRole('region', { name: 'Demo app' })).getByRole('button', { name: 'Do it' }));
  await waitFor(() => assert.deepEqual(planRunsMock.act.mock.calls.at(-1), ['p-1', 'r-1', 13, 'include']));

  // The user's answer, refused and then taken; and stopping it all.
  planRunsMock.act.mockImplementationOnce(async () => jsonResponse({ error: 'It changed meanwhile' }, 409)).mockImplementation(async () => jsonResponse({ ok: true }));
  fireEvent.click(graph.getByRole('button', { name: /^#10 / }));
  fireEvent.click(within(screen.getByRole('region', { name: 'Service' })).getByRole('button', { name: 'It is done' }));
  assert.equal((await screen.findByText('#10: that did not work: It changed meanwhile')).getAttribute('role'), 'alert');
  fireEvent.click(within(screen.getByRole('region', { name: 'Service' })).getByRole('button', { name: 'It is done' }));
  await waitFor(() => assert.deepEqual(deliveryPlansMock.mock.calls.at(-1), [NODE_ID, SESSION.id, true, []]));
  assert.deepEqual(planRunsMock.act.mock.calls.at(-1), ['p-1', 'r-1', 10, 'confirm']);
  planRunsMock.stop.mockImplementation(async () => jsonResponse({ run: { id: 'r-1', status: 'stopped', problems: [{ item: 12, error: 'no answer' }] } }));
  fireEvent.click(screen.getByRole('button', { name: 'Stop…' }));
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Stop' }));
  await screen.findByText('Stopped, but 1 did not stop: #12 no answer');
  assert.deepEqual(planRunsMock.stop.mock.calls[0], ['p-1', 'r-1', { work: true }]);
}));

const PLANNER = 'session-planner-2';
const madePlan = () => {
  const plan = planFixture();
  return { ...plan, counts: { total: 3, done: 0, ready: 1 }, nodes: plan.nodes.map((node) => ({ ...node, status: 'new', pullRequests: [] })) };
};
const offerFixture = (choice: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
  items: [
    { id: 10, title: 'Service', step: 'queued', open: true, pullRequests: 0, selectable: true, checked: true },
    { id: 11, title: 'TypeSpec', step: 'waiting', waitsFor: [10], open: true, pullRequests: 0, selectable: true, checked: true },
    { id: 12, title: 'SDK', step: 'waiting', waitsFor: [11], open: true, pullRequests: 0, selectable: true, checked: true },
  ],
  places: [{ nodeId: NODE_ID, path: '/work/app', task: true }],
  choice: {
    how: {}, until: {}, session: { nodeId: NODE_ID, sessionId: PLANNER }, maxParallel: 2, updateItems: true, nodeId: NODE_ID, path: '/work/app',
    provider: 'claude', model: 'opus', effort: 'xhigh', permission: 'bypassPermissions', note: '', ...choice,
  },
  addedHows: [{ id: 'cloud', label: { zh: '改代码 · 云端', en: 'Code · Cloud' }, hint: { zh: '云端：云端的 agent 写代码。', en: 'Cloud: an agent in the cloud writes the code.' }, away: true }],
  run: null, ...extra,
});
const machineFixture = {
  machine: 'desk', startable: true,
  agents: { claude: { models: [{ value: 'opus', label: 'Opus', efforts: ['high', 'xhigh'], defaultEffort: 'high' }], defaultModel: 'opus', permissionModes: ['default', 'bypassPermissions'], defaultPermissionMode: 'default' } },
};

/** The chat of the session that made the plan, with the notice above it. */
async function openNotice() {
  sessionPullRequestsMock.mockImplementation(async () => jsonResponse({ success: true, data: { pullRequests: [], plans: [{ organization: 'contoso', id: 1 }], drives: [] } }));
  const openMapMock = vi.fn();
  function Chat() {
    return <PlanRunNotice sessionId={PLANNER} state={useSessionPullRequests(PLANNER)} onOpenMap={openMapMock} />;
  }
  const view = render(<Chat />);
  const notice = within(await screen.findByRole('region', { name: 'MCP tools in the cart' }));
  return { notice, openMapMock, view };
}

test('the chat of the session that made a plan carries it out, with settings the session fills in', () => throughPortal(async () => {
  deliveryPlansMock.mockImplementation(async () => jsonResponse({ projectId: 'p-1', plans: [madePlan()], pullRequests: [] }));
  planRunsMock.options.mockImplementation(async () => jsonResponse(offerFixture()));
  planRunsMock.machine.mockImplementation(async () => jsonResponse(machineFixture));
  planRunsMock.startDraft.mockImplementation(async () => jsonResponse({ draft: { state: 'running' } }));
  let answer: (value: Response) => void = () => undefined;
  planRunsMock.readDraft.mockImplementation(() => new Promise<Response>((resolve) => { answer = resolve; }));
  planRunsMock.save.mockImplementation(async () => jsonResponse({ run: { id: 'r-1', status: 'running' } }));
  const { notice, openMapMock } = await openNotice();
  notice.getByText(/not carried out yet, 3 item\(s\) left/);
  fireEvent.click(notice.getByRole('button', { name: 'See the graph' }));
  assert.equal(openMapMock.mock.calls.length, 1);

  fireEvent.click(notice.getByRole('button', { name: 'Carry out the plan…' }));
  const dialog = within(await screen.findByRole('dialog', { name: 'Carry out: MCP tools in the cart' }));
  await dialog.findByText('Items to do (3 chosen)');
  assert.deepEqual(planRunsMock.options.mock.calls[0], ['p-1', { organization: 'contoso', root: 1, node: NODE_ID, session: PLANNER }]);
  // Nothing about a machine or a folder: it is this session's.
  await dialog.findByText('Claude · Opus · xhigh · Full access');
  assert.equal(dialog.queryByLabelText('Where') === null, true);
  // It cannot start with settings that are still being written.
  await waitFor(() => assert.equal(planRunsMock.readDraft.mock.calls.length, 1));
  assert.equal((dialog.getByRole('button', { name: 'Filling in the settings…' }) as HTMLButtonElement).disabled, true);
  const { id } = planRunsMock.startDraft.mock.calls[0]![1] as { id: string };
  assert.deepEqual(planRunsMock.startDraft.mock.calls[0], ['p-1', { organization: 'contoso', root: 1, session: { nodeId: NODE_ID, sessionId: PLANNER }, id }]);
  assert.deepEqual(planRunsMock.readDraft.mock.calls[0], ['p-1', { node: NODE_ID, session: PLANNER, id }]);
  await act(async () => answer(jsonResponse({ draft: { state: 'done', note: 'Ask before merging.', how: { 10: 'cloud', 11: 'cloud', 12: 'operate' }, until: { 10: 'deployed', 11: 'merge' } } })));

  assert.equal((dialog.getByLabelText('Notes') as HTMLTextAreaElement).value, 'Ask before merging.');
  assert.deepEqual([10, 11, 12].map((item) => (dialog.getByLabelText(`How #${item} is done`) as HTMLSelectElement).value), ['cloud', 'cloud', 'operate']);
  assert.deepEqual([...(dialog.getByLabelText('How #10 is done') as HTMLSelectElement).options].map((option) => option.text), ['Code · here', 'Code · Cloud', 'Operation · here']);
  dialog.getByText(/^Here: .* Cloud: an agent in the cloud writes the code\. Operation: /);
  dialog.getByText('Can start · the next items wait for its rollout');
  // How many at a time is asked for what is done here only.
  dialog.getByLabelText(/Sessions at a time here/);
  fireEvent.click(dialog.getByRole('checkbox', { name: /SDK/ }));
  assert.equal(dialog.queryByLabelText(/Sessions at a time/) === null, true);
  fireEvent.click(dialog.getByRole('checkbox', { name: /SDK/ }));
  fireEvent.change(dialog.getByLabelText('How #11 is done'), { target: { value: 'local' } });
  fireEvent.change(dialog.getByLabelText('Notes'), { target: { value: 'Ask before merging. And be quick.' } });
  fireEvent.click(dialog.getByRole('button', { name: 'Carry it out' }));
  await waitFor(() => assert.equal(screen.queryByRole('dialog') === null, true));
  assert.deepEqual(planRunsMock.save.mock.calls[0], ['p-1', {
    organization: 'contoso', root: 1, items: [10, 11, 12], how: { 10: 'cloud', 11: 'local', 12: 'operate' }, until: { 10: 'deployed', 11: 'merge' },
    session: { nodeId: NODE_ID, sessionId: PLANNER }, maxParallel: 2, updateItems: true, nodeId: NODE_ID, path: '/work/app',
    provider: 'claude', model: 'opus', effort: 'xhigh', permission: 'bypassPermissions', note: 'Ask before merging. And be quick.',
  }]);
  await waitFor(() => assert.deepEqual(deliveryPlansMock.mock.calls.at(-1), [NODE_ID, PLANNER, true, ['contoso/1']]));

  // Opened again soon, the session is not asked twice; asked for it, it writes anew.
  fireEvent.click(notice.getByRole('button', { name: 'Carry out the plan…' }));
  await waitFor(() => assert.equal(planRunsMock.startDraft.mock.calls.length, 2));
  assert.equal((planRunsMock.startDraft.mock.calls[1]![1] as { id: string }).id, id);
  await waitFor(() => assert.equal(planRunsMock.readDraft.mock.calls.length, 2));
  await act(async () => answer(jsonResponse({ draft: { state: 'failed', error: 'usage limit' } })));
  assert.equal(screen.getByText('Could not be written: usage limit').getAttribute('role'), 'alert');
  assert.equal((screen.getByRole('button', { name: 'Carry it out' }) as HTMLButtonElement).disabled, false, 'the user can go on without');
  fireEvent.click(screen.getByRole('button', { name: 'Write anew' }));
  await waitFor(() => assert.equal(planRunsMock.startDraft.mock.calls.length, 3));
  assert.notEqual((planRunsMock.startDraft.mock.calls[2]![1] as { id: string }).id, id);
  fireEvent.click(screen.getByRole('button', { name: 'Fill them in myself' }));
  assert.equal((screen.getByLabelText('Notes') as HTMLTextAreaElement).disabled, false);
}));

test('a run that is not through keeps its settings, and a closed notice stays closed until the plan runs', () => throughPortal(async () => {
  const stopped = { ...madePlan(), run: { id: 'r-1', status: 'stopped', counts: { total: 3, done: 1 }, steps: [] } };
  deliveryPlansMock.mockImplementation(async () => jsonResponse({ projectId: 'p-1', plans: [stopped], pullRequests: [] }));
  planRunsMock.options.mockImplementation(async () => jsonResponse(offerFixture({ note: 'As agreed.', how: { 10: 'cloud' }, model: 'gone' }, { run: { id: 'r-1', status: 'stopped' } })));
  planRunsMock.machine.mockImplementation(async () => jsonResponse(machineFixture));
  const { notice, view } = await openNotice();
  fireEvent.click(notice.getByRole('button', { name: 'Go on…' }));
  const dialog = within(await screen.findByRole('dialog', { name: 'Go on with: MCP tools in the cart' }));
  assert.equal((await dialog.findByLabelText('Notes') as HTMLTextAreaElement).value, 'As agreed.');
  assert.equal((dialog.getByLabelText('How #10 is done') as HTMLSelectElement).value, 'cloud');
  assert.equal(planRunsMock.startDraft.mock.calls.length, 0);
  await dialog.findByText('Claude · Opus · xhigh · Full access');
  fireEvent.click(dialog.getByRole('button', { name: 'Change' }));
  assert.equal((dialog.getByLabelText('Model') as HTMLSelectElement).value, '', 'a model the machine no longer has is not asked for');
  fireEvent.change(dialog.getByLabelText('Permissions'), { target: { value: 'default' } });
  dialog.getByText(/Nobody watches these sessions/);
  fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));

  fireEvent.click(notice.getByRole('button', { name: 'Don\'t show this for the plan again' }));
  assert.equal(screen.queryByRole('region', { name: 'MCP tools in the cart' }) === null, true);
  view.unmount();
  deliveryPlansMock.mockImplementation(async () => jsonResponse({ projectId: 'p-1', plans: [{ ...stopped, run: { ...stopped.run, status: 'running', counts: { total: 3, done: 1, needsUser: 1 } } }], pullRequests: [] }));
  const again = await openNotice();
  await again.notice.findByText('Needs you 1');
  again.notice.getByText(/Carrying out the plan · 1\/3 items done/);

  // Through with the chosen items, the rest is offered.
  again.view.unmount();
  window.localStorage.clear();
  deliveryPlansMock.mockImplementation(async () => jsonResponse({ projectId: 'p-1', plans: [{ ...stopped, run: { ...stopped.run, status: 'done' } }], pullRequests: [] }));
  const more = await openNotice();
  await more.notice.findByText(/the chosen items are done, 3 left/);
  more.notice.getByRole('button', { name: 'Do more of it…' });
}));

test('a session in no project says why its plan cannot be carried out from here', () => throughPortal(async () => {
  sessionPullRequestsMock.mockImplementation(async () => jsonResponse({ success: true, data: { pullRequests: [], plans: [{ organization: 'contoso', id: 1 }], drives: [] } }));
  deliveryPlansMock.mockImplementation(async () => jsonResponse({ plans: [madePlan()], pullRequests: [] }));
  renderWorkspace({ ...SESSION, id: 'session-homeless' });
  await openMap(0);
  await screen.findByText(/This session is in no project/);
  assert.equal(screen.queryByRole('button', { name: 'Carry out the plan…' }) === null, true);
}));

test('the session that made a plan shows it before anything of it has a PR', () => throughPortal(async () => {
  sessionPullRequestsMock.mockImplementation(async () => jsonResponse({
    success: true, data: { pullRequests: [], plans: [{ organization: 'contoso', id: 1 }, { organization: 'contoso' }, null], drives: [] },
  }));
  const nodes = planFixture().nodes.map((node) => ({ ...node, status: 'new', pullRequests: [] }));
  const fixture = { ...planFixture(), nodes };
  deliveryPlansMock.mockImplementation(async () => jsonResponse({
    projectId: 'p-1', plans: [fixture, { ...fixture, root: { ...fixture.root, id: 2, title: 'Another new plan' } }], pullRequests: [],
  }));
  const planner = { ...SESSION, id: 'session-planner' };
  renderWorkspace(planner);
  await openMap(0);
  const graph = within(await screen.findByRole('group', { name: 'What waits for what in MCP tools in the cart' }));
  graph.getByRole('button', { name: '#12 SDK, Not started' });
  assert.equal(screen.queryByText('Another new plan') === null, true, 'a plan of another session is not its work');
  await waitFor(() => assert.deepEqual(deliveryPlansMock.mock.calls.at(-1), [NODE_ID, planner.id, false, ['contoso/1']]));
}));

test('opens the item of the step the project page asked for', () => throughPortal(async () => {
  sessionPullRequestsMock.mockImplementation(async () => jsonResponse({ success: true, data: { pullRequests: PLANNED_PRS, drives: [driveFixture()] } }));
  deliveryPlansMock.mockImplementation(async () => jsonResponse({ plans: [planFixture()], pullRequests: [] }));
  function Requested() {
    const state = useSessionPullRequests('session-asked');
    const [request, setRequest] = useState<{ prUrl: string; step: string } | null>({ prUrl: PLANNED_PRS[0]!.url, step: 'rollout' });
    return <DeliveryMap sessionId="session-asked" state={state} request={request} onRequestShown={() => setRequest(null)} />;
  }
  render(<Requested />);
  within(await screen.findByRole('region', { name: 'Service' })).getByRole('article', { name: '#950 Service PR' });
  await screen.findByRole('complementary');
}));

test('shows every PR as a lane when there is no plan, or none that could be read', () => throughPortal(async () => {
  sessionPullRequestsMock.mockImplementation(async () => jsonResponse({ success: true, data: { pullRequests: PLANNED_PRS, drives: [] } }));
  deliveryPlansMock.mockImplementation(async () => jsonResponse({ plans: [], pullRequests: [] }));
  const other = { ...SESSION, id: 'session-unplanned' };
  const { unmount } = renderWorkspace(other);
  await openMap(4);
  await screen.findByRole('article', { name: '#950 Service PR' });
  assert.equal(screen.getAllByRole('article').length, 4);
  screen.getByText(/split these PRs into work items/);
  unmount();

  deliveryPlansMock.mockImplementation(async () => jsonResponse({ error: '主节点暂时不可用' }, 503));
  renderWorkspace({ ...SESSION, id: 'session-unread' });
  await openMap(4);
  await screen.findByText('The graph could not be read: 主节点暂时不可用');
  assert.equal(screen.getAllByRole('article').length, 4);
  assert.equal(screen.queryByText(/split these PRs/) === null, true);
}));

test('a background session shows the graph of the PR it drives', () => throughPortal(async () => {
  sessionPullRequestsMock.mockImplementation(async () => jsonResponse({ success: true, data: { pullRequests: [], drives: [] } }));
  deliveryPlansMock.mockImplementation(async () => jsonResponse({
    plans: [planFixture()],
    pullRequests: [{
      url: PLANNED_PRS[1]!.url, platform: 'github', number: 42, title: 'TypeSpec PR', status: liveStatus({ ciFailed: 1 }),
      sessions: [{ nodeId: NODE_ID, sessionId: 'its-owner', role: 'created' }, { nodeId: NODE_ID, sessionId: 'session-worker', role: 'worker' }],
    }],
  }));
  renderWorkspace({ ...SESSION, id: 'session-worker' });
  await openMap(0);
  await screen.findByRole('group', { name: 'What waits for what in MCP tools in the cart' });
  within(screen.getByRole('region', { name: 'TypeSpec' })).getByText('In another session');
  assert.equal(screen.queryByRole('article') === null, true);
}));

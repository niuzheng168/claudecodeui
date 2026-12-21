import assert from 'node:assert/strict';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import type { Project, ProjectSession, ServerEvent } from '@/shared/types';

type WsListener = (event: ServerEvent) => void;

const wsListeners = new Set<WsListener>();
const sessionPullRequestsMock = vi.fn();
const startPrAutoDriveMock = vi.fn();
const stopPrAutoDriveMock = vi.fn();
const checkPrAutoDriveMock = vi.fn();
const linkPullRequestsMock = vi.fn();
const unlinkPullRequestMock = vi.fn();
const setReviewRequestMock = vi.fn();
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

// The background-work menu beside the PR menu reads which sessions are busy.
vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useProcessingSessions: () => new Map(),
}));

vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      sessionPullRequests: (...args: unknown[]) => sessionPullRequestsMock(...args),
      startPrAutoDrive: (...args: unknown[]) => startPrAutoDriveMock(...args),
      stopPrAutoDrive: (...args: unknown[]) => stopPrAutoDriveMock(...args),
      checkPrAutoDrive: (...args: unknown[]) => checkPrAutoDriveMock(...args),
      linkSessionPullRequests: (...args: unknown[]) => linkPullRequestsMock(...args),
      unlinkSessionPullRequest: (...args: unknown[]) => unlinkPullRequestMock(...args),
      setPrAutoDriveReviewRequest: (...args: unknown[]) => setReviewRequestMock(...args),
      prReviewChat: (...args: unknown[]) => reviewChatMock(...args),
      setPrReviewChat: (...args: unknown[]) => setReviewChatMock(...args),
      clearPrReviewChat: async () => new Response(JSON.stringify({ success: true, data: { chat: null } }), { status: 200 }),
      sessionChildren: async () => new Response(JSON.stringify({ success: true, data: { sessions: [] } }), { status: 200 }),
    },
  },
}));

const { default: WorkspaceHeader } = await import('@/modules/project-workspace/WorkspaceHeader');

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

function renderHeader(selectedSession: ProjectSession | null, onOpenSession?: (sessionId: string) => void) {
  return render(
    <WorkspaceHeader
      onOpenSession={onOpenSession}
      activeTab="chat"
      setActiveTab={() => undefined}
      selectedProject={PROJECT}
      selectedSession={selectedSession}
      shouldShowTasksTab={false}
      shouldShowBrowserTab={false}
      isMobile={false}
      onMenuClick={() => undefined}
      onRenameSession={async () => true}
    />,
  );
}

beforeEach(() => {
  wsListeners.clear();
  sessionPullRequestsMock.mockReset();
  startPrAutoDriveMock.mockReset();
  stopPrAutoDriveMock.mockReset();
  checkPrAutoDriveMock.mockReset();
  linkPullRequestsMock.mockReset();
  unlinkPullRequestMock.mockReset();
  setReviewRequestMock.mockReset();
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
});

test('does not render the PR menu when no session is selected', () => {
  renderHeader(null);
  assert.equal(screen.queryByRole('button', { name: /Pull requests created in this session/i }), null);
  assert.equal(sessionPullRequestsMock.mock.calls.length, 0);
});

test('keeps the PR popover inside a phone viewport and realigns it on rotation', async () => {
  vi.stubGlobal('innerWidth', 384);
  vi.stubGlobal('innerHeight', 788);
  sessionPullRequestsMock.mockImplementation(async () =>
    jsonResponse({ success: true, data: { pullRequests: [] } }),
  );
  renderHeader(SESSION);
  // Opening the menu removes the tooltip wrapper and remounts the button.
  const getTrigger = () => screen.getByRole('button', { name: /Pull requests created in this session/i });
  getTrigger().getBoundingClientRect = () => new DOMRect(190, 48, 78, 32);
  fireEvent.click(getTrigger());

  const menu = await screen.findByRole('region', { name: /Session Pull Requests/i });
  assert.equal(menu.style.left, '8px');
  assert.equal(menu.style.width, '368px');

  vi.stubGlobal('innerWidth', 788);
  vi.stubGlobal('innerHeight', 384);
  getTrigger().getBoundingClientRect = () => new DOMRect(590, 12, 78, 32);
  fireEvent.resize(window);
  assert.equal(parseFloat(menu.style.left) + parseFloat(menu.style.width), 668);
  assert.equal(parseFloat(menu.style.top) + parseFloat(menu.style.maxHeight), 376);
});

test('renders the PR menu in the chat group of the tab bar and lists both GitHub and ADO PRs', async () => {
  sessionPullRequestsMock.mockImplementation(async () =>
    jsonResponse({
      success: true,
      data: {
        pullRequests: [
          {
            url: 'https://dev.azure.com/contoso/Engineering/_git/portal/pullrequest/901',
            platform: 'ado',
            number: 901,
            title: 'Add ADO telemetry',
            repository: 'Engineering/portal',
            isDraft: true,
            createdAt: '2026-12-01T10:30:00.000Z',
          },
          {
            url: 'https://github.com/acme/codey/pull/42',
            platform: 'github',
            number: 42,
            title: 'Show session PRs in header',
            repository: 'acme/codey',
            isDraft: false,
            createdAt: '2026-12-01T10:00:00.000Z',
          },
        ],
      },
    }),
  );

  renderHeader(SESSION);

  const trigger = await screen.findByRole('button', {
    name: /Pull requests created in this session \(2\)/i,
  });

  // The PR menu sits in the tab bar's chat group: after Chat, before Files.
  const tabBar = screen.getByRole('tablist', { name: /Workspace views/i });
  assert.ok(tabBar.contains(trigger), 'the PR menu is inside the tab bar');
  const chatTab = screen.getByRole('tab', { name: /^Chat$/i });
  const filesTab = screen.getByRole('tab', { name: /^Files$/i });
  assert.ok(Boolean(chatTab.compareDocumentPosition(trigger) & Node.DOCUMENT_POSITION_FOLLOWING), 'after the Chat tab');
  assert.ok(Boolean(filesTab.compareDocumentPosition(trigger) & Node.DOCUMENT_POSITION_PRECEDING), 'before the Files tab');
  // The terminal and source control views have no tab any more.
  assert.equal(screen.queryByRole('tab', { name: /Source Control/i }), null);
  assert.equal(screen.queryByRole('tab', { name: /Shell|Terminal/i }), null);
  assert.ok(screen.getByRole('button', { name: /Background work/i }), 'the background-work menu is beside it');

  fireEvent.click(trigger);

  const adoLink = await screen.findByRole('link', { name: /ADO #901 Add ADO telemetry/i });
  assert.equal(
    adoLink.getAttribute('href'),
    'https://dev.azure.com/contoso/Engineering/_git/portal/pullrequest/901',
  );
  assert.equal(adoLink.getAttribute('target'), '_blank');
  assert.equal(adoLink.getAttribute('rel'), 'noopener noreferrer');

  const githubLink = screen.getByRole('link', { name: /GitHub #42 Show session PRs in header/i });
  assert.equal(githubLink.getAttribute('href'), 'https://github.com/acme/codey/pull/42');
  assert.ok(screen.getByText('Draft'));

  fireEvent.keyDown(document, { key: 'Escape' });
  await waitFor(() => {
    assert.equal(screen.queryByRole('region', { name: /Session Pull Requests/i }), null);
  });
});

test('refreshes automatically when a PR creation tool_result arrives over WebSocket', async () => {
  sessionPullRequestsMock
    .mockResolvedValueOnce(jsonResponse({ success: true, data: { pullRequests: [] } }))
    .mockResolvedValueOnce(
      jsonResponse({
        success: true,
        data: {
          pullRequests: [
            {
              url: 'https://github.com/acme/codey/pull/55',
              platform: 'github',
              number: 55,
              title: 'Live created PR',
              repository: 'acme/codey',
            },
          ],
        },
      }),
    );

  renderHeader(SESSION);
  await screen.findByRole('button', { name: /Pull requests created in this session$/i });

  await act(async () => {
    for (const listener of wsListeners) {
      listener({
        kind: 'tool_result',
        sessionId: SESSION.id,
        content: 'https://github.com/acme/codey/pull/55',
      } as ServerEvent);
    }
  });

  await screen.findByRole('button', { name: /Pull requests created in this session \(1\)/i });
});

test('treats older-node 404 responses as an empty state without showing an error', async () => {
  sessionPullRequestsMock.mockImplementation(async () => new Response('Not Found', { status: 404 }));

  renderHeader(SESSION);
  const trigger = await screen.findByRole('button', { name: /Pull requests created in this session/i });
  fireEvent.click(trigger);

  await screen.findByText(/No pull requests created in this session/i);
});

test('starts and stops PR Auto-Drive from the PR popover and refreshes on pr_auto_drive_changed', async () => {
  const prUrl = 'https://dev.azure.com/contoso/Platform/_git/orchestrator/pullrequest/48468';
  sessionPullRequestsMock.mockImplementation(async () =>
    jsonResponse({
      success: true,
      data: {
        pullRequests: [
          {
            url: prUrl,
            platform: 'ado',
            number: 48468,
            title: 'Sideband attach',
            repository: 'Platform/orchestrator',
          },
        ],
        drives: [],
      },
    }),
  );

  startPrAutoDriveMock.mockResolvedValueOnce(
    jsonResponse({
      success: true,
      data: {
        drive: {
          id: 'drive-1',
          sessionId: SESSION.id,
          prUrl,
          platform: 'ado',
          prNumber: 48468,
          status: 'watching',
          config: { fixCi: true, addressComments: true, resolveConflicts: true, autoMerge: true },
          wakeups: 1,
          maxWakeups: 10,
          lastCheckedAt: '2026-12-02T10:00:00.000Z',
          lastWakeupAt: '2026-12-02T10:00:00.000Z',
          lastSummary: {
            prState: 'open',
            isDraft: false,
            hasConflicts: false,
            ciPending: 1,
            ciFailed: 0,
            ciPassed: 2,
            unresolvedComments: 3,
            approvalSatisfied: false,
            autoMergeEnabled: false,
            failingChecks: [],
            pendingChecks: ['Build'],
            detail: 'Waiting on 1 CI check(s)…',
          },
          lastError: null,
          createdAt: '2026-12-02T10:00:00.000Z',
          updatedAt: '2026-12-02T10:00:00.000Z',
        },
      },
    }),
  );

  stopPrAutoDriveMock.mockResolvedValueOnce(
    jsonResponse({
      success: true,
      data: {
        drives: [
          {
            id: 'drive-1',
            sessionId: SESSION.id,
            prUrl,
            platform: 'ado',
            prNumber: 48468,
            status: 'stopped',
            config: { fixCi: true, addressComments: true, resolveConflicts: true, autoMerge: true },
            wakeups: 1,
            maxWakeups: 10,
            lastCheckedAt: '2026-12-02T10:00:00.000Z',
            lastWakeupAt: '2026-12-02T10:00:00.000Z',
            lastSummary: null,
            lastError: null,
            createdAt: '2026-12-02T10:00:00.000Z',
            updatedAt: '2026-12-02T10:01:00.000Z',
          },
        ],
      },
    }),
  );

  renderHeader(SESSION);
  const trigger = await screen.findByRole('button', { name: /Pull requests created in this session \(1\)/i });
  fireEvent.click(trigger);

  const driveButton = await screen.findByRole('button', { name: /Auto-Land/i });
  fireEvent.click(driveButton);

  await screen.findByText(/Watching/i);
  await screen.findByText(/3 comments/i);
  assert.equal(startPrAutoDriveMock.mock.calls.length, 1);

  const stopButton = await screen.findByRole('button', { name: /Stop Auto-Land/i });
  fireEvent.click(stopButton);

  await screen.findByText(/Stopped/i);
  assert.equal(stopPrAutoDriveMock.mock.calls.length, 1);
});

test('fetches live status on open/refresh, renders Conflict and Completed/Merged badges, and hides start button on terminal PRs', async () => {
  sessionPullRequestsMock.mockImplementation(async (_sessionId: string, opts?: { includeStatus?: boolean; refresh?: boolean }) =>
    jsonResponse({
      success: true,
      data: {
        pullRequests: [
          {
            url: 'https://dev.azure.com/contoso/Engineering/_git/portal/pullrequest/901',
            platform: 'ado',
            number: 901,
            title: 'Completed ADO PR',
            repository: 'Engineering/portal',
            isDraft: false,
            ...(opts?.includeStatus
              ? {
                status: {
                  state: 'merged',
                  isDraft: false,
                  hasConflicts: false,
                  ciPending: 0,
                  ciFailed: 0,
                  ciPassed: 2,
                  unresolvedComments: 0,
                  approvalSatisfied: true,
                  approvalDetail: 'approved',
                  autoMergeEnabled: true,
                },
              }
              : {}),
          },
          {
            url: 'https://github.com/acme/codey/pull/88',
            platform: 'github',
            number: 88,
            title: 'Conflicting GitHub PR',
            repository: 'acme/codey',
            isDraft: false,
            ...(opts?.includeStatus
              ? {
                status: {
                  state: 'open',
                  isDraft: false,
                  hasConflicts: true,
                  ciPending: 0,
                  ciFailed: 1,
                  ciPassed: 3,
                  unresolvedComments: 2,
                  approvalSatisfied: false,
                  approvalDetail: 'CHANGES_REQUESTED',
                  autoMergeEnabled: false,
                },
              }
              : {}),
          },
        ],
        drives: [],
      },
    }),
  );

  renderHeader(SESSION);
  const trigger = await screen.findByRole('button', { name: /Pull requests created in this session \(2\)/i });

  // Initial load should use fast path without includeStatus.
  assert.equal(sessionPullRequestsMock.mock.calls.length, 1);
  assert.equal((sessionPullRequestsMock.mock.calls[0]?.[1] as { includeStatus?: boolean } | undefined)?.includeStatus, undefined);

  // Opening the popover requests live status.
  fireEvent.click(trigger);

  await screen.findByText('Completed');
  await screen.findByText('Conflict');
  await screen.findByText('1 CI failed');
  await screen.findByText('2 comments');
  await screen.findByText('Changes requested');

  const openCallOpts = sessionPullRequestsMock.mock.calls[1]?.[1] as { includeStatus?: boolean; refresh?: boolean } | undefined;
  assert.equal(openCallOpts?.includeStatus, true);
  assert.equal(openCallOpts?.refresh, undefined);

  // Only the open conflicting PR should render the Auto-Land start button; the Completed PR must not.
  const startButtons = screen.getAllByRole('button', { name: /Auto-Land/i });
  assert.equal(startButtons.length, 1);

  // Clicking the manual refresh button forces a fresh status check.
  const refreshButton = screen.getByRole('button', { name: /Refresh pull requests and status/i });
  fireEvent.click(refreshButton);
  await waitFor(() => {
    const refreshOpts = sessionPullRequestsMock.mock.calls.at(-1)?.[1] as { includeStatus?: boolean; refresh?: boolean } | undefined;
    assert.equal(refreshOpts?.includeStatus, true);
    assert.equal(refreshOpts?.refresh, true);
  });
});

test('Chinese locales use official party/government terminology instead of 上岸/护送 for PR Auto-Drive', async () => {
  const { default: zhCN } = await import('@/modules/i18n/locales/zh-CN/common.json');
  const { default: zhTW } = await import('@/modules/i18n/locales/zh-TW/common.json');

  assert.equal(zhCN.sessionPullRequests.autoDrive.start, '统筹推进');
  assert.equal(zhCN.sessionPullRequests.autoDrive.status.driving, '攻坚克难中…');
  assert.equal(zhCN.sessionPullRequests.autoDrive.status.watching, '有序推进');
  assert.equal(zhCN.sessionPullRequests.autoDrive.status.waitingApproval, '待批复');
  assert.equal(zhCN.sessionPullRequests.autoDrive.status.merged, '顺利收官');
  assert.equal(zhCN.sessionPullRequests.autoDrive.status.error, '请示汇报');
  assert.equal(zhCN.sessionPullRequests.status.conflict, '存在冲突');
  assert.equal(zhCN.sessionPullRequests.status.completed, '已完成');

  assert.equal(zhTW.sessionPullRequests.autoDrive.start, '統籌推進');
  assert.equal(zhTW.sessionPullRequests.autoDrive.status.driving, '攻堅克難中…');
  assert.equal(zhTW.sessionPullRequests.autoDrive.status.watching, '有序推進');
  assert.equal(zhTW.sessionPullRequests.autoDrive.status.waitingApproval, '待批覆');
  assert.equal(zhTW.sessionPullRequests.autoDrive.status.merged, '順利收官');
  assert.equal(zhTW.sessionPullRequests.status.conflict, '存在衝突');
  assert.equal(zhTW.sessionPullRequests.status.completed, '已完成');

  assert.doesNotMatch(JSON.stringify(zhCN.sessionPullRequests), /上岸|护送|清障/);
  assert.doesNotMatch(JSON.stringify(zhTW.sessionPullRequests), /上岸|護送|清障/);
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
  const older = renderHeader(SESSION);
  fireEvent.click(await screen.findByRole('button', { name: /Pull requests created in this session \(1\)/i }));
  await screen.findByRole('button', { name: /^Auto-Land$/i });
  assert.equal(screen.queryByRole('button', { name: /Land & verify rollout/i }), null);
  older.unmount();

  features = ['background-worker', 'deploy-tracking'];
  renderHeader(SESSION);
  fireEvent.click(await screen.findByRole('button', { name: /Pull requests created in this session \(1\)/i }));
  fireEvent.click(await screen.findByRole('button', { name: /Land & verify rollout/i }));
  await waitFor(() => assert.equal(startPrAutoDriveMock.mock.calls.length, 1));
  const [, body] = startPrAutoDriveMock.mock.calls[0] as [string, { prUrl: string; config?: { trackDeployment?: boolean } }];
  assert.equal(body.prUrl, prUrl);
  assert.equal(body.config?.trackDeployment, true);
});

test('shows the rollout rings of a merged PR and opens its background session', async () => {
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

  renderHeader(SESSION, (id) => opened.push(id));
  fireEvent.click(await screen.findByRole('button', { name: /Pull requests created in this session \(1\)/i }));

  await screen.findByText('Following rollout');
  screen.getByText('TIP verified, Canary rolling out');
  // When it looks again and until when it follows the rollout; no count of checks.
  screen.getByText(/^Next check .+ · until .+$/);
  assert.equal(screen.queryByText(/\d+ checks/), null);
  const rings = screen.getByRole('list', { name: 'Deployment rings' });
  assert.match(rings.textContent ?? '', /TIP.*verified.*E2E passed/);
  assert.match(rings.textContent ?? '', /Canary.*rolling out/);
  assert.match(rings.textContent ?? '', /Prod.*not yet/);
  screen.getByRole('link', { name: 'Open TIP' });

  fireEvent.click(screen.getByRole('button', { name: /Stop verifying/i }));
  await screen.findByText('Paused');
  assert.equal(stopPrAutoDriveMock.mock.calls.length, 1);

  fireEvent.click(await screen.findByRole('button', { name: /Background session/i }));
  assert.deepEqual(opened, ['worker-950']);
});

test('links PRs to the session by hand, reports what was not a PR link, and unlinks them', async () => {
  const linkedUrl = 'https://dev.azure.com/msdata/Vienna/_git/vienna/pullrequest/2500423';
  let linked = false;
  sessionPullRequestsMock.mockImplementation(async () =>
    jsonResponse({
      success: true,
      data: {
        pullRequests: linked
          ? [{ url: linkedUrl, platform: 'ado', number: 2500423, title: 'MCP tools in delegation', repository: 'vienna', source: 'linked' }]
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

  renderHeader(SESSION);
  fireEvent.click(await screen.findByRole('button', { name: /Pull requests created in this session/i }));
  const input = await screen.findByRole('textbox', { name: /Paste PR links/i });
  fireEvent.change(input, { target: { value: `${linkedUrl}\nnope` } });
  fireEvent.click(screen.getByRole('button', { name: /^Link$/ }));

  await screen.findByText(/Not PR links: nope/);
  assert.deepEqual(linkPullRequestsMock.mock.calls[0], [SESSION.id, [linkedUrl, 'nope']]);
  await screen.findByRole('link', { name: /ADO #2500423 MCP tools in delegation/i });
  assert.ok(screen.getByText('Linked'));
  assert.equal((input as HTMLInputElement).value, '');

  fireEvent.click(screen.getByRole('button', { name: /Unlink from this session/i }));
  // Compare booleans: a failed assert.equal on a jsdom element inspects the whole window and runs out of memory.
  await waitFor(() => {
    assert.equal(screen.queryByRole('link', { name: /ADO #2500423/i }) === null, true);
  });
  assert.deepEqual(unlinkPullRequestMock.mock.calls[0], [SESSION.id, linkedUrl]);
});

test('hides linking and the Teams review chat on nodes that do not offer them', async () => {
  sessionPullRequestsMock.mockImplementation(async () =>
    jsonResponse({ success: true, data: { pullRequests: [], drives: [], driveFeatures: ['background-worker', 'deploy-tracking'] } }),
  );
  renderHeader(SESSION);
  fireEvent.click(await screen.findByRole('button', { name: /Pull requests created in this session/i }));
  await screen.findByText(/No pull requests created in this session/i);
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
          { url: pendingUrl, platform: 'ado', number: 77, title: 'Attach calls' },
          { url: sentUrl, platform: 'ado', number: 78, title: 'Detach calls' },
        ],
        drives: [
          drive(pendingUrl, 77),
          drive(sentUrl, 78, {
            reviewRequest: {
              state: 'sent',
              at: '2026-12-15T08:05:00.000Z',
              chatTopic: 'Voice agent automated PR review',
              messageUrl: 'https://teams.microsoft.com/l/message/19%3Areview%40thread.v2/1797',
            },
          }),
        ],
        driveFeatures: ['background-worker', 'deploy-tracking', 'review-request', 'pr-links'],
      },
    }),
  );
  reviewChatMock.mockImplementation(async () =>
    jsonResponse({ success: true, data: { chat: { chatId: '19:review@thread.v2', topic: 'Voice agent automated PR review' }, available: true } }),
  );
  setReviewRequestMock.mockImplementation(async () =>
    jsonResponse({ success: true, data: { drive: drive(pendingUrl, 77, { config: { fixCi: true, addressComments: true, resolveConflicts: true, autoMerge: true, trackDeployment: false, requestReview: false } }) } }),
  );
  setReviewChatMock.mockImplementation(async () =>
    jsonResponse({ success: true, data: { chat: { chatId: '19:other@thread.v2', topic: 'Other reviews' } } }),
  );

  renderHeader(SESSION);
  fireEvent.click(await screen.findByRole('button', { name: /Pull requests created in this session \(2\)/i }));

  await screen.findByText(/Once CI passes and it needs approval, ask for review in Teams "Voice agent automated PR review"/);
  const sent = screen.getByText(/Review requested in Teams "Voice agent automated PR review"/);
  assert.ok(sent);
  assert.equal(
    screen.getByRole('link', { name: /Open message/i }).getAttribute('href'),
    'https://teams.microsoft.com/l/message/19%3Areview%40thread.v2/1797',
  );

  fireEvent.click(screen.getByRole('button', { name: /Don't post/i }));
  await screen.findByText(/Not asking for review in Teams/);
  assert.deepEqual(setReviewRequestMock.mock.calls[0], [SESSION.id, pendingUrl, false]);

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
  renderHeader(SESSION);
  fireEvent.click(await screen.findByRole('button', { name: /Pull requests created in this session \(1\)/i }));
  await screen.findByText(/No Teams review chat is set on this machine/);
  fireEvent.click(screen.getByRole('button', { name: /^Set it$/ }));
  assert.ok(await screen.findByRole('textbox', { name: /Group chat name/i }));
});

test('matches ADO *.visualstudio.com PRs against canonical dev.azure.com Auto-Drive records', async () => {
  const viennaVstsUrl = 'https://msdata.visualstudio.com/Vienna/_git/vienna/pullrequest/2519444';
  const viennaCanonicalUrl = 'https://dev.azure.com/msdata/Vienna/_git/vienna/pullrequest/2519444';
  const speedmeVstsUrl = 'https://speedme.visualstudio.com/DefaultCollection/VoiceAgent/_git/orchestrator/pullrequest/50892';
  const speedmeCanonicalUrl = 'https://dev.azure.com/speedme/VoiceAgent/_git/orchestrator/pullrequest/50892';

  const viennaDrive = driveFixture({
    id: 'drive-vienna',
    prUrl: viennaCanonicalUrl,
    prNumber: 2519444,
    status: 'watching',
    workerSessionId: 'worker-vienna',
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
  const speedmeDrive = driveFixture({
    id: 'drive-speedme',
    prUrl: speedmeCanonicalUrl,
    prNumber: 50892,
    status: 'driving',
    workerSessionId: 'worker-speedme',
    deploy: null,
    lastSummary: null,
  });

  sessionPullRequestsMock.mockImplementation(async () =>
    jsonResponse({
      success: true,
      data: {
        pullRequests: [
          { url: viennaVstsUrl, platform: 'ado', number: 2519444, title: 'Vienna PR', repository: 'vienna' },
          { url: speedmeVstsUrl, platform: 'ado', number: 50892, title: 'Orchestrator PR', repository: 'VoiceAgent/orchestrator' },
        ],
        drives: [viennaDrive, speedmeDrive],
        driveFeatures: ['background-worker', 'deploy-tracking'],
      },
    }),
  );
  stopPrAutoDriveMock.mockResolvedValueOnce(
    jsonResponse({
      success: true,
      data: {
        drives: [
          { ...viennaDrive, status: 'stopped' },
          speedmeDrive,
        ],
      },
    }),
  );

  const opened: string[] = [];
  renderHeader(SESSION, (id) => opened.push(id));
  fireEvent.click(await screen.findByRole('button', { name: /Pull requests created in this session \(2\)/i }));

  await screen.findByText(/Watching/i);
  await screen.findByText(/Fixing PR/i);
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
  assert.deepEqual(opened, ['worker-vienna']);
});


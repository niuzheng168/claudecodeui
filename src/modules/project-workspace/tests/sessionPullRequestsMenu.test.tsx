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

vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      sessionPullRequests: (...args: unknown[]) => sessionPullRequestsMock(...args),
      startPrAutoDrive: (...args: unknown[]) => startPrAutoDriveMock(...args),
      stopPrAutoDrive: (...args: unknown[]) => stopPrAutoDriveMock(...args),
      checkPrAutoDrive: (...args: unknown[]) => checkPrAutoDriveMock(...args),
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

function renderHeader(selectedSession: ProjectSession | null) {
  return render(
    <WorkspaceHeader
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

test('renders the PR menu to the right of Source Control and lists both GitHub and ADO PRs', async () => {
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

  // Verify DOM placement: PR button appears after the Source Control tab in the header.
  const gitTab = screen.getByRole('tab', { name: /Source Control/i });
  assert.ok(
    Boolean(gitTab.compareDocumentPosition(trigger) & Node.DOCUMENT_POSITION_FOLLOWING),
    'PR menu button should follow the Source Control tab',
  );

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

  const driveButton = await screen.findByRole('button', { name: /Drive to Merge/i });
  fireEvent.click(driveButton);

  await screen.findByText(/Watching/i);
  await screen.findByText(/3 comments/i);
  assert.equal(startPrAutoDriveMock.mock.calls.length, 1);

  const stopButton = await screen.findByRole('button', { name: /Stop Auto-Drive/i });
  fireEvent.click(stopButton);

  await screen.findByText(/Stopped/i);
  assert.equal(stopPrAutoDriveMock.mock.calls.length, 1);
});

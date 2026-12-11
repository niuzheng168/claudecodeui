import assert from 'node:assert/strict';

import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import type { PrAutoDriveState, ProjectSession, ServerEvent, SessionActivity } from '@/shared/types';
import type { SessionBackgroundWork } from '@/modules/chat';

/**
 * The header's background-work menu: one place to find what the open session
 * has going on — its agents, workflows and backgrounded commands, the tasks it
 * scheduled, the sessions started under it and its PR drives.
 */

type WsListener = (event: ServerEvent) => void;
const wsListeners = new Set<WsListener>();
const sessionChildrenMock = vi.fn();
let activity = new Map<string, SessionActivity>();
let work: SessionBackgroundWork | null = null;

// One identity, as the real context keeps: a new `subscribe` would re-run every subscriber's effect.
const wsContextValue = {
  subscribe: (listener: WsListener) => {
    wsListeners.add(listener);
    return () => {
      wsListeners.delete(listener);
    };
  },
};

vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => wsContextValue,
}));

vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useProcessingSessions: () => activity,
}));

vi.mock('@/shared/api', () => ({
  api: { providers: { sessionChildren: (...args: unknown[]) => sessionChildrenMock(...args) } },
}));

vi.mock('@/modules/chat', () => ({
  useSessionBackgroundWork: () => work,
  useBackgroundTaskStops: () => ({ stopping: new Set(['task-stopping']), ended: new Set(), hidden: new Set() }),
}));

const { default: BackgroundWorkMenu } = await import('@/modules/project-workspace/BackgroundWorkMenu');

const SESSION_ID = 'session-parent';

function childrenResponse(sessions: unknown[]): Response {
  return new Response(JSON.stringify({ success: true, data: { sessions } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

function drive(overrides: Partial<PrAutoDriveState>): PrAutoDriveState {
  return {
    id: 'drive-1',
    sessionId: SESSION_ID,
    prUrl: 'https://dev.azure.com/o/p/_git/r/pullrequest/77',
    platform: 'ado',
    prNumber: 77,
    repository: 'r',
    title: 'Attach voice calls',
    status: 'watching',
    config: { fixCi: true, addressComments: true, resolveConflicts: true, autoMerge: true, trackDeployment: false },
    wakeups: 0,
    maxWakeups: 10,
    lastCheckedAt: null,
    lastWakeupAt: null,
    lastSummary: null,
    lastError: null,
    workerSessionId: null,
    workerBusy: false,
    deploy: null,
    createdAt: '2026-12-10 02:41:21',
    updatedAt: '2026-12-10 15:23:11',
    ...overrides,
  } as PrAutoDriveState;
}

function renderMenu(options: {
  drives?: PrAutoDriveState[];
  projectSessions?: ProjectSession[];
  onOpenSession?: (sessionId: string) => void;
  onShowChat?: () => void;
} = {}) {
  return render(
    <BackgroundWorkMenu
      sessionId={SESSION_ID}
      projectSessions={options.projectSessions ?? []}
      drives={options.drives ?? []}
      onOpenSession={options.onOpenSession}
      onShowChat={options.onShowChat ?? (() => undefined)}
    />,
  );
}

beforeEach(() => {
  wsListeners.clear();
  sessionChildrenMock.mockReset();
  sessionChildrenMock.mockImplementation(async () => childrenResponse([]));
  activity = new Map();
  work = null;
});

afterEach(() => {
  vi.useRealTimers();
});

test('counts what runs now — the session\'s tasks and its busy child sessions — and lists each with what it can do', async () => {
  const view = vi.fn();
  const reveal = vi.fn();
  const stop = vi.fn();
  const onShowChat = vi.fn();
  const onOpenSession = vi.fn();
  work = {
    running: [
      { key: 'toolu_agent', taskId: 'agent-1', canStop: true, kind: 'Agent', name: 'Survey the repo', progress: '12 tools', title: 'Agent · Survey the repo', status: 'running', view, open: reveal },
      { key: 'toolu_bash', taskId: 'task-stopping', canStop: true, kind: 'Command', name: 'npm test', progress: '', title: 'Command · npm test', status: 'running' },
    ],
    finished: [
      { key: 'toolu_done', taskId: 'agent-0', canStop: false, kind: 'Agent', name: 'Find the bug', progress: '', title: 'Agent · Find the bug', status: 'completed', view },
      { key: 'toolu_failed', canStop: false, kind: 'Workflow', name: 'audit', progress: '', title: 'Workflow · audit', status: 'failed' },
    ],
    stop,
  };
  activity = new Map<string, SessionActivity>([
    [SESSION_ID, { statusText: null, canInterrupt: false, startedAt: 1, background: true, scheduled: [{ id: 'cron-1', schedule: '*/5 * * * *', recurring: true, prompt: 'check the deploy', since: 1 }] }],
    ['child-busy', { statusText: null, canInterrupt: true, startedAt: 1 }],
  ]);
  sessionChildrenMock.mockImplementation(async () => childrenResponse([
    { sessionId: 'child-busy', provider: 'codex', summary: 'PR #77 · Attach voice calls', createdAt: '2026-12-10 15:00:00', lastActivity: '2026-12-10 15:20:00' },
    { sessionId: 'child-idle', provider: 'claude', summary: '', createdAt: null, lastActivity: null },
  ]));

  renderMenu({ onShowChat, onOpenSession });

  // Two tasks of the session plus the busy child; the idle child and the finished tasks do not count.
  // Queried afresh each time: the tooltip around it re-mounts it as the menu opens and closes.
  const openMenu = async () => {
    fireEvent.click(await screen.findByRole('button', { name: '3 running in the background' }));
    return screen.getByRole('region', { name: 'Background work' });
  };
  const panel = await openMenu();

  const agentRow = within(panel).getByTitle(/Agent · Survey the repo/).closest('li') as HTMLElement;
  fireEvent.click(within(agentRow).getByRole('button', { name: /See what it did/ }));
  assert.equal(onShowChat.mock.calls.length, 1, 'the chat is brought into view first');
  assert.equal(view.mock.calls.length, 1);

  const reopened = await openMenu();
  const agentRowAgain = within(reopened).getByTitle(/Agent · Survey the repo/).closest('li') as HTMLElement;
  fireEvent.click(within(agentRowAgain).getByRole('button', { name: 'Show in conversation' }));
  assert.equal(reveal.mock.calls.length, 1);

  const panel3 = await openMenu();
  const agentRow3 = within(panel3).getByTitle(/Agent · Survey the repo/).closest('li') as HTMLElement;
  fireEvent.click(within(agentRow3).getByRole('button', { name: 'Stop' }));
  assert.deepEqual(stop.mock.calls, [['agent-1']]);
  const commandRow = within(panel3).getByTitle('Command · npm test').closest('li') as HTMLElement;
  assert.equal((within(commandRow).getByRole('button', { name: 'Stopping…' }) as HTMLButtonElement).disabled, true, 'a stop already asked for waits');

  // The scheduled task, the child sessions with their state, and the finished tasks with their outcome.
  assert.ok(within(panel3).getByText('check the deploy'));
  assert.ok(within(panel3).getByText('*/5 * * * *'));
  const busyChild = within(panel3).getByText('PR #77 · Attach voice calls').closest('button') as HTMLButtonElement;
  assert.match(busyChild.textContent ?? '', /Running/);
  assert.match(within(panel3).getByText('Untitled session').closest('button')?.textContent ?? '', /Idle/);
  assert.match(within(panel3).getByTitle(/Agent · Find the bug/).textContent ?? '', /done/);
  assert.match(within(panel3).getByTitle('Workflow · audit').textContent ?? '', /failed/);

  fireEvent.click(busyChild);
  assert.deepEqual(onOpenSession.mock.calls, [['child-busy']]);
});

test('a drive with no worker at work says the node is checking the PR; one with a worker opens it', async () => {
  const onOpenSession = vi.fn();
  renderMenu({
    onOpenSession,
    drives: [
      drive({ lastSummary: { prState: 'open', isDraft: false, hasConflicts: false, ciPending: 1, ciFailed: 0, ciPassed: 6, unresolvedComments: 0, approvalSatisfied: false, autoMergeEnabled: false, failingChecks: [], pendingChecks: ['Status'], detail: 'Waiting on 1 CI check(s)…' } as PrAutoDriveState['lastSummary'] }),
      drive({ id: 'drive-2', prNumber: 78, title: 'Fix CI', status: 'driving', workerSessionId: 'worker-78', workerBusy: true }),
      drive({ id: 'drive-3', prNumber: 79, title: 'Landed already', status: 'merged' }),
    ],
  });

  // A busy worker is listed as a busy child too once the node reports it; the drive alone does not count.
  fireEvent.click(await screen.findByRole('button', { name: 'Background work' }));
  const panel = screen.getByRole('region', { name: 'Background work' });
  assert.ok(within(panel).getByText('PR drives'));
  const waiting = within(panel).getByText('Attach voice calls').closest('li') as HTMLElement;
  assert.match(waiting.textContent ?? '', /Watching · Waiting on 1 CI check\(s\)…/);
  assert.match(waiting.textContent ?? '', /The node is checking the PR/);
  assert.equal(within(waiting).queryByRole('button'), null);

  const fixing = within(panel).getByText('Fix CI').closest('li') as HTMLElement;
  assert.doesNotMatch(fixing.textContent ?? '', /The node is checking the PR/);
  fireEvent.click(within(fixing).getByRole('button', { name: 'Background session' }));
  assert.deepEqual(onOpenSession.mock.calls, [['worker-78']]);

  assert.equal(screen.queryByText('Landed already'), null, 'a finished drive is not background work');
});

test('a node too old to list children falls back to the children the sidebar holds, and refreshes when one is announced', async () => {
  sessionChildrenMock.mockImplementation(async () => new Response('<!doctype html><html></html>', { status: 200, headers: { 'Content-Type': 'text/html' } }));
  renderMenu({
    projectSessions: [
      { id: 'child-a', summary: 'Child from the sidebar', parentSessionId: SESSION_ID, __provider: 'claude' },
      { id: 'other', summary: 'Not a child', parentSessionId: null },
    ],
  });

  fireEvent.click(await screen.findByRole('button', { name: 'Background work' }));
  await waitFor(() => assert.equal(sessionChildrenMock.mock.calls.length, 1));
  const panel = screen.getByRole('region', { name: 'Background work' });
  assert.ok(within(panel).getByText('Child from the sidebar'));
  assert.equal(within(panel).queryByText('Not a child'), null);

  // A newer node answers; a child announced under this session reloads the list.
  sessionChildrenMock.mockImplementation(async () => childrenResponse([
    { sessionId: 'child-new', provider: 'claude', summary: 'PR #80 · New worker', createdAt: null, lastActivity: null },
  ]));
  wsListeners.forEach((listener) => listener({ kind: 'session_upserted', sessionId: 'child-new', session: { parentSessionId: 'someone-else' } }));
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  assert.equal(sessionChildrenMock.mock.calls.length, 1, 'another session\'s child does not reload it');
  wsListeners.forEach((listener) => listener({ kind: 'session_upserted', sessionId: 'child-new', session: { parentSessionId: SESSION_ID } }));
  await waitFor(() => assert.ok(screen.getByText('PR #80 · New worker')), { timeout: 3_000 });
});

test('says what would show up when nothing runs in the background', async () => {
  renderMenu();
  fireEvent.click(await screen.findByRole('button', { name: 'Background work' }));
  const panel = screen.getByRole('region', { name: 'Background work' });
  assert.ok(within(panel).getByText('Nothing in the background'));
  assert.match(panel.textContent ?? '', /Subagents, background commands, scheduled tasks/);
});

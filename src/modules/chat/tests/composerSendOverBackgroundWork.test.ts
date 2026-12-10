import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { clearQueuedMessage, readQueuedMessages } from '@/shared/chatDrafts';
import type * as ChatDrafts from '@/shared/chatDrafts';
import type { BackgroundSendChoice, PermissionMode, Project, ProjectSession, SessionActivityMap } from '@/shared/types';

/**
 * A session whose turn has ended with background work still running keeps
 * its composer usable. On a node with supportsSendingOverBackgroundWork, a
 * Claude session's process takes the new turn and the CLI keeps its tasks,
 * so the message goes straight out; the node refuses a send that would need a
 * new process, and the composer then offers to send it anyway.
 *
 * Where the send would stop the work — on an older node, for an edit, or for
 * work another process runs — the composer says so and asks before sending:
 * send anyway, queue the message until the work finishes (the server holds
 * it while the work runs), or cancel. Queueing adds one card to the end of
 * the session's FIFO queue, the same as queueing during a turn.
 */

const { enqueueQueuedMessage } = vi.hoisted(() => ({ enqueueQueuedMessage: vi.fn() }));

vi.mock('@/shared/chatDrafts', async (importOriginal) => {
  const actual = await importOriginal<typeof ChatDrafts>();
  return {
    ...actual,
    enqueueQueuedMessage: (...args: Parameters<typeof actual.enqueueQueuedMessage>) => {
      enqueueQueuedMessage(...args);
      return actual.enqueueQueuedMessage(...args);
    },
  };
});

const PROJECT: Project = { projectId: 'project-1', displayName: 'Project One', fullPath: '/tmp/project-one' };
const SESSION: ProjectSession = { id: 'session-1' };
const UPLOADED = { name: 'notes.txt', path: '/uploads/notes.txt', mimeType: 'text/plain', size: 5 };

const backgroundOnly: SessionActivityMap = new Map([[
  'session-1',
  {
    statusText: null,
    canInterrupt: false,
    startedAt: 1,
    background: true,
    tasks: [
      { taskId: 'w1', toolUseId: 'toolu_wf', taskType: 'local_workflow', description: 'Audit the frontend', workflowName: 'frontend-architecture-audit', startedAt: 1 },
      { taskId: 'b1', toolUseId: 'toolu_inner', taskType: 'local_bash', description: 'Sleep for 60 seconds', startedAt: 2, nested: true },
      { taskId: 'a1', toolUseId: 'toolu_agent', taskType: 'local_agent', description: 'Survey the repo', startedAt: 3 },
    ],
  },
]]);

const uploads = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes('/api/assets/files'));

const render = (processingSessions: SessionActivityMap, { supportsSendingOverBackgroundWork = false } = {}) => {
  const sent: Array<{ type: string; clientMessageId?: string; content?: string; options?: Record<string, unknown> }> = [];
  const view = renderHook(() =>
    useChatComposerState({
      selectedProject: PROJECT,
      selectedSession: SESSION,
      currentSessionId: SESSION.id,
      provider: 'claude',
      permissionMode: 'default',
      cyclePermissionMode: () => undefined,
      resolvePermissionModeForProvider: () => 'default' as PermissionMode,
      currentProviderModel: 'test-model',
      currentProviderEffort: 'medium',
      isLoading: false,
      processingSessions,
      canAbortSession: false,
      tokenBudget: null,
      sendMessage: (message) => { sent.push(message as (typeof sent)[number]); },
      supportsSendingOverBackgroundWork,
      scrollToBottom: () => undefined,
      addMessage: () => undefined,
      setIsUserScrolledUp: () => undefined,
      setPendingPermissionRequests: () => undefined,
    }),
  );
  const sends = () => sent.filter((message) => message.type === 'chat.send' || message.type === 'chat.edit-send');
  return { view, sends };
};

type View = ReturnType<typeof render>['view'];

const startSubmit = (view: View) => {
  let pending!: Promise<void>;
  act(() => {
    pending = view.result.current.handleSubmit({ preventDefault: () => undefined } as never);
  });
  return pending;
};

// Submits, waits for the prompt, answers it, and lets the submit finish.
const submitAndAnswer = async (view: View, choice: BackgroundSendChoice) => {
  const pending = startSubmit(view);
  await waitFor(() => assert.notEqual(view.result.current.backgroundSendPrompt, null));
  await act(async () => {
    view.result.current.resolveBackgroundSendPrompt(choice);
    await pending;
  });
};

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL) => {
    if (String(url).includes('/api/assets/files')) {
      return new Response(JSON.stringify({ attachments: [UPLOADED] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));
  // The drafts store is module state; a message queued by one test must not
  // be restored into the next one's composer.
  clearQueuedMessage(SESSION.id);
  enqueueQueuedMessage.mockReset();
  localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

test('sending on a session with background work asks first, naming the session\'s own tasks', async () => {
  const { view, sends } = render(backgroundOnly);
  await act(async () => { view.result.current.setInput('hello'); });

  const pending = startSubmit(view);
  await waitFor(() => assert.notEqual(view.result.current.backgroundSendPrompt, null));

  assert.deepEqual(view.result.current.backgroundSendPrompt, {
    work: ['Workflow frontend-architecture-audit', 'Agent Survey the repo'],
  });
  assert.equal(sends().length, 0, 'nothing is sent while the prompt is open');

  await act(async () => {
    view.result.current.resolveBackgroundSendPrompt('cancel');
    await pending;
  });
});

test('cancel (the default answer to Enter, Esc or a click outside) sends nothing and keeps the draft', async () => {
  const { view, sends } = render(backgroundOnly);
  await act(async () => { view.result.current.setInput('hello'); });

  await submitAndAnswer(view, 'cancel');

  assert.equal(sends().length, 0, 'declined: nothing is sent');
  assert.equal(enqueueQueuedMessage.mock.calls.length, 0, 'and nothing is queued');
  assert.equal(view.result.current.input, 'hello', 'and the draft stays in the composer');
  assert.equal(view.result.current.backgroundSendPrompt, null, 'and the prompt closes');
});

test('queue persists the message behind the work with its uploaded files, sends nothing, and clears the composer', async () => {
  const { view, sends } = render(backgroundOnly);
  await act(async () => {
    view.result.current.setInput('hello');
    view.result.current.setAttachedFiles([new File(['notes'], 'notes.txt', { type: 'text/plain' })]);
  });

  await submitAndAnswer(view, 'queue');

  assert.equal(sends().length, 0, 'queued: nothing is sent now');
  assert.equal(uploads().length, 1, 'the files uploaded before the prompt are not uploaded again');
  // Added to the session's FIFO queue at once, the same as queueing during a turn.
  assert.equal(enqueueQueuedMessage.mock.calls.length, 1);
  assert.equal(enqueueQueuedMessage.mock.calls[0]?.[0], 'session-1');
  const stored = readQueuedMessages('session-1');
  assert.equal(stored.length, 1, 'one queued message, one card');
  assert.equal(stored[0]?.content, 'hello');
  assert.deepEqual(stored[0]?.attachments, [UPLOADED]);
  assert.equal(stored[0]?.options?.model, 'test-model');
  assert.deepEqual(view.result.current.queuedDrafts.map((draft) => draft.content), ['hello'], 'the queued card shows the message');
  assert.equal(view.result.current.input, '', 'and the composer is cleared, as when queueing during a turn');
  assert.equal(view.result.current.attachedFiles.length, 0);
});

test('send anyway sends the message as one that may stop the work', async () => {
  const { view, sends } = render(backgroundOnly);
  await act(async () => { view.result.current.setInput('hello'); });

  await submitAndAnswer(view, 'send');

  assert.equal(sends().length, 1);
  assert.equal(sends()[0]?.options?.stopBackgroundWork, true);
  assert.equal(enqueueQueuedMessage.mock.calls.length, 0);
});

test('a second submit while the prompt is open neither opens another prompt nor sends', async () => {
  const { view, sends } = render(backgroundOnly);
  await act(async () => { view.result.current.setInput('hello'); });

  const first = startSubmit(view);
  await waitFor(() => assert.notEqual(view.result.current.backgroundSendPrompt, null));
  const prompt = view.result.current.backgroundSendPrompt;

  await act(async () => {
    await view.result.current.handleSubmit({ preventDefault: () => undefined } as never);
  });
  assert.equal(view.result.current.backgroundSendPrompt, prompt, 'the same prompt is still the open one');
  assert.equal(sends().length, 0);

  await act(async () => {
    view.result.current.resolveBackgroundSendPrompt('cancel');
    await first;
  });
  assert.equal(sends().length, 0, 'exactly zero sends');
});

test('a session with nothing in the background sends without asking', async () => {
  const { view, sends } = render(new Map());
  await act(async () => { view.result.current.setInput('hello'); });
  await act(async () => { await view.result.current.handleSubmit({ preventDefault: () => undefined } as never); });

  assert.equal(view.result.current.backgroundSendPrompt, null);
  assert.equal(sends().length, 1);
});

test('a session that only has tasks it scheduled sends without asking: they outlive the new turn', async () => {
  // Claude Code takes the scheduled tasks over when it resumes the session,
  // and queueing behind them would hold the message until they are deleted.
  const { view, sends } = render(new Map([[
    'session-1',
    {
      statusText: null,
      canInterrupt: false,
      startedAt: 1,
      background: true,
      scheduled: [{ id: 'c1', schedule: '3-59/10 * * * *', recurring: true, prompt: 'Report the training progress', since: 1 }],
    },
  ]]));
  await act(async () => { view.result.current.setInput('hello'); });
  await act(async () => { await view.result.current.handleSubmit({ preventDefault: () => undefined } as never); });

  assert.equal(view.result.current.backgroundSendPrompt, null);
  assert.equal(sends().length, 1);
});

test('where the node keeps the work running, a send over the session\'s own work goes straight out', async () => {
  const { view, sends } = render(backgroundOnly, { supportsSendingOverBackgroundWork: true });
  await act(async () => { view.result.current.setInput('hello'); });
  await act(async () => { await view.result.current.handleSubmit({ preventDefault: () => undefined } as never); });

  assert.equal(view.result.current.backgroundSendPrompt, null, 'nothing to ask: the work keeps running');
  assert.equal(sends().length, 1);
  assert.equal(sends()[0]?.content, 'hello');
  assert.equal(sends()[0]?.options?.stopBackgroundWork, undefined, 'and the send may not stop it');
  assert.equal(enqueueQueuedMessage.mock.calls.length, 0);
  assert.equal(view.result.current.input, '');
});

test('work another process runs still asks: taking the session over ends that process', async () => {
  const foreign: SessionActivityMap = new Map([[
    'session-1',
    {
      statusText: null,
      canInterrupt: false,
      startedAt: 1,
      background: true,
      tasks: [{ taskId: 'a1', toolUseId: 'toolu_agent', taskType: 'local_agent', description: 'Survey the repo', startedAt: 1, canStop: false }],
    },
  ]]);
  const { view, sends } = render(foreign, { supportsSendingOverBackgroundWork: true });
  await act(async () => { view.result.current.setInput('hello'); });

  await submitAndAnswer(view, 'send');

  assert.equal(sends().length, 1);
  assert.equal(sends()[0]?.options?.stopBackgroundWork, true);
});

test('an edit still asks: it always needs a new process', async () => {
  const { view, sends } = render(backgroundOnly, { supportsSendingOverBackgroundWork: true });
  await act(async () => {
    view.result.current.beginEditMessage({ type: 'user', content: 'hello', transcriptAnchorId: 'anchor-1', timestamp: new Date() });
  });
  await act(async () => { view.result.current.setInput('hello again'); });

  const pending = startSubmit(view);
  await waitFor(() => assert.notEqual(view.result.current.backgroundSendPrompt, null));
  assert.equal(sends().length, 0);
  await act(async () => {
    view.result.current.resolveBackgroundSendPrompt('send');
    await pending;
  });

  assert.equal(sends().length, 1);
  assert.equal(sends()[0]?.type, 'chat.edit-send');
  assert.equal(sends()[0]?.options?.stopBackgroundWork, true);
});

test('a send the node refused over the work asks again, and sending anyway resends it as one that may stop the work', async () => {
  const { view, sends } = render(backgroundOnly, { supportsSendingOverBackgroundWork: true });
  await act(async () => { view.result.current.setInput('hello'); });
  await act(async () => { await view.result.current.handleSubmit({ preventDefault: () => undefined } as never); });
  const [first] = sends();

  // A refusal of some other send (another tab's) is only shown, not asked about.
  act(() => { view.result.current.askAfterBackgroundWorkRefusal('session-1', 'another-tab'); });
  assert.equal(view.result.current.backgroundSendPrompt, null);

  act(() => { view.result.current.askAfterBackgroundWorkRefusal('session-1', String(first?.clientMessageId)); });
  assert.deepEqual(view.result.current.backgroundSendPrompt, {
    work: ['Workflow frontend-architecture-audit', 'Agent Survey the repo'],
    refused: true,
  });

  await act(async () => { view.result.current.resolveBackgroundSendPrompt('send'); });
  assert.equal(view.result.current.backgroundSendPrompt, null);
  assert.equal(sends().length, 2);
  const resent = sends()[1];
  assert.equal(resent?.clientMessageId, first?.clientMessageId, 'the same message, not a second one');
  assert.equal(resent?.content, 'hello');
  assert.equal(resent?.options?.stopBackgroundWork, true);

  // Answered once: the same refusal replayed later does not ask again.
  act(() => { view.result.current.askAfterBackgroundWorkRefusal('session-1', String(first?.clientMessageId)); });
  assert.equal(view.result.current.backgroundSendPrompt, null);
});

test('cancelling the prompt after a refusal sends nothing more', async () => {
  const { view, sends } = render(backgroundOnly, { supportsSendingOverBackgroundWork: true });
  await act(async () => { view.result.current.setInput('hello'); });
  await act(async () => { await view.result.current.handleSubmit({ preventDefault: () => undefined } as never); });

  act(() => { view.result.current.askAfterBackgroundWorkRefusal('session-1', String(sends()[0]?.clientMessageId)); });
  await act(async () => { view.result.current.resolveBackgroundSendPrompt('cancel'); });

  assert.equal(view.result.current.backgroundSendPrompt, null);
  assert.equal(sends().length, 1);
  assert.equal(enqueueQueuedMessage.mock.calls.length, 0);
});

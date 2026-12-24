import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';

import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { flushChatDraft, hydrateChatDrafts, readDraftText, readQueuedMessage, readQueuedMessages, resetChatDrafts, writeDraftText, writeQueuedMessage } from '@/shared/chatDrafts';
import type { LLMProvider, SteerChatMessage, StoredQueuedMessage } from '@/shared/types';

const mocks = vi.hoisted(() => ({
  upload: vi.fn(),
  save: vi.fn(),
  drafts: new Map<string, { scope: string; text: string; queuedMessage: StoredQueuedMessage | null }>(),
}));
const PROJECT = { projectId: 'p', displayName: 'Project', fullPath: '/workspace/p' };
const SESSIONS = { a: { id: 'a' }, b: { id: 'b' } };
const noop = () => {};
const resolvePermissionMode = () => 'default' as const;
vi.mock('@/shared/api', () => {
  const ok = (body: unknown) => Promise.resolve({ ok: true, json: async () => body });
  return {
    api: {
      user: {
        drafts: () => ok({ drafts: [...mocks.drafts.values()] }), saveDraft: mocks.save,
        preferences: () => ok({ preferences: {} }), savePreferences: () => ok({}),
      },
      assets: { uploadFiles: mocks.upload },
      commands: { list: () => ok({ commands: [] }) },
      providers: { skills: () => ok({ data: { skills: [] } }) },
      searchFiles: () => ok({ files: [], truncated: false }), files: { search: () => ok({ files: [] }) },
    },
  };
});

beforeEach(() => {
  resetChatDrafts();
  mocks.drafts.clear();
  vi.clearAllMocks();
  mocks.save.mockImplementation(async (scope, payload) => {
    mocks.drafts.set(scope, {
      scope, text: payload.text,
      queuedMessage: payload.preserveQueuedMessage
        ? mocks.drafts.get(scope)?.queuedMessage ?? null : payload.queuedMessage,
    });
    return { ok: true };
  });
  mocks.upload.mockResolvedValue({
    ok: true,
    headers: new Headers(),
    json: async () => ({ attachments: [{ path: '/uploads/notes.txt', name: 'notes.txt' }] }),
  });
});

function consumeQueue(scope = 'a') {
  const draft = mocks.drafts.get(scope);
  if (draft) mocks.drafts.set(scope, { ...draft, queuedMessage: null });
}

// `canSteer` is whether the running turn takes queued messages (useChatSteering's canSteerQueued).
type FixtureProps = { sessionId: string; provider: LLMProvider; busy: boolean; canSteer?: boolean };

function fixture(steerMessage: SteerChatMessage | null = vi.fn(async (scope) => consumeQueue(scope))) {
  const send = vi.fn();
  const echo = vi.fn();
  const processing = vi.fn();
  const view = renderHook(
    ({ sessionId, provider, busy, canSteer = false }: FixtureProps) => useChatComposerState({
      selectedProject: PROJECT,
      selectedSession: SESSIONS[sessionId as keyof typeof SESSIONS], currentSessionId: sessionId,
      provider, permissionMode: 'default', cyclePermissionMode: noop,
      resolvePermissionModeForProvider: resolvePermissionMode, currentProviderModel: 'test-model',
      currentProviderEffort: 'high', isLoading: busy, canAbortSession: busy, tokenBudget: null,
      activeRunId: busy ? `run-${sessionId}` : null,
      sendMessage: send, steerMessage: steerMessage ?? undefined, canSteerQueued: canSteer, onSessionProcessing: processing,
      scrollToBottom: noop, addMessage: echo, setIsUserScrolledUp: noop,
      setPendingPermissionRequests: noop,
    }),
    { initialProps: { sessionId: 'a', provider: 'codex', busy: true } as FixtureProps },
  );
  return { ...view, send, echo, processing, steerMessage };
}

test('Stop carries only the run receipt for the currently viewed session', () => {
  const view = fixture();
  act(() => { view.result.current.handleAbortSession(); });
  expect(view.send).toHaveBeenLastCalledWith({ type: 'chat.abort', sessionId: 'a', expectedRunId: 'run-a' });
  view.rerender({ sessionId: 'b', provider: 'codex', busy: true });
  act(() => { view.result.current.handleAbortSession(); });
  expect(view.send).toHaveBeenLastCalledWith({ type: 'chat.abort', sessionId: 'b', expectedRunId: 'run-b' });
  view.rerender({ sessionId: 'b', provider: 'codex', busy: false });
  act(() => { view.result.current.handleAbortSession(); });
  expect(view.send).toHaveBeenCalledTimes(2);
});

async function queue(view: ReturnType<typeof fixture>, content = 'Focus on tests', files: File[] = []) {
  act(() => { view.result.current.setInput(content); view.result.current.setAttachedFiles(files); });
  await act(async () => { await view.result.current.handleSubmit({ preventDefault() {} } as never); });
  return readQueuedMessage('a')!;
}

test('three sends append FIFO cards and any individual card can be promoted without consuming its neighbours', async () => {
  const steer = vi.fn(async (scope: string, _content: string, _attachments: unknown[], message?: StoredQueuedMessage) => {
    const draft = mocks.drafts.get(scope)!;
    const stored = draft.queuedMessage as StoredQueuedMessage | StoredQueuedMessage[];
    const remaining = (Array.isArray(stored) ? stored : [stored]).filter(entry => entry.id !== message?.id);
    mocks.drafts.set(scope, { ...draft, queuedMessage: remaining as unknown as StoredQueuedMessage });
  });
  const view = fixture(steer);
  for (const content of ['First', 'Second', 'Third']) await queue(view, content);
  expect(view.result.current.queuedDrafts.map(draft => draft.content)).toEqual(['First', 'Second', 'Third']);
  const second = readQueuedMessages('a')[1];
  act(() => { view.result.current.setInput('Unsent next draft'); });
  await act(async () => { await view.result.current.handleSteerQueued(second.id); });
  expect(steer).toHaveBeenCalledWith('a', 'Second', [], second);
  expect(readQueuedMessages('a').map(draft => draft.content)).toEqual(['First', 'Third']);
  expect(view.result.current.queuedDrafts.map(draft => draft.content)).toEqual(['First', 'Third']);
  expect(view.result.current.input).toBe('Unsent next draft');
  act(() => { view.result.current.deleteQueuedDraft(readQueuedMessages('a')[1].id); });
  expect(readQueuedMessages('a').map(draft => draft.content)).toEqual(['First']);
});

test('a new send cannot overtake an existing queue during the idle interval between turns', async () => {
  const view = fixture();
  await queue(view, 'Already waiting');
  view.rerender({ sessionId: 'a', provider: 'codex', busy: false });
  await queue(view, 'Must go last');
  expect(readQueuedMessages('a').map(draft => draft.content)).toEqual(['Already waiting', 'Must go last']);
  expect(view.send).not.toHaveBeenCalled();
});

test('editing one queued message preserves the other queued cards', async () => {
  const view = fixture();
  for (const content of ['One', 'Two', 'Three']) await queue(view, content);
  act(() => { view.result.current.editQueuedDraft(readQueuedMessages('a')[1].id); });
  expect(view.result.current.input).toBe('Two');
  expect(readQueuedMessages('a').map(draft => draft.content)).toEqual(['One', 'Three']);
});

test('each ordinary Codex send binds its optimistic row to the wire input, including repeated text', async () => {
  const view = fixture();
  view.rerender({ sessionId: 'a', provider: 'codex', busy: false });
  for (let index = 0; index < 2; index++) {
    act(() => { view.result.current.setInput('Same intentional message'); });
    await act(async () => { await view.result.current.handleSubmit({ preventDefault() {} } as never); });
  }
  expect(view.send).toHaveBeenCalledTimes(2);
  expect(view.echo).toHaveBeenCalledTimes(2);
  const identities = view.send.mock.calls.map(([frame]) => frame.clientMessageId);
  expect(new Set(identities).size).toBe(2);
  identities.forEach((identity, index) => {
    expect(identity).toMatch(/^[a-f0-9-]{36}$/);
    expect(view.echo.mock.calls[index][0].clientMessageId).toBe(identity);
  });
});

test('ordinary Claude sends and edits carry a prompt uuid bound to their optimistic row, including repeated text', async () => {
  const view = fixture();
  view.rerender({ sessionId: 'a', provider: 'claude', busy: false });
  for (let index = 0; index < 2; index++) {
    act(() => { view.result.current.setInput('继续'); });
    await act(async () => { await view.result.current.handleSubmit({ preventDefault() {} } as never); });
  }
  act(() => {
    view.result.current.beginEditMessage({ type: 'user', content: '继续', transcriptAnchorId: 'row-2', timestamp: new Date() });
  });
  await act(async () => { await view.result.current.handleSubmit({ preventDefault() {} } as never); });

  const frames = view.send.mock.calls.map(([frame]) => frame);
  expect(frames.map((frame) => frame.type)).toEqual(['chat.send', 'chat.send', 'chat.edit-send']);
  const identities = frames.map((frame) => frame.clientMessageId);
  expect(new Set(identities).size).toBe(3);
  identities.forEach((identity, index) => {
    // Claude Code only keeps a UUID as the transcript row's uuid.
    expect(identity).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(view.echo.mock.calls[index][0].clientMessageId).toBe(identity);
  });
});

test('a Claude slash command keeps the text match, because Claude Code names its rows itself', async () => {
  const view = fixture();
  view.rerender({ sessionId: 'a', provider: 'claude', busy: false });
  act(() => { view.result.current.setInput('/compact'); });
  await act(async () => { await view.result.current.handleSubmit({ preventDefault() {} } as never); });
  expect(view.send).toHaveBeenCalledTimes(1);
  expect(view.send.mock.calls[0][0]).not.toHaveProperty('clientMessageId');
  expect(view.echo.mock.calls[0][0]).not.toHaveProperty('clientMessageId');
});

test('Send queues first; only the queued receipt is appended, without touching the next draft', async () => {
  let accept!: () => void;
  const request = new Promise<void>((resolve) => { accept = resolve; });
  const steer = vi.fn(() => request);
  const view = fixture(steer);
  const saved = await queue(view);
  expect(saved.id).toBeTruthy();
  expect(view.result.current.input).toBe('');
  expect(steer).not.toHaveBeenCalled();

  const files = [new File(['new'], 'new.txt')];
  act(() => { view.result.current.setInput('A different new draft'); view.result.current.setAttachedFiles(files); });
  let submission!: Promise<void>;
  await act(async () => { submission = view.result.current.handleSteerQueued(); });
  expect(view.result.current.isSteering).toBe(true);
  expect(steer).toHaveBeenCalledWith('a', 'Focus on tests', [], saved);
  consumeQueue();
  await act(async () => {
    await hydrateChatDrafts();
    await view.result.current.handleSteerQueued();
    view.result.current.editQueuedDraft();
    view.result.current.deleteQueuedDraft();
    await view.result.current.handleSubmit({ preventDefault() {} } as never);
  });
  expect(steer).toHaveBeenCalledTimes(1);
  expect(view.result.current.queuedDraft?.content).toBe('Focus on tests');
  await act(async () => { accept(); await submission; });
  expect(view.result.current.queuedDraft).toBeNull();
  expect(view.result.current.input).toBe('A different new draft');
  expect(readDraftText('a')).toBe('A different new draft');
  expect(view.result.current.attachedFiles).toBe(files);
  expect(readQueuedMessage('a')).toBeNull();
  expect(view.result.current.isSteering).toBe(false);
  expect(view.send).not.toHaveBeenCalled();
  expect(view.echo).not.toHaveBeenCalled();
  expect(view.processing).not.toHaveBeenCalled();
  expect(mocks.save.mock.calls.filter(([, payload]) => !payload.preserveQueuedMessage)).toHaveLength(1);
});

test('a refusal retains the queued message and the independent textarea text/files', async () => {
  const view = fixture(vi.fn(async () => { throw new Error('The turn ended'); }));
  const saved = await queue(view);
  const files = [new File(['notes'], 'notes.txt', { type: 'text/plain' })];
  act(() => { view.result.current.setInput('Keep this draft'); view.result.current.setAttachedFiles(files); });
  await act(async () => { await view.result.current.handleSteerQueued(); });
  expect(view.result.current.input).toBe('Keep this draft');
  expect(view.result.current.attachedFiles).toBe(files);
  expect(view.result.current.steerError).toBe('The turn ended');
  expect(readQueuedMessage('a')).toEqual(saved);
  expect(view.result.current.queuedDraft?.id).toBe(saved.id);
  expect(view.send).not.toHaveBeenCalled();
  expect(view.echo).not.toHaveBeenCalled();
});

test('promotion reuses the original queue uploads and captured execution options', async () => {
  const view = fixture();
  const saved = await queue(view, 'Use these notes', [new File(['old'], 'notes.txt')]);
  await act(async () => { await view.result.current.handleSteerQueued(); });
  expect(view.steerMessage).toHaveBeenCalledWith('a', saved.content, saved.attachments, saved);
  expect(saved.options).toMatchObject({ model: 'test-model', effort: 'high', permissionMode: 'default' });
  expect(mocks.upload).toHaveBeenCalledTimes(1);
  expect(readQueuedMessage('a')).toBeNull();
});

test('a restored attachment-only queue is appendable without the original browser File', async () => {
  writeQueuedMessage('a', { id: 'restored', content: '', images: [{ path: '/uploads/notes.txt', name: 'notes.txt' }] });
  const view = fixture();
  expect(view.result.current.queuedDraft?.attachments).toEqual([]);
  await act(async () => { await view.result.current.handleSteerQueued(); });
  expect(view.steerMessage).toHaveBeenCalledWith('a', '', [{ path: '/uploads/notes.txt', name: 'notes.txt' }], expect.objectContaining({ id: 'restored' }));
  expect(mocks.upload).not.toHaveBeenCalled();
});

test('a session switch during acknowledgement preserves new drafts and the destination queue', async () => {
  let accept!: () => void;
  const request = new Promise<void>((resolve) => { accept = resolve; });
  const view = fixture(() => request);
  await queue(view, 'Correction for A');
  act(() => {
    view.result.current.setInput('New A draft');
    writeDraftText('b', 'Draft for B');
    writeQueuedMessage('b', { id: 'b-queue', content: 'Queue for B' });
  });
  let submission!: Promise<void>;
  await act(async () => { submission = view.result.current.handleSteerQueued(); });
  view.rerender({ sessionId: 'b', provider: 'codex', busy: true });
  consumeQueue();
  await act(async () => { accept(); await submission; });
  expect(view.result.current.input).toBe('Draft for B');
  expect(readDraftText('b')).toBe('Draft for B');
  expect(readDraftText('a')).toBe('New A draft');
  expect(view.result.current.queuedDraft?.id).toBe('b-queue');
});

test('acceptance cannot delete an identical replacement queued on another device', async () => {
  let accept!: () => void;
  const request = new Promise<void>((resolve) => { accept = resolve; });
  const view = fixture(() => request);
  const saved = await queue(view);
  let submission!: Promise<void>;
  await act(async () => { submission = view.result.current.handleSteerQueued(); });
  act(() => writeQueuedMessage('a', { ...saved, id: 'replacement' }));
  await act(async () => { accept(); await submission; });
  expect(readQueuedMessage('a')?.id).toBe('replacement');
  expect(view.result.current.queuedDraft?.id).toBe('replacement');
});

test('pending queue persistence must finish before promotion', async () => {
  let persisted!: () => void;
  const deferred = new Promise<void>((resolve) => { persisted = resolve; });
  mocks.save.mockImplementationOnce(async (scope, payload) => {
    await deferred;
    mocks.drafts.set(scope, { scope, text: payload.text, queuedMessage: payload.queuedMessage });
    return { ok: true };
  });
  const view = fixture();
  await queue(view);
  let submission!: Promise<void>;
  await act(async () => { submission = view.result.current.handleSteerQueued(); });
  expect(view.steerMessage).not.toHaveBeenCalled();
  await act(async () => { persisted(); await submission; });
  expect(view.steerMessage).toHaveBeenCalledOnce();
});

test('ambiguous native acknowledgement holds the queue and prevents repeat clicks', async () => {
  const steer = vi.fn(async () => {
    const draft = mocks.drafts.get('a')!;
    mocks.drafts.set('a', { ...draft, queuedMessage: { ...draft.queuedMessage!, steerHold: 'unconfirmed' } });
    throw Object.assign(new Error('Check delivery'), { queueHeld: true });
  });
  const view = fixture(steer);
  await queue(view);
  await act(async () => { await view.result.current.handleSteerQueued(); });
  expect(view.result.current.queuedDraft?.steerHold).toBe('unconfirmed');
  await act(async () => { await view.result.current.handleSteerQueued(); });
  expect(steer).toHaveBeenCalledOnce();
  expect(mocks.save.mock.calls.filter(([, payload]) => !payload.preserveQueuedMessage)).toHaveLength(1);
  act(() => view.result.current.editQueuedDraft());
  expect(view.result.current.input).toBe('Focus on tests');
  expect(readQueuedMessage('a')).toBeNull();
});

test('a failed upload keeps unsent input and cannot produce a partial queued append', async () => {
  const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.upload.mockRejectedValue(new Error('Upload failed'));
  const view = fixture();
  await queue(view, 'See attachment', [new File(['file'], 'notes.txt')]);
  await act(async () => { await view.result.current.handleSteerQueued(); });
  expect(view.steerMessage).not.toHaveBeenCalled();
  expect(view.result.current.input).toBe('See attachment');
  expect(view.result.current.attachedFiles).toHaveLength(1);
  expect(readQueuedMessage('a')).toBeNull();
  errorLog.mockRestore();
});

test('no queue or idle sessions cannot be steered', async () => {
  const view = fixture();
  act(() => view.result.current.setInput('Not sent yet'));
  await act(async () => { await view.result.current.handleSteerQueued(); });
  await queue(view);
  view.rerender({ sessionId: 'a', provider: 'codex', busy: false });
  await act(async () => { await view.result.current.handleSteerQueued(); });
  expect(view.steerMessage).not.toHaveBeenCalled();
});

test('a running Claude turn promotes its queued message', async () => {
  const view = fixture();
  view.rerender({ sessionId: 'a', provider: 'claude', busy: true });
  const saved = await queue(view, 'Also check X');
  await act(async () => { await view.result.current.handleSteerQueued(); });
  expect(view.steerMessage).toHaveBeenCalledWith('a', 'Also check X', [], saved);
  expect(readQueuedMessage('a')).toBeNull();
});

test('a queued message stays queued when the node cannot steer the provider', async () => {
  // ChatInterface passes no steerMessage when the node backend cannot steer it.
  const view = fixture(null);
  view.rerender({ sessionId: 'a', provider: 'claude', busy: true });
  const waiting = await queue(view, 'Stays queued');
  await act(async () => { await view.result.current.handleSteerQueued(); });
  expect(readQueuedMessages('a')).toEqual([waiting]);
});

// A node that accepted the steer takes exactly that receipt off the stored FIFO.
const steerFromQueue = () => vi.fn(async (scope: string, _content: string, _attachments: unknown[], message?: StoredQueuedMessage) => {
  const draft = mocks.drafts.get(scope)!;
  const stored = draft.queuedMessage as StoredQueuedMessage | StoredQueuedMessage[] | null;
  const remaining = (Array.isArray(stored) ? stored : stored ? [stored] : []).filter(entry => entry.id !== message?.id);
  mocks.drafts.set(scope, { ...draft, queuedMessage: remaining as unknown as StoredQueuedMessage });
});

async function send(view: ReturnType<typeof fixture>, content: string, submitOptions?: { queueUntilTurnEnds: boolean }) {
  act(() => { view.result.current.setInput(content); });
  await act(async () => { await view.result.current.handleSubmit({ preventDefault() {} } as never, undefined, submitOptions); });
}

test('a message sent while a Claude turn runs joins that turn, as in Claude Desktop', async () => {
  const steer = steerFromQueue();
  const view = fixture(steer);
  view.rerender({ sessionId: 'a', provider: 'claude', busy: true, canSteer: true });
  await send(view, 'Also check X');

  await waitFor(() => expect(steer).toHaveBeenCalledTimes(1));
  expect(steer).toHaveBeenCalledWith('a', 'Also check X', [], expect.objectContaining({ content: 'Also check X' }));
  await waitFor(() => expect(view.result.current.queuedDrafts).toEqual([]));
  expect(readQueuedMessages('a')).toEqual([]);
  expect(view.result.current.input).toBe('');
  expect(view.send).not.toHaveBeenCalled();
});

test('a Claude message waits until the turn takes queued messages, then joins in order', async () => {
  const steer = steerFromQueue();
  const view = fixture(steer);
  view.rerender({ sessionId: 'a', provider: 'claude', busy: true, canSteer: false });
  await send(view, 'First');
  await send(view, 'Second');
  expect(steer).not.toHaveBeenCalled();
  expect(view.result.current.queuedDrafts.map(draft => draft.content)).toEqual(['First', 'Second']);

  view.rerender({ sessionId: 'a', provider: 'claude', busy: true, canSteer: true });
  await waitFor(() => expect(steer).toHaveBeenCalledTimes(2));
  expect(steer.mock.calls.map(([, content]) => content)).toEqual(['First', 'Second']);
  await waitFor(() => expect(view.result.current.queuedDrafts).toEqual([]));
});

test('Alt+Enter, the tools menu and slash commands keep a Claude message for after the turn', async () => {
  const steer = steerFromQueue();
  const view = fixture(steer);
  view.rerender({ sessionId: 'a', provider: 'claude', busy: true, canSteer: true });

  act(() => { view.result.current.setInput('After this turn'); });
  await act(async () => view.result.current.handleKeyDown({
    key: 'Enter', nativeEvent: { isComposing: false }, preventDefault() {},
    ctrlKey: false, altKey: true, metaKey: false, shiftKey: false,
  } as never));
  await waitFor(() => expect(readQueuedMessages('a')).toHaveLength(1));
  act(() => { view.result.current.setInput('Also after it'); });
  await act(async () => { view.result.current.handleQueueUntilTurnEnds(); });
  await waitFor(() => expect(readQueuedMessages('a')).toHaveLength(2));
  await send(view, '/compact');

  expect(readQueuedMessages('a').map(message => message.content)).toEqual(['After this turn', 'Also after it', '/compact']);
  expect(steer).not.toHaveBeenCalled();
  expect(view.send).not.toHaveBeenCalled();
});

test('a Claude message its turn never took is not carried into a later turn', async () => {
  const steer = steerFromQueue();
  const view = fixture(steer);
  view.rerender({ sessionId: 'a', provider: 'claude', busy: true, canSteer: false });
  await send(view, 'Waits for its own turn');
  view.rerender({ sessionId: 'a', provider: 'claude', busy: false, canSteer: false });
  view.rerender({ sessionId: 'a', provider: 'claude', busy: true, canSteer: true });
  await act(async () => { await Promise.resolve(); });

  expect(steer).not.toHaveBeenCalled();
  expect(readQueuedMessages('a').map(message => message.content)).toEqual(['Waits for its own turn']);
});

test('a Copilot turn takes what is sent while it runs, except a slash command', async () => {
  const steer = steerFromQueue();
  const view = fixture(steer);
  view.rerender({ sessionId: 'a', provider: 'copilot', busy: true, canSteer: true });
  await send(view, 'Also check X');
  await waitFor(() => expect(steer).toHaveBeenCalledTimes(1));
  expect(steer).toHaveBeenCalledWith('a', 'Also check X', [], expect.objectContaining({ content: 'Also check X' }));

  await send(view, '/compact');
  expect(readQueuedMessages('a').map(message => message.content)).toEqual(['/compact']);
  expect(steer).toHaveBeenCalledTimes(1);
});

test('a Copilot send carries the identity its echo is matched by', async () => {
  const view = fixture();
  view.rerender({ sessionId: 'a', provider: 'copilot', busy: false });
  await send(view, 'Hello');
  const sent = view.send.mock.calls.map(([message]) => message).find(message => message.type === 'chat.send');
  expect(sent.clientMessageId).toMatch(/^[0-9a-f-]{36}$/);
  expect(view.echo.mock.calls[0][0].clientMessageId).toBe(sent.clientMessageId);
});

test('a Codex turn keeps a message sent meanwhile queued until it ends', async () => {
  const steer = steerFromQueue();
  const view = fixture(steer);
  view.rerender({ sessionId: 'a', provider: 'codex', busy: true, canSteer: true });
  await send(view, 'Queued for Codex');
  await act(async () => { await Promise.resolve(); });

  expect(steer).not.toHaveBeenCalled();
  expect(readQueuedMessages('a').map(message => message.content)).toEqual(['Queued for Codex']);
});

test('restoring or hydrating consumed/remote queues never writes them back to the server', async () => {
  writeQueuedMessage('a', { id: 'old', content: 'Already queued' });
  await flushChatDraft('a');
  mocks.save.mockClear();
  const view = fixture();
  expect(mocks.save).not.toHaveBeenCalled();
  consumeQueue();
  await act(async () => { await hydrateChatDrafts(); });
  expect(view.result.current.queuedDraft).toBeNull();
  expect(mocks.save).not.toHaveBeenCalled();
  mocks.drafts.set('a', { scope: 'a', text: '', queuedMessage: { id: 'remote', content: 'From phone' } });
  await act(async () => { await hydrateChatDrafts(); });
  expect(view.result.current.queuedDraft?.id).toBe('remote');
  expect(mocks.save).not.toHaveBeenCalled();
});

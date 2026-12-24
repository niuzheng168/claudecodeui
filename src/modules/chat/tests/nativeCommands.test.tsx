import { useState } from 'react';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { api } from '@/shared/api';
import { resetUserPreferences } from '@/shared/userSettings';
import type { LLMProvider, PermissionMode, Project } from '@/shared/types';
import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { AskUserQuestionPanel } from '@/modules/chat/tools/InteractiveRenderers/AskUserQuestionPanel';

const PROJECT: Project = { projectId: 'project', fullPath: '/fixture-project', displayName: 'Fixture' };
const COMMANDS = ['/goal', '/plan'].map((name) => ({
  name, namespace: 'builtin', metadata: { type: 'native', provider: 'codex' },
}));
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json' },
});

beforeEach(() => {
  localStorage.clear();
  resetUserPreferences();
  vi.stubGlobal('fetch', vi.fn(async () => json([])));
  vi.spyOn(api.commands, 'list').mockImplementation(async (_, provider) =>
    json({ builtIn: provider === 'codex' ? COMMANDS : [], custom: [] }));
  vi.spyOn(api.providers, 'skills').mockImplementation(async () => json({ data: { skills: [] } }));
  vi.spyOn(api.commands, 'goal').mockImplementation(async () => json({ goal: null, message: 'Native goal status' }));
});

afterEach(() => {
  resetUserPreferences();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

type Props = { session: string | null; provider: LLMProvider; busy: boolean; planAvailable?: boolean };

async function fixture(overrides: Partial<Props> = {}, nativeCommands = true) {
  const sendMessage = vi.fn(), addMessage = vi.fn(), onSessionEstablished = vi.fn();
  const view = renderHook(({ session, provider, busy, planAvailable }: Props) => {
    const [permissionMode, selectPermissionMode] = useState<PermissionMode>('default');
    const composer = useChatComposerState({
      selectedProject: PROJECT, selectedSession: session ? { id: session } : null,
      currentSessionId: session, provider, permissionMode, selectPermissionMode,
      cyclePermissionMode: () => {}, resolvePermissionModeForProvider: (_, mode) =>
        mode === 'plan' && planAvailable === false ? 'default' : mode as PermissionMode,
      currentProviderModel: 'test-model', currentProviderEffort: 'high',
      isLoading: busy, canAbortSession: busy, tokenBudget: null, sendMessage, addMessage,
      onSessionEstablished, scrollToBottom: () => {}, setIsUserScrolledUp: () => {},
      setPendingPermissionRequests: () => {},
    });
    return { ...composer, permissionMode };
  }, { initialProps: { session: 'app', provider: 'codex', busy: false, ...overrides } as Props });
  if (nativeCommands) await waitFor(() => expect(view.result.current.slashCommandsCount).toBe(2));
  else await act(async () => {});
  const input = async (value: string) => { await act(async () => { view.result.current.setInput(value); }); };
  const submit = async () => {
    await act(async () => { await view.result.current.handleSubmit({ preventDefault() {} } as never); });
  };
  return { ...view, input, submit, sendMessage, addMessage, onSessionEstablished };
}

test('/goal creates a tracked chat run with the exact multiline objective, not a REST mutation or prompt expansion', async () => {
  const f = await fixture();
  const command = '/goal --tokens 40000 Fix the issue\nand add tests.';
  await f.input(command); await f.submit();
  expect(f.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
    type: 'chat.send', sessionId: 'app', content: command,
  }));
  expect(api.commands.goal).not.toHaveBeenCalled();
});

test('/goal pause/clear are controls even while a run is busy; never queued as chat text', async () => {
  const f = await fixture({ busy: true });
  for (const action of ['pause', 'clear']) {
    await f.input(`/goal ${action}`); await f.submit();
    expect(api.commands.goal).toHaveBeenLastCalledWith('app', action);
  }
  expect(f.sendMessage).not.toHaveBeenCalled();
  expect(f.result.current.queuedDraft).toBeNull();
});

test('/goal without a session shows help/status without allocating a conversation', async () => {
  const create = vi.spyOn(api.providers, 'createSession');
  const f = await fixture({ session: null });
  await f.input('/goal'); await f.submit();
  expect(api.commands.goal).toHaveBeenCalledWith(null, '');
  expect(create).not.toHaveBeenCalled();
  expect(f.sendMessage).not.toHaveBeenCalled();
});

test('goal control failures preserve the command draft', async () => {
  vi.mocked(api.commands.goal).mockImplementation(async () => json({ error: 'Native owner unavailable' }, 409));
  const f = await fixture();
  await f.input('/goal pause'); await f.submit();
  expect(f.result.current.input).toBe('/goal pause');
  expect(f.addMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', content: 'Native owner unavailable' }));
});

test('a late goal response cannot overwrite a different session or a newer draft', async () => {
  let finish!: (value: Response) => void;
  vi.mocked(api.commands.goal).mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  const f = await fixture();
  await f.input('/goal edit');
  let pending!: Promise<void>;
  act(() => { pending = f.result.current.handleSubmit({ preventDefault() {} } as never); });
  f.rerender({ session: 'other', provider: 'codex', busy: false });
  await f.input('Other session draft');
  await act(async () => { finish(json({ message: 'Old session goal', draft: '/goal edit OLD' })); await pending; });
  expect(f.result.current.input).toBe('Other session draft');
  expect(f.addMessage).not.toHaveBeenCalled();
});

test('/plan toggles the real outgoing mode and /plan off returns to normal approvals', async () => {
  const f = await fixture();
  await f.input('/plan'); await f.submit();
  expect(f.result.current.permissionMode).toBe('plan');
  expect(f.sendMessage).not.toHaveBeenCalled();
  await f.input('Explore the design'); await f.submit();
  expect(f.sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({
    options: expect.objectContaining({ permissionMode: 'plan', codexPlanMode: true }),
  }));
  await f.input('/plan off'); await f.submit();
  expect(f.result.current.permissionMode).toBe('default');
  await f.input('Implement it'); await f.submit();
  expect(f.sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({
    options: expect.objectContaining({ permissionMode: 'default', codexPlanMode: false }),
  }));
});

test('/plan <prompt> sets plan options on the first send without waiting for React state', async () => {
  const f = await fixture();
  await f.input('/plan Design a migration'); await f.submit();
  expect(f.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
    content: '/plan Design a migration',
    options: expect.objectContaining({ permissionMode: 'plan', codexPlanMode: true }),
  }));
});

test('Enter executes the exact native command before palette debounce, but Tab only completes it', async () => {
  const f = await fixture();
  const typePlan = async () => {
    await act(async () => f.result.current.handleInputChange({
      target: { value: '/plan', selectionStart: 5, style: {} },
    } as never));
  };
  const key = async (value: string) => {
    await act(async () => f.result.current.handleKeyDown({
      key: value, nativeEvent: { isComposing: false }, preventDefault() {},
      ctrlKey: false, altKey: false, metaKey: false, shiftKey: false,
    } as never));
  };
  await typePlan(); await key('Tab');
  expect(f.result.current.input).toBe('/plan ');
  expect(f.result.current.permissionMode).toBe('default');
  await typePlan(); await key('Enter');
  await waitFor(() => expect(f.result.current.permissionMode).toBe('plan'));
  expect(f.result.current.input).toBe('');
  expect(api.commands.goal).not.toHaveBeenCalled();
  expect(f.sendMessage).not.toHaveBeenCalled();
});

test('an older backend or other provider cannot silently receive native commands as ordinary text', async () => {
  vi.mocked(api.commands.list).mockImplementation(async () => json({ builtIn: [], custom: [] }));
  const f = await fixture({}, false);
  for (const command of ['/goal Finish it', '/plan Design it']) {
    await f.input(command); await f.submit();
    expect(f.result.current.input).toBe(command);
  }
  expect(f.sendMessage).not.toHaveBeenCalled();
  expect(f.addMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', content: expect.stringContaining('not advertised') }));
  f.rerender({ session: 'app', provider: 'claude', busy: false });
  await f.input('/goal Finish it'); await f.submit();
  expect(f.sendMessage).not.toHaveBeenCalled();
  expect(f.addMessage).toHaveBeenLastCalledWith(expect.objectContaining({ content: expect.stringContaining('only for Codex') }));
});

test('starting a goal in Plan Mode is rejected without changing modes or losing the objective', async () => {
  const f = await fixture();
  await f.input('/plan on'); await f.submit();
  await f.input('/goal Finish it'); await f.submit();
  expect(f.result.current.input).toBe('/goal Finish it');
  expect(f.result.current.permissionMode).toBe('plan');
  expect(f.sendMessage).not.toHaveBeenCalled();
});

test('missing node Plan capability cannot be faked by a command catalog entry', async () => {
  const f = await fixture({ planAvailable: false });
  await f.input('/plan on'); await f.submit();
  expect(f.result.current.permissionMode).toBe('default');
  expect(f.result.current.input).toBe('/plan on');
  expect(f.sendMessage).not.toHaveBeenCalled();
  expect(f.addMessage).toHaveBeenCalledWith(expect.objectContaining({
    type: 'error', content: expect.stringContaining('not available'),
  }));
});

test('double-submit cannot allocate two new native goal sessions', async () => {
  let finish!: (value: Response) => void;
  const create = vi.spyOn(api.providers, 'createSession').mockImplementation(() =>
    new Promise((resolve) => { finish = resolve; }));
  const f = await fixture({ session: null });
  await f.input('/goal Finish it');
  let first!: Promise<void>;
  act(() => { first = f.result.current.handleSubmit({ preventDefault() {} } as never); });
  await f.submit();
  expect(create).toHaveBeenCalledTimes(1);
  await act(async () => { finish(json({ data: { sessionId: 'created' } })); await first; });
  expect(f.sendMessage).toHaveBeenCalledTimes(1);
  expect(f.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'created' }));
});

test('navigation while allocating a goal session cannot dispatch work or clear the newly selected draft', async () => {
  let finish!: (value: Response) => void;
  vi.spyOn(api.providers, 'createSession').mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  const f = await fixture({ session: null });
  await f.input('/goal Finish it');
  let pending!: Promise<void>;
  act(() => { pending = f.result.current.handleSubmit({ preventDefault() {} } as never); });
  f.rerender({ session: 'other', provider: 'codex', busy: false });
  await f.input('Other session draft');
  await act(async () => { finish(json({ data: { sessionId: 'created' } })); await pending; });
  expect(f.sendMessage).not.toHaveBeenCalled();
  expect(f.onSessionEstablished).not.toHaveBeenCalled();
  expect(f.result.current.input).toBe('Other session draft');
});

test('native Plan question UI returns stable ids and honors restricted/secret questions', async () => {
  const onDecision = vi.fn();
  const view = render(<AskUserQuestionPanel request={{
    requestId: 'question', toolName: 'AskUserQuestion', input: { questions: [{
      id: 'approach', question: 'Which migration?', options: [{ label: 'Small', description: 'Small change' }],
      allowOther: false,
    }] },
  }} onDecision={onDecision} />);
  expect(screen.queryByText('Other...')).toBeNull();
  fireEvent.click(screen.getByText('Small'));
  fireEvent.click(screen.getByRole('button', { name: /Submit/ }));
  expect(onDecision).toHaveBeenCalledWith('question', expect.objectContaining({
    updatedInput: expect.objectContaining({ answers: { approach: 'Small' } }),
  }));
  view.unmount();
  render(<AskUserQuestionPanel request={{
    requestId: 'secret', toolName: 'AskUserQuestion', input: { questions: [{
      id: 'secret', question: 'Secret?', options: [], isSecret: true,
    }] },
  }} onDecision={onDecision} />);
  fireEvent.click(screen.getByText('Other...'));
  expect(document.querySelector('input[type="password"]')).not.toBeNull();
});

test('/plan works across Claude and Antigravity, while Codex /compact, /review and Antigravity /compact route through chat.send', async () => {
  const executeSpy = vi.spyOn(api.commands, 'execute').mockImplementation(async (payload: any) =>
    json({ type: 'builtin', action: 'fork', data: { title: payload.rawArgs || undefined } }));
  const onForkSession = vi.fn();

  vi.mocked(api.commands.list).mockImplementation(async (_, provider) => {
    if (provider === 'codex') {
      return json({
        builtIn: [
          { name: '/fork', namespace: 'builtin', metadata: { type: 'builtin' } },
          ...['/goal', '/plan', '/compact', '/review'].map((name) => ({
            name, namespace: 'builtin', metadata: { type: 'native', provider: 'codex' },
          })),
        ],
        custom: [],
      });
    }
    if (provider === 'antigravity' || provider === 'copilot') {
      return json({
        builtIn: ['/plan', '/compact'].map((name) => ({
          name, namespace: 'builtin', metadata: { type: 'native', provider },
        })),
        custom: [],
      });
    }
    return json({
      builtIn: [{ name: '/plan', namespace: 'builtin', metadata: { type: 'native', provider: 'claude' } }],
      custom: [],
    });
  });

  const sendMessage = vi.fn(), addMessage = vi.fn();
  const view = renderHook(({ session, provider }: { session: string | null; provider: LLMProvider }) => {
    const [permissionMode, selectPermissionMode] = useState<PermissionMode>('default');
    const composer = useChatComposerState({
      selectedProject: PROJECT, selectedSession: session ? { id: session } : null,
      currentSessionId: session, provider, permissionMode, selectPermissionMode,
      cyclePermissionMode: () => {}, resolvePermissionModeForProvider: (_, mode) => mode as PermissionMode,
      currentProviderModel: 'test-model', currentProviderEffort: 'high',
      isLoading: false, canAbortSession: false, tokenBudget: null, sendMessage, addMessage,
      onForkSession, scrollToBottom: () => {}, setIsUserScrolledUp: () => {},
      setPendingPermissionRequests: () => {},
    });
    return { ...composer, permissionMode };
  }, { initialProps: { session: 'app' as string | null, provider: 'codex' as LLMProvider } });

  const send = async (text: string) => {
    await act(async () => { view.result.current.setInput(text); });
    await act(async () => { await view.result.current.handleSubmit({ preventDefault() {} } as never); });
  };

  await waitFor(() => expect(view.result.current.slashCommandsCount).toBe(5));

  // Codex /compact and /review go directly to chat.send, never /api/commands/execute
  await send('/compact');
  expect(sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'chat.send', content: '/compact' }));
  await send('/review base main');
  expect(sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'chat.send', content: '/review base main' }));
  expect(executeSpy).not.toHaveBeenCalled();

  // /fork built-in runs via /api/commands/execute and invokes onForkSession
  await send('/fork Branch A');
  await waitFor(() => expect(onForkSession).toHaveBeenCalledWith('Branch A'));

  // Claude /plan toggles and sends permissionMode='plan' without codexPlanMode
  view.rerender({ session: 'app', provider: 'claude' });
  await waitFor(() => expect(view.result.current.slashCommandsCount).toBe(1));
  await send('/plan Design the schema');
  expect(sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({
    type: 'chat.send',
    content: '/plan Design the schema',
    options: expect.objectContaining({ permissionMode: 'plan' }),
  }));
  expect(sendMessage.mock.calls.at(-1)?.[0]?.options?.codexPlanMode).toBeUndefined();

  // Antigravity /compact works on an existing session and rejects on an empty new chat
  view.rerender({ session: 'app', provider: 'antigravity' });
  await waitFor(() => expect(view.result.current.slashCommandsCount).toBe(2));
  await send('/compact');
  expect(sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'chat.send', content: '/compact' }));

  const sendCountBeforeEmptyCompact = sendMessage.mock.calls.length;
  view.rerender({ session: null, provider: 'antigravity' });
  await send('/compact');
  expect(sendMessage.mock.calls.length).toBe(sendCountBeforeEmptyCompact);
  expect(addMessage).toHaveBeenLastCalledWith(expect.objectContaining({
    type: 'error',
    content: expect.stringContaining('Start a conversation'),
  }));

  // Copilot takes the plan request as ordinary text, in its plan mode; its /compact needs a conversation too
  view.rerender({ session: 'app', provider: 'copilot' });
  await waitFor(() => expect(view.result.current.slashCommandsCount).toBe(2));
  await send('/plan');
  expect(addMessage).toHaveBeenLastCalledWith(expect.objectContaining({ content: expect.stringContaining('GitHub Copilot Plan Mode') }));
  await send('/plan Design the schema');
  expect(sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({
    type: 'chat.send',
    content: 'Design the schema',
    options: expect.objectContaining({ permissionMode: 'plan' }),
  }));
  await send('/compact');
  expect(sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'chat.send', content: '/compact' }));
  const sendCountBeforeCopilotCompact = sendMessage.mock.calls.length;
  view.rerender({ session: null, provider: 'copilot' });
  await send('/compact');
  expect(sendMessage.mock.calls.length).toBe(sendCountBeforeCopilotCompact);
});

test('/swarm routes tasks to Antigravity, opens Swarm Board with /swarm board even while busy, and rejects non-Antigravity providers', async () => {
  vi.mocked(api.commands.list).mockImplementation(async (_, provider) => json({
    builtIn: provider === 'antigravity'
      ? [{ name: '/swarm', namespace: 'builtin', metadata: { type: 'native', provider: 'antigravity', completeOnly: true } }]
      : [],
    custom: [],
  }));
  const executeSpy = vi.spyOn(api.commands, 'execute');
  const sendMessage = vi.fn(), addMessage = vi.fn(), onOpenSwarmBoard = vi.fn();

  type SwarmTestProps = { provider: LLMProvider; busy: boolean; hasActiveSwarm: boolean };
  const view = renderHook(({ provider, busy, hasActiveSwarm }: SwarmTestProps) => {
    const [permissionMode, selectPermissionMode] = useState<PermissionMode>('default');
    return useChatComposerState({
      selectedProject: PROJECT,
      selectedSession: { id: 'ag-1' },
      currentSessionId: 'ag-1',
      provider,
      permissionMode,
      selectPermissionMode,
      cyclePermissionMode: () => {},
      resolvePermissionModeForProvider: (_, mode) => mode as PermissionMode,
      currentProviderModel: 'gemini-4-carbon',
      currentProviderEffort: 'default',
      isLoading: busy,
      canAbortSession: busy,
      tokenBudget: null,
      sendMessage,
      addMessage,
      hasActiveSwarm,
      onOpenSwarmBoard,
      scrollToBottom: () => {},
      setIsUserScrolledUp: () => {},
      setPendingPermissionRequests: () => {},
    });
  }, { initialProps: { provider: 'antigravity' as LLMProvider, busy: false, hasActiveSwarm: false } });

  await waitFor(() => expect(view.result.current.slashCommandsCount).toBe(1));

  const submit = async (text: string) => {
    await act(async () => { view.result.current.setInput(text); });
    await act(async () => { await view.result.current.handleSubmit({ preventDefault() {} } as never); });
  };

  // Bare /swarm with no active swarm prints usage hint without sending
  await submit('/swarm');
  expect(sendMessage).not.toHaveBeenCalled();
  expect(onOpenSwarmBoard).not.toHaveBeenCalled();
  expect(addMessage).toHaveBeenLastCalledWith(expect.objectContaining({
    type: 'assistant',
    content: expect.stringContaining('/swarm <task>'),
  }));

  // /swarm <task> dispatches directly to Antigravity runtime
  await submit('/swarm Refactor auth and run tests');
  expect(sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({
    type: 'chat.send',
    sessionId: 'ag-1',
    content: '/swarm Refactor auth and run tests',
  }));
  expect(executeSpy).not.toHaveBeenCalled();

  // /swarm board opens the board even while a turn is actively running
  view.rerender({ provider: 'antigravity', busy: true, hasActiveSwarm: true });
  await submit('/swarm board');
  expect(onOpenSwarmBoard).toHaveBeenCalledTimes(1);
  expect(view.result.current.queuedDraft).toBeNull();

  // Bare /swarm opens the board when a swarm already exists
  await submit('/swarm');
  expect(onOpenSwarmBoard).toHaveBeenCalledTimes(2);

  // Non-Antigravity provider rejects /swarm cleanly
  view.rerender({ provider: 'codex', busy: false, hasActiveSwarm: false });
  await submit('/swarm Do something');
  expect(addMessage).toHaveBeenLastCalledWith(expect.objectContaining({
    type: 'error',
    content: expect.stringContaining('Google Antigravity'),
  }));
});

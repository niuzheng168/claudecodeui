import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

import { i18n } from '@/modules/i18n';
import {
  resetPublishedBackgroundWork,
  usePublishSessionBackgroundWork,
  useSessionBackgroundWork,
} from '@/modules/chat/utils/backgroundWork';
import { readBackgroundTaskStops, resetBackgroundTaskStops } from '@/modules/chat/utils/backgroundTaskStops';
import type { BackgroundTaskSummary, ChatMessage } from '@/shared/types';

/**
 * The open chat hands its session's tasks to the workspace header, which sits
 * outside it: the running ones, and the latest finished agents, workflows and
 * backgrounded commands, each acting on the chat's current rows.
 */

const toolRow = (overrides: Partial<ChatMessage>): ChatMessage => ({
  type: 'assistant',
  content: '',
  timestamp: '2026-12-10T10:32:10.000Z',
  isToolUse: true,
  ...overrides,
});

const MESSAGES: ChatMessage[] = [
  toolRow({ toolName: 'Read', toolId: 'toolu_read', toolInput: '{}' }),
  toolRow({ toolName: 'Bash', toolId: 'toolu_fg', toolInput: '{"command":"ls","description":"List files"}' }),
  toolRow({
    toolName: 'Agent',
    toolId: 'toolu_done',
    toolInput: '{"description":"Find the bug"}',
    subagent: { id: 'agent-done', status: 'completed', description: 'Find the bug' },
  }),
  toolRow({
    toolName: 'Bash',
    toolId: 'toolu_bg',
    toolInput: '{"command":"sleep 60","description":"Wait a minute","run_in_background":true}',
    toolResult: { content: 'Command running in background', isError: false, toolUseResult: { backgroundTaskId: 'bg-1' } },
  }),
  toolRow({
    toolName: 'Agent',
    toolId: 'toolu_running',
    taskStatus: { status: 'running', description: 'Survey the repo', usage: { totalTokens: 1, toolUses: 3, durationMs: 1 } },
    subagent: { id: 'agent-running', status: 'running', description: 'Survey the repo' },
  }),
];

const t = i18n.getFixedT('en');

function publisher(overrides: Partial<Parameters<typeof usePublishSessionBackgroundWork>[0]> = {}) {
  const options = {
    enabled: true,
    sessionId: 'session-1',
    messages: MESSAGES,
    tasks: undefined as BackgroundTaskSummary[] | undefined,
    sendMessage: vi.fn(),
    openViewer: vi.fn(),
    onReveal: vi.fn(),
    onLoadAll: vi.fn(),
    t,
    ...overrides,
  };
  const hook = renderHook((props: typeof options) => {
    usePublishSessionBackgroundWork(props);
    return useSessionBackgroundWork(props.sessionId);
  }, { initialProps: options });
  return { ...hook, options };
}

afterEach(() => {
  resetPublishedBackgroundWork();
  resetBackgroundTaskStops();
});

describe('the session background work the chat publishes', () => {
  it('lists the running agent and, newest first, the finished agent and backgrounded command; not plain tool calls', () => {
    const { result } = publisher();

    expect(result.current?.running.map((item) => [item.kind, item.name, item.progress, item.status])).toEqual([
      ['Agent', 'Survey the repo', '3 tools', 'running'],
    ]);
    expect(result.current?.finished.map((item) => [item.key, item.kind, item.name, item.status])).toEqual([
      // A backgrounded command from history says nothing of how it ended.
      ['toolu_bg', 'Command', 'Wait a minute', undefined],
      ['toolu_done', 'Agent', 'Find the bug', 'completed'],
    ]);
  });

  it('lists a task the activity map has whose row is not loaded, and drops one the server said has ended', () => {
    const { result } = publisher({
      tasks: [{ taskId: 'agent-earlier', toolUseId: 'toolu_not_loaded', taskType: 'local_agent', description: 'Earlier agent', startedAt: 1 }],
    });
    expect(result.current?.running.map((item) => item.name)).toEqual(['Survey the repo', 'Earlier agent']);
  });

  it('lists the commands the session\'s agents started too, marked as theirs, which the strip leaves to them', () => {
    const { result } = publisher({
      tasks: [
        { taskId: 'bg-own', toolUseId: 'toolu_bg', taskType: 'local_bash', description: 'Wait a minute', startedAt: 1 },
        { taskId: 'bg-nested', toolUseId: 'toolu_in_agent', taskType: 'local_bash', description: 'Wait 400 seconds', startedAt: 2, nested: true },
      ],
    });
    expect(result.current?.running.map((item) => [item.name, Boolean(item.nested), Boolean(item.open), Boolean(item.view)])).toEqual([
      ['Survey the repo', false, true, true],
      ['Wait a minute', false, true, true],
      // No card in this transcript to reveal, but its output is on the node.
      ['Wait 400 seconds', true, false, true],
    ]);
  });

  it('opens the viewer, reveals the row and stops the task through the chat that published them', () => {
    const { result, options } = publisher();
    const running = result.current!.running[0];

    act(() => running.view?.());
    expect(options.openViewer).toHaveBeenCalledWith(expect.objectContaining({ kind: 'agent', agentId: 'agent-running' }));

    act(() => running.open?.());
    expect(options.onReveal).toHaveBeenCalledWith(MESSAGES[4]);

    act(() => result.current?.stop?.('agent-running'));
    expect(options.sendMessage).toHaveBeenCalledWith({ type: 'chat.stop-task', sessionId: 'session-1', taskId: 'agent-running' });
    expect(readBackgroundTaskStops('session-1').stopping.has('agent-running')).toBe(true);

    const command = result.current!.finished[0];
    act(() => command.view?.());
    expect(options.openViewer).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'output', taskId: 'bg-1' }));
  });

  it('keeps the same list while only streamed text changes, and withdraws it when the chat goes', () => {
    const { result, rerender, unmount, options } = publisher();
    const first = result.current;

    rerender({ ...options, messages: [...MESSAGES, { type: 'assistant', content: 'still typing…', timestamp: '2026-12-10T10:33:00.000Z' }] });
    expect(result.current).toBe(first);

    const finishedAgent = toolRow({
      toolName: 'Agent',
      toolId: 'toolu_running',
      taskStatus: { status: 'completed', description: 'Survey the repo' },
      subagent: { id: 'agent-running', status: 'completed', description: 'Survey the repo' },
    });
    rerender({ ...options, messages: [...MESSAGES.slice(0, 4), finishedAgent] });
    expect(result.current).not.toBe(first);
    expect(result.current?.running).toEqual([]);
    expect(result.current?.finished[0]).toEqual(expect.objectContaining({ key: 'toolu_running', status: 'completed' }));

    unmount();
    const reader = renderHook(() => useSessionBackgroundWork('session-1'));
    expect(reader.result.current).toBeNull();
  });

  it('publishes nothing for a side chat', () => {
    const { result } = publisher({ enabled: false });
    expect(result.current).toBeNull();
  });
});

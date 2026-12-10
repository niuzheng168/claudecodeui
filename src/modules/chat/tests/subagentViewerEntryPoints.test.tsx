import { afterEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';

import '@/modules/i18n';
import type { BackgroundTaskSummary, ChatMessage, SubagentActivity, SubagentInfo, SubagentTranscript } from '@/shared/types';
import { TranscriptSessionContext } from '@/modules/chat/context/TranscriptSessionContext';
import { SubagentViewerContext, type SubagentViewerTarget } from '@/modules/chat/context/SubagentViewerContext';

const { tailAnswers, subagentTranscript } = vi.hoisted(() => {
  // Each read takes the next answer; the last one repeats. `html` is a node without the route.
  const tailAnswers: Array<Partial<SubagentTranscript> | 'html'> = [];
  const subagentTranscript = vi.fn(async () => {
    const answer = tailAnswers.length > 1 ? tailAnswers.shift()! : tailAnswers[0];
    if (!answer || answer === 'html') {
      return { ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token <'); } };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ success: true, data: { agentId: 'a1', status: 'running', activity: [], total: 0, offset: 0, nextOffset: null, ...answer } }),
    };
  });
  return { tailAnswers, subagentTranscript };
});
vi.mock('@/shared/api', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  api: { subagentTranscript },
}));

const { SubagentPanel } = await import('@/modules/chat/tools/SubagentPanel');
const { BackgroundTasksStrip } = await import('@/modules/chat/transcript/BackgroundTasksStrip');
const { ToolRenderer } = await import('@/modules/chat/tools/ToolRenderer');

afterEach(() => {
  tailAnswers.length = 0;
  subagentTranscript.mockClear();
  vi.useRealTimers();
});

function withViewer(children: React.ReactNode, openViewer: ((target: SubagentViewerTarget) => void) | null) {
  return (
    <TranscriptSessionContext.Provider value={{ sessionId: 'session-1' }}>
      <SubagentViewerContext.Provider value={openViewer}>{children}</SubagentViewerContext.Provider>
    </TranscriptSessionContext.Provider>
  );
}

const inline: SubagentActivity[] = [{ kind: 'text', content: 'From the last history load.' }];
const runningAgent: SubagentInfo = { id: 'a1', type: 'Explore', description: 'Survey the repo', status: 'running', activityCount: 1 };

describe('the subagent card', () => {
  it('opens the full transcript with what it already holds to fall back on', () => {
    const openViewer = vi.fn();
    render(withViewer(
      <SubagentPanel
        toolInput={{ prompt: 'Find every viewer' }}
        toolResult={{ content: 'Two viewers.', isError: false }}
        subagent={{ ...runningAgent, status: 'completed' }}
        activity={inline}
        createDiff={() => []}
      />,
      openViewer,
    ));

    fireEvent.click(screen.getByRole('button', { name: 'View full transcript' }));
    expect(openViewer).toHaveBeenCalledWith({
      kind: 'agent',
      agentId: 'a1',
      title: 'Explore / Survey the repo',
      fallback: {
        activity: inline,
        activityCount: 1,
        prompt: 'Find every viewer',
        result: 'Two viewers.',
        status: 'completed',
        model: undefined,
      },
    });
  });

  it('offers no viewer outside a session', () => {
    render(<SubagentPanel toolInput={{}} subagent={runningAgent} activity={inline} createDiff={() => []} />);
    expect(screen.queryByRole('button', { name: 'View full transcript' })).toBeNull();
  });

  it('re-reads a running agent\'s newest steps while it is open', async () => {
    vi.useFakeTimers();
    tailAnswers.push(
      { activity: [{ kind: 'text', content: 'From the last history load.' }, { kind: 'text', content: 'A newer step.' }], total: 2 },
      { status: 'completed', activity: [{ kind: 'text', content: 'From the last history load.' }, { kind: 'text', content: 'A newer step.' }, { kind: 'text', content: 'Finished.' }], total: 3 },
    );
    render(withViewer(
      <SubagentPanel toolInput={{}} subagent={runningAgent} activity={inline} createDiff={() => []} />,
      vi.fn(),
    ));
    // Nothing is read while the card is closed.
    expect(subagentTranscript).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { expanded: false }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(subagentTranscript).toHaveBeenCalledWith('session-1', 'a1', { tail: 200 }, expect.anything());
    expect(screen.getByText('A newer step.')).toBeTruthy();

    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(screen.getByText('Finished.')).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(subagentTranscript).toHaveBeenCalledTimes(2);
  });

  it('keeps the history timeline on a node without the route', async () => {
    tailAnswers.push('html');
    render(withViewer(
      <SubagentPanel toolInput={{}} subagent={runningAgent} activity={inline} createDiff={() => []} />,
      vi.fn(),
    ));
    fireEvent.click(screen.getByRole('button', { expanded: false }));
    await act(async () => {});
    expect(screen.getByText('From the last history load.')).toBeTruthy();
  });
});

const toolRow = (overrides: Partial<ChatMessage>): ChatMessage => ({
  type: 'assistant',
  content: '',
  timestamp: '2026-08-21T10:32:10.000Z',
  isToolUse: true,
  ...overrides,
});

describe('the background tasks strip', () => {
  it('opens what a task is doing, and still reaches its card', () => {
    const openViewer = vi.fn();
    const onReveal = vi.fn();
    const nestedCommand: BackgroundTaskSummary = {
      taskId: 'bnested01', toolUseId: 'toolu_in_agent', taskType: 'local_bash', description: 'npm test', startedAt: 1, nested: true,
    };
    render(withViewer(
      <BackgroundTasksStrip
        sessionId="session-1"
        sendMessage={() => {}}
        onReveal={onReveal}
        onLoadAll={() => {}}
        tasks={[nestedCommand]}
        messages={[
          toolRow({
            toolName: 'Agent',
            toolId: 'toolu_agent_1',
            isSubagentContainer: true,
            subagent: runningAgent,
            taskStatus: { status: 'running', description: 'Survey the repo' },
          }),
          toolRow({
            toolName: 'Bash',
            toolId: 'toolu_bash_1',
            toolInput: JSON.stringify({ command: 'npm run build' }),
            toolResult: { content: 'Command running in background with ID: bbuild01.', isError: false, toolUseResult: { backgroundTaskId: 'bbuild01' } },
            taskStatus: { status: 'running', taskId: 'bbuild01', description: 'npm run build' },
          }),
        ]}
      />,
      openViewer,
    ));

    fireEvent.click(screen.getByRole('button', { name: /Survey the repo/ }));
    expect(openViewer).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'agent', agentId: 'a1' }));
    fireEvent.click(screen.getByRole('button', { name: /npm run build/ }));
    expect(openViewer).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'output', taskId: 'bbuild01' }));

    // Scrolling to the card is one click further.
    fireEvent.click(screen.getAllByRole('button', { name: 'Show in conversation' })[0]);
    expect(onReveal).toHaveBeenCalledWith(expect.objectContaining({ toolId: 'toolu_agent_1' }));
  });

  it('opens a task an agent launched, which has no card of its own', () => {
    const openViewer = vi.fn();
    render(withViewer(
      <BackgroundTasksStrip
        sessionId="session-1"
        sendMessage={() => {}}
        onReveal={() => {}}
        onLoadAll={() => {}}
        tasks={[{ taskId: 'bnested01', toolUseId: 'toolu_in_agent', taskType: 'local_bash', description: 'npm test', startedAt: 1, nested: true }]}
        messages={[]}
      />,
      openViewer,
    ));
    fireEvent.click(screen.getByRole('button', { name: /npm test/ }));
    expect(openViewer).toHaveBeenCalledWith({ kind: 'output', taskId: 'bnested01', title: 'Command · npm test' });
  });
});

describe('a backgrounded command row', () => {
  it('offers its output viewer once its launch names a task', () => {
    const openViewer = vi.fn();
    render(withViewer(
      <ToolRenderer
        toolName="Bash"
        toolInput={{ command: 'npm run build', run_in_background: true }}
        toolResult={{ content: 'Command running in background with ID: bbuild01.', isError: false, toolUseResult: { backgroundTaskId: 'bbuild01' } }}
        mode="input"
      />,
      openViewer,
    ));
    fireEvent.click(screen.getByRole('button', { name: 'View output' }));
    expect(openViewer).toHaveBeenCalledWith({
      kind: 'output', taskId: 'bbuild01', title: 'npm run build', fallbackOutput: 'Command running in background with ID: bbuild01.',
    });
  });

  it('offers nothing for a command that ran in the foreground', () => {
    render(withViewer(
      <ToolRenderer toolName="Bash" toolInput={{ command: 'ls' }} toolResult={{ content: 'README.md', isError: false }} mode="input" />,
      vi.fn(),
    ));
    expect(screen.queryByRole('button', { name: 'View output' })).toBeNull();
  });
});

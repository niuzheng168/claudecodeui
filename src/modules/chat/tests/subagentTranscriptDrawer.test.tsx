import { afterEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';

import '@/modules/i18n';
import type { BackgroundTaskOutput, SubagentTranscript } from '@/shared/types';
import type { SubagentViewerTarget } from '@/modules/chat/context/SubagentViewerContext';

// What the node answers for each agent / task id; a function stands in for a
// node whose answer is not a JSON envelope at all.
type Answer = { status: number; body: unknown } | 'html';
const { answers, subagentTranscript, backgroundTaskOutput } = vi.hoisted(() => {
  const answers = new Map<string, Answer[]>();
  const respond = (key: string) => {
    const queue = answers.get(key) ?? [];
    const answer = queue.length > 1 ? queue.shift()! : queue[0];
    if (!answer || answer === 'html') {
      // An old node serves its app page, with a 200, for any unknown route.
      return { ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token <'); } };
    }
    return { ok: answer.status < 400, status: answer.status, json: async () => answer.body };
  };
  const subagentTranscript = vi.fn(async (_sessionId: string, agentId: string, page: { offset?: number; tail?: number }) =>
    respond(`agent:${agentId}:${page.tail !== undefined ? 'tail' : page.offset ?? 0}`));
  const backgroundTaskOutput = vi.fn(async (_sessionId: string, taskId: string) => respond(`output:${taskId}`));
  return { answers, subagentTranscript, backgroundTaskOutput };
});
vi.mock('@/shared/api', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  api: { subagentTranscript, backgroundTaskOutput },
}));

const { SubagentTranscriptDrawer } = await import('@/modules/chat/tools/SubagentTranscriptDrawer');

const page = (fields: Partial<SubagentTranscript>): { status: number; body: unknown } => ({
  status: 200,
  body: {
    success: true,
    data: {
      agentId: 'a1', status: 'completed', activity: [], total: 0, offset: 0, nextOffset: null, ...fields,
    } satisfies SubagentTranscript,
  },
});

const renderDrawer = (target: SubagentViewerTarget | null, onClose = vi.fn()) => render(
  <SubagentTranscriptDrawer target={target} sessionId="session-1" onClose={onClose} createDiff={() => []} />,
);

afterEach(() => {
  answers.clear();
  subagentTranscript.mockClear();
  backgroundTaskOutput.mockClear();
  vi.useRealTimers();
});

describe('the subagent transcript drawer', () => {
  it('reads the agent\'s transcript, shows its task once, and pages through the rest', async () => {
    vi.useFakeTimers();
    answers.set('agent:a1:0', [page({
      prompt: 'Find every viewer',
      activity: [
        { kind: 'user', content: 'Find every viewer' },
        { kind: 'text', content: 'Looking now.' },
      ],
      total: 3,
      nextOffset: 2,
    })]);
    answers.set('agent:a1:2', [page({ activity: [{ kind: 'user', content: 'Also check the drawer.' }], total: 3, offset: 2 })]);

    renderDrawer({ kind: 'agent', agentId: 'a1', title: 'Explore / Survey' });
    expect(screen.getByText('Reading the agent\'s transcript…')).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    expect(subagentTranscript).toHaveBeenCalledWith('session-1', 'a1', { offset: 0, limit: 500 }, expect.anything());
    expect(screen.getByRole('heading', { name: 'Explore / Survey' })).toBeTruthy();
    // The task shows in its own box, not again as the first turn.
    expect(screen.getAllByText('Find every viewer')).toHaveLength(1);
    expect(screen.getByText('Looking now.')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Load more (2 of 3)' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(subagentTranscript).toHaveBeenLastCalledWith('session-1', 'a1', { offset: 2, limit: 500 });
    expect(screen.getByText('Also check the drawer.')).toBeTruthy();
    expect(screen.getByText('Sent to the agent')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Load more/ })).toBeNull();
    // A completed agent is read once.
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(subagentTranscript).toHaveBeenCalledTimes(2);
  });

  it('re-reads a running agent every few seconds and stops once it completes', async () => {
    vi.useFakeTimers();
    answers.set('agent:a1:0', [
      page({ status: 'running', activity: [{ kind: 'text', content: 'Step one.' }], total: 1 }),
      page({ status: 'running', activity: [{ kind: 'text', content: 'Step one.' }, { kind: 'text', content: 'Step two.' }], total: 2 }),
      page({ status: 'completed', activity: [{ kind: 'text', content: 'Step one.' }, { kind: 'text', content: 'Step two.' }, { kind: 'text', content: 'Done.' }], total: 3 }),
    ]);

    renderDrawer({ kind: 'agent', agentId: 'a1' });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByText('running')).toBeTruthy();
    expect(screen.queryByText('Step two.')).toBeNull();

    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(screen.getByText('Step two.')).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(screen.getByText('Done.')).toBeTruthy();
    expect(screen.getByText('done')).toBeTruthy();
    expect(subagentTranscript).toHaveBeenCalledTimes(3);

    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(subagentTranscript).toHaveBeenCalledTimes(3);
  });

  it('stops re-reading when the drawer closes', async () => {
    vi.useFakeTimers();
    answers.set('agent:a1:0', [page({ status: 'running', activity: [{ kind: 'text', content: 'Working.' }], total: 1 })]);
    const { rerender } = renderDrawer({ kind: 'agent', agentId: 'a1' });
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(subagentTranscript).toHaveBeenCalledTimes(2);

    rerender(<SubagentTranscriptDrawer target={null} sessionId="session-1" onClose={vi.fn()} createDiff={() => []} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(subagentTranscript).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('Working.')).toBeNull();
  });

  it('falls back to what the card holds on a node without the route', async () => {
    answers.set('agent:a1:0', ['html']);
    renderDrawer({
      kind: 'agent',
      agentId: 'a1',
      fallback: { prompt: 'Find every viewer', activity: [{ kind: 'text', content: 'From history.' }], result: 'Two viewers.' },
    });
    expect(await screen.findByText(/This node needs an update to show the full transcript/)).toBeTruthy();
    expect(screen.getByText('Find every viewer')).toBeTruthy();
    expect(screen.getByText('From history.')).toBeTruthy();
    expect(screen.getByText('Two viewers.')).toBeTruthy();
  });

  it('says why when the node has the route but no transcript for the agent', async () => {
    answers.set('agent:a1:0', [{ status: 404, body: { success: false, error: { code: 'SUBAGENT_NOT_FOUND', message: 'Subagent "a1" was not found.' } } }]);
    renderDrawer({ kind: 'agent', agentId: 'a1', fallback: { activity: [{ kind: 'text', content: 'From history.' }] } });
    expect(await screen.findByText('The full transcript is not available: Subagent "a1" was not found.')).toBeTruthy();
    expect(screen.getByText('From history.')).toBeTruthy();
  });

  it('opens an agent the agent spawned in its place, and goes back', async () => {
    vi.useFakeTimers();
    answers.set('agent:a1:0', [page({
      activity: [{ kind: 'tool', toolId: 't1', toolName: 'Agent', toolInput: { description: 'Nested check' }, agentId: 'a2', toolResult: { content: 'ok', isError: false } }],
      total: 1,
    })]);
    answers.set('agent:a2:0', [page({ agentId: 'a2', activity: [{ kind: 'text', content: 'Nested work.' }], total: 1 })]);

    renderDrawer({ kind: 'agent', agentId: 'a1', title: 'Parent agent' });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    fireEvent.click(screen.getByRole('button', { name: 'Open this agent\'s transcript' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByText('Nested work.')).toBeTruthy();
    expect(screen.getAllByText('Nested check').length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByRole('heading', { name: 'Parent agent' })).toBeTruthy();
    expect(screen.queryByText('Nested work.')).toBeNull();
  });

  it('follows a backgrounded command\'s output while it runs, and falls back on an old node', async () => {
    vi.useFakeTimers();
    const output = (fields: Partial<BackgroundTaskOutput>) => ({
      status: 200,
      body: { success: true, data: { taskId: 'b1', status: 'running', outputFile: '/tmp/claude-1000/p/s/tasks/b1.output', content: '', truncated: false, size: 0, ...fields } },
    });
    answers.set('output:b1', [
      output({ content: 'building…\n', size: 10 }),
      output({ status: 'completed', content: 'building…\nPASS\n', size: 15 }),
    ]);

    const { unmount } = renderDrawer({ kind: 'output', taskId: 'b1', title: 'npm test' });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByRole('heading', { name: 'npm test' })).toBeTruthy();
    expect(screen.getByText(/building…/)).toBeTruthy();
    expect(screen.getByText('/tmp/claude-1000/p/s/tasks/b1.output')).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(screen.getByText(/PASS/)).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(backgroundTaskOutput).toHaveBeenCalledTimes(2);
    unmount();

    answers.set('output:b2', ['html']);
    renderDrawer({ kind: 'output', taskId: 'b2', fallbackOutput: 'Command running in background with ID: b2.' });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByText(/This node needs an update/)).toBeTruthy();
    expect(screen.getByText('Command running in background with ID: b2.')).toBeTruthy();
  });
});

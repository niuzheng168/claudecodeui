import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { readCopilotHistory } from '@/modules/providers/list/copilot/copilot-history.service.js';
import { CopilotSessionsProvider } from '@/modules/providers/list/copilot/copilot-sessions.provider.js';
import type { AnyRecord } from '@/shared/index.js';

import { copilotEvents, withCopilotHome } from './fixtures/fake-copilot-runtime.js';

const ID = '4cb762a5-a620-4934-84f8-09e4df2ea7f1';
const AGENT = '94afd564-cc6d-48a8-bcba-254278b23a5f';

const ok = (toolCallId: string, content: string, fields: AnyRecord = {}) => ({ toolCallId, success: true, result: { content }, ...fields });

/** A turn that left a command and an agent running and is itself waiting for a call. */
function unfinishedTurn(event = copilotEvents()) {
  return [
    event('session.start', { sessionId: ID }),
    event('user.message', { content: 'Start them', messageId: 'message-user', delivery: 'idle' }),
    event('tool.execution_start', { toolCallId: 'call_tick', toolName: 'bash', arguments: { command: 'tick', description: 'Tick', mode: 'async' } }),
    event('tool.execution_complete', ok('call_tick', '<command started in background with shellId: 1>')),
    event('tool.execution_start', { toolCallId: 'call_task', toolName: 'task', arguments: { description: 'Count files', prompt: 'Count', agent_type: 'explore', mode: 'background' } }),
    event('subagent.started', { toolCallId: 'call_task', agentName: 'explore', agentDisplayName: 'counter', model: 'gpt-6-luna', executionMode: 'background' }, { agentId: AGENT }),
    event('tool.execution_complete', ok('call_task', 'Agent started in background')),
    event('user.message', { content: 'Count', messageId: 'message-agent', source: `agent-${ID}` }, { agentId: AGENT }),
    event('tool.execution_start', { toolCallId: 'call_ls', toolName: 'bash', arguments: { command: 'ls' } }, { agentId: AGENT }),
    event('tool.execution_complete', ok('call_ls', 'a\nb\n<shellId: 2 completed with exit code 0>'), { agentId: AGENT }),
    event('assistant.message', { messageId: 'message-found', model: 'gpt-6-luna', content: 'Two so far.' }, { agentId: AGENT }),
    event('tool.execution_start', { toolCallId: 'call_wait', toolName: 'bash', arguments: { command: 'sleep 60' } }),
  ];
}

test('a transcript no process holds shows nothing as still running', async () => {
  await withCopilotHome(async ({ writeSession }) => {
    const history = await readCopilotHistory(await writeSession(ID, unfinishedTurn()), 'app-session');
    const wait = history.messages.find((row) => row.toolId === 'call_wait' && row.kind === 'tool_use');
    assert.equal(wait?.toolResult?.isError, true);
    assert.match(String(wait?.toolResult?.content), /^Interrupted/);
    assert.deepEqual(history.tasks.map((task) => task.status), ['stopped', 'stopped']);
    assert.equal(history.messages.find((row) => row.toolId === 'call_task')?.subagent?.status, 'stopped');
  });
});

test('while a process has the session open, what has not reported is still going', async () => {
  await withCopilotHome(async ({ writeSession, directory }) => {
    const transcript = await writeSession(ID, unfinishedTurn());
    await writeFile(path.join(directory(ID), `inuse.${process.pid}.lock`), String(process.pid));
    const history = await readCopilotHistory(transcript, 'app-session');
    assert.equal(history.messages.find((row) => row.toolId === 'call_wait')?.toolResult, undefined);
    assert.deepEqual(history.tasks.map((task) => task.status), ['running', 'running']);
  });
});

test('an agent\'s work is on the card that launched it and nowhere else', async () => {
  await withCopilotHome(async ({ writeSession }) => {
    const history = await readCopilotHistory(await writeSession(ID, unfinishedTurn()), 'app-session');
    assert.ok(!history.messages.some((row) => row.toolId === 'call_ls' || row.content === 'Two so far.' || row.content === 'Count'));
    const card = history.messages.find((row) => row.kind === 'tool_use' && row.toolId === 'call_task')!;
    assert.deepEqual([card.subagent?.id, card.subagent?.name, card.subagent?.type, card.subagent?.activityCount], [AGENT, 'counter', 'explore', 2]);
    assert.deepEqual((card.subagentTools as AnyRecord[]).map((entry) => [entry.kind, entry.toolName ?? entry.content, entry.toolResult?.content]), [
      ['tool', 'Bash', 'a\nb'], ['text', 'Two so far.', undefined],
    ]);
  });
});

test('the agent viewer opens to the whole conversation of one agent, and to nothing for an unknown one', async () => {
  await withCopilotHome(async ({ writeSession }) => {
    await writeSession(ID, unfinishedTurn());
    const provider = new CopilotSessionsProvider();
    const transcript = await provider.readSubagentTranscript(ID, AGENT, { limit: 10, offset: 0 });
    assert.equal(transcript?.prompt, 'Count');
    assert.equal(transcript?.name, 'counter');
    assert.equal(transcript?.model, 'gpt-6-luna');
    assert.equal(transcript?.status, 'stopped');
    assert.equal(await provider.readSubagentTranscript(ID, 'someone-else', { limit: 10, offset: 0 }), null);
  });
});

test('a finished command\'s output is read from its row, cut to the end that was asked for', async () => {
  await withCopilotHome(async ({ writeSession }) => {
    const event = copilotEvents();
    const transcript = await writeSession(ID, [
      ...unfinishedTurn(event),
      event('assistant.message', { messageId: 'handover', content: '', toolRequests: [{ toolCallId: 'read-1' }] }),
      event('tool.execution_start', { toolCallId: 'read-1', toolName: 'read_bash', arguments: { shellId: '1' } }),
      event('tool.execution_complete', ok('read-1', 'tick 1\ntick 2\n<shellId: 1 completed with exit code 0>')),
    ]);
    const { taskId } = (await readCopilotHistory(transcript, ID)).tasks.find((task) => task.kind === 'shell')!;
    const provider = new CopilotSessionsProvider();
    assert.deepEqual(await provider.readBackgroundTaskOutput(ID, taskId, { tailBytes: 1_000 }), {
      taskId, status: 'completed', outputFile: '', size: 13, truncated: false, content: 'tick 1\ntick 2',
    });
    const tail = await provider.readBackgroundTaskOutput(ID, taskId, { tailBytes: 6 });
    assert.deepEqual([tail?.truncated, tail?.content], [true, 'tick 2']);
    assert.equal(await provider.readBackgroundTaskOutput(ID, 'shell-9-unknown', { tailBytes: 6 }), null);
    assert.equal(await provider.readBackgroundTaskOutput(ID, AGENT, { tailBytes: 6 }), null, 'an agent has a transcript, not an output');
  });
});

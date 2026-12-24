import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import {
  COPILOT_COMMAND, COPILOT_COMMAND_OUTPUT, COPILOT_CUT_OFF_ANSWER, CopilotEventReader, parseCopilotEvent,
} from '@/modules/providers/list/copilot/copilot-events.service.js';
import type { CopilotEvent } from '@/modules/providers/list/copilot/copilot-events.service.js';
import { copilotSessionDirectory } from '@/modules/providers/list/copilot/copilot-settings.service.js';
import type { AnyRecord, NormalizedMessage } from '@/shared/index.js';

import { copilotEvents } from './fixtures/fake-copilot-runtime.js';

const ID = '26b6e499-f6e3-4fa4-abc7-fffd7074eb3c';
const AGENT = '94afd564-cc6d-48a8-bcba-254278b23a5f';
const INNER = '44b65228-1800-4883-a8c6-0d9639f4d540';

const reader = (live = false) => new CopilotEventReader({ sessionId: 'app-session', nativeId: ID, live });
const read = (target: CopilotEventReader, events: CopilotEvent[]): NormalizedMessage[] => events.flatMap((event) => target.read(event));
/** Only what a transcript keeps. */
const recorded = (events: CopilotEvent[]) => events.filter((event) => !event.ephemeral);
/** The fields a test names, so a row can be compared at a glance. */
const pick = (rows: NormalizedMessage[], ...fields: Array<keyof NormalizedMessage>) => rows.map((row) => fields.map((field) => row[field]));

const bash = (toolCallId: string, input: AnyRecord = { command: 'ls' }) => ({ toolCallId, toolName: 'bash', arguments: input });
const ok = (toolCallId: string, content: string, fields: AnyRecord = {}) => ({ toolCallId, success: true, result: { content }, ...fields });
const taskCall = (toolCallId: string, mode: string) => ({
  toolCallId, toolName: 'task', arguments: { description: 'Count files', prompt: 'Count them', agent_type: 'explore', name: 'counter', mode },
});
const agentStarted = (toolCallId: string, executionMode: string) => ({
  toolCallId, agentName: 'explore', agentDisplayName: 'counter', agentDescription: 'Count files', model: 'gpt-6-luna', executionMode,
});

test('a turn watched live and the same turn reloaded give the same rows', () => {
  const event = copilotEvents();
  const events = [
    event('user.message', { content: 'Look around', messageId: 'message-user', clientTurnId: 'client-1', delivery: 'idle' }),
    event('assistant.reasoning_delta', { reasoningId: 'r', deltaContent: 'I should ' }, { ephemeral: true }),
    event('assistant.reasoning_delta', { reasoningId: 'r', deltaContent: 'list' }, { ephemeral: true }),
    event('assistant.message_delta', { messageId: 'message-1', deltaContent: 'Let me ' }, { ephemeral: true }),
    event('assistant.message_delta', { messageId: 'message-1', deltaContent: 'look.' }, { ephemeral: true }),
    event('assistant.message', { messageId: 'message-1', model: 'gpt-6-luna', content: 'Let me look.', reasoningText: 'I should list the files.', toolRequests: [] }),
    event('tool.execution_start', { toolCallId: 'call_patch', toolName: 'apply_patch', arguments: '*** Begin Patch\n*** Add File: a.ts\n+a\n*** Add File: b.ts\n+b\n*** End Patch' }),
    event('tool.execution_complete', ok('call_patch', 'Added 2 file(s)')),
    event('assistant.message', { messageId: 'message-2', model: 'gpt-6-luna', content: '', reasoningText: 'Now the command.', toolRequests: [] }),
    event('tool.execution_start', bash('call_ls')),
    event('tool.execution_complete', ok('call_ls', 'a.ts\n<shellId: 0 completed with exit code 0>', { shellExecution: { exitCode: 0 } })),
    // A short answer arrives whole, without any delta.
    event('assistant.message', { messageId: 'message-3', model: 'gpt-6-luna', content: 'Two files.', reasoningText: '', toolRequests: [] }),
  ];
  const live = read(reader(true), events);
  const reloaded = read(reader(), recorded(events));
  const byId = (rows: NormalizedMessage[]) => new Map(rows.map((row) => [row.id, row]));
  const lasting = [...byId(live.filter((row) => row.kind !== 'stream_delta' && row.kind !== 'stream_end')).values()];
  assert.deepEqual(lasting, [...byId(reloaded.filter((row) => row.kind !== 'text' || row.role === 'user')).values()]);
  assert.equal(new Set(reloaded.map((row) => row.id)).size, reloaded.length, 'no two rows share an ID');

  // Each answer is streamed and closed once, and adds up to what the reload shows.
  assert.deepEqual(pick(live.filter((row) => row.kind.startsWith('stream_')), 'kind', 'content'), [
    ['stream_delta', 'Let me '], ['stream_delta', 'look.'], ['stream_end', undefined], ['stream_delta', 'Two files.'], ['stream_end', undefined],
  ]);
  assert.deepEqual(pick(reloaded.filter((row) => row.kind === 'text'), 'id', 'role', 'content'), [
    ['message-user', 'user', 'Look around'], ['message-1', 'assistant', 'Let me look.'], ['message-3', 'assistant', 'Two files.'],
  ]);
});

test('a thought is shown before the answer it led to, and its full text replaces what was streamed', () => {
  const event = copilotEvents();
  const live = read(reader(true), [
    event('assistant.reasoning_delta', { deltaContent: 'Hmm' }, { ephemeral: true }),
    event('assistant.message_delta', { messageId: 'message-1', deltaContent: 'Hi' }, { ephemeral: true }),
    event('assistant.message', { messageId: 'message-1', model: 'gpt-6-luna', content: 'Hi', reasoningText: 'Hmm, a greeting.' }),
  ]);
  assert.deepEqual(pick(live, 'kind', 'id', 'content').map(([kind, id, content]) => [kind, kind === 'thinking' ? id : null, content]), [
    ['thinking', 'message-1:thinking', 'Hmm'], ['stream_delta', null, 'Hi'], ['thinking', 'message-1:thinking', 'Hmm, a greeting.'], ['stream_end', null, undefined],
  ]);
});

test('a prompt can be edited and forked from, a message that joined a running turn only forked from', () => {
  const event = copilotEvents();
  const prompt = event('user.message', { content: 'Run it', messageId: 'message-1', clientTurnId: 'client-1', delivery: 'idle' });
  const steer = event('user.message', { content: 'Also say BANANA', messageId: 'message-2', clientTurnId: 'client-2', delivery: 'steering' });
  const [first, second] = read(reader(), [prompt, steer]);
  assert.equal(first.transcriptAnchorId, prompt.id);
  assert.equal(first.forkAnchorId, prompt.id);
  assert.equal(first.clientMessageId, 'client-1');
  assert.equal(second.content, 'Also say BANANA');
  assert.equal(second.transcriptAnchorId, undefined);
  assert.equal(second.forkAnchorId, steer.id);
});

test('only what a person or a schedule said is shown as a prompt', () => {
  const event = copilotEvents();
  const rows = read(reader(), [
    event('user.message', { content: 'Typed', messageId: 'a', delivery: 'idle' }),
    event('user.message', { content: 'Skill body', messageId: 'b', source: 'skill-probe' }),
    event('user.message', { content: 'Go on', messageId: 'c', isAutopilotContinuation: true }),
    event('user.message', { content: '[Scheduled prompt #1]\nsay TIMER', messageId: 'd', source: 'schedule-1' }),
    event('user.message', { content: '  ', messageId: 'e' }),
  ]);
  assert.deepEqual(rows.map((row) => row.id), ['a', 'd']);
});

test('uploads come back as images and files, also without a word beside them', () => {
  const event = copilotEvents();
  const [row] = read(reader(), [event('user.message', {
    content: '', messageId: 'a', attachments: [
      { type: 'file', path: '/assets/1-red.png', displayName: 'red.png', mimeType: 'image/png' },
      { type: 'file', path: '/assets/notes.txt' }, { type: 'selection', text: 'x' },
    ],
  })]);
  assert.deepEqual(row.images, [{ path: '/assets/1-red.png', name: 'red.png', mimeType: 'image/png' }]);
  assert.deepEqual(row.files, [{ path: '/assets/notes.txt', name: 'notes.txt' }]);
});

test('a checklist statement is drawn as the list it left, once it has run', () => {
  const event = copilotEvents();
  const sql = (toolCallId: string, query: string) => ({ toolCallId, toolName: 'sql', arguments: { description: 'Track', query } });
  const target = reader(true);
  assert.deepEqual(read(target, [event('tool.execution_start', sql('call_1', 'INSERT INTO todos (id, title) VALUES (\'a\', \'Write p.txt\')'))]), []);
  assert.deepEqual(pick(read(target, [event('tool.execution_complete', ok('call_1', '1 row(s) inserted.'))]), 'kind', 'toolName', 'toolInput'), [
    ['tool_use', 'TodoWrite', { todos: [{ content: 'Write p.txt', status: 'pending' }] }], ['tool_result', 'TodoWrite', undefined],
  ]);
  const [updated] = read(target, [
    event('tool.execution_start', sql('call_2', 'UPDATE todos SET status = \'done\' WHERE id = \'a\'')), event('tool.execution_complete', ok('call_2', '1 row(s) updated.')),
  ]);
  assert.deepEqual(updated.toolInput, { todos: [{ content: 'Write p.txt', status: 'completed' }] });
  // A query that only reads, or one that failed, is an ordinary call and changes no list.
  assert.equal(read(target, [event('tool.execution_start', sql('call_3', 'SELECT * FROM todos'))])[0].toolName, 'sql');
  const failed = read(target, [
    event('tool.execution_start', sql('call_4', 'DELETE FROM todos WHERE nope')),
    event('tool.execution_complete', { toolCallId: 'call_4', success: false, error: { message: 'no such column: nope' } }),
  ]);
  assert.deepEqual(pick(failed, 'kind', 'toolName', 'isError'), [['tool_use', 'sql', undefined], ['tool_result', 'sql', true]]);
  target.close();
});

test('the plan put up for approval is what was written to the plan file, not its summary', () => {
  const event = copilotEvents();
  const plan = path.join(copilotSessionDirectory(ID), 'plan.md');
  const exit = (toolCallId: string) => event('tool.execution_start', { toolCallId, toolName: 'exit_plan_mode', arguments: { summary: 'Create p.txt.' } });
  const target = reader();
  const [unwritten] = read(target, [exit('call_1')]);
  assert.deepEqual([unwritten.toolName, unwritten.toolInput], ['ExitPlanMode', { plan: 'Create p.txt.' }]);
  read(target, [event('tool.execution_start', { toolCallId: 'call_2', toolName: 'apply_patch', arguments: `*** Begin Patch\n*** Add File: ${plan}\n+# Plan\n+\n+Create p.txt.\n*** End Patch` })]);
  assert.deepEqual(read(target, [exit('call_3')])[0].toolInput, { plan: '# Plan\n\nCreate p.txt.' });
  read(target, [event('tool.execution_start', { toolCallId: 'call_4', toolName: 'edit', arguments: { path: plan, old_str: 'p.txt', new_str: '$& and q.txt' } })]);
  assert.deepEqual(read(target, [exit('call_5')])[0].toolInput, { plan: '# Plan\n\nCreate $& and q.txt.' }, 'the replacement is taken literally');
  // Another file of that name is not the plan.
  read(target, [event('tool.execution_start', { toolCallId: 'call_6', toolName: 'create', arguments: { path: '/ws/plan.md', file_text: 'Other' } })]);
  assert.deepEqual(read(target, [exit('call_7')])[0].toolInput, { plan: '# Plan\n\nCreate $& and q.txt.' });
});

test('an agent\'s rows carry the call that launched it, at any depth', () => {
  const event = copilotEvents();
  const rows = read(reader(), [
    event('tool.execution_start', taskCall('call_outer', 'sync')),
    event('subagent.started', agentStarted('call_outer', 'sync'), { agentId: AGENT }),
    event('user.message', { content: 'Count them', messageId: 'a', source: `agent-${ID}` }, { agentId: AGENT }),
    event('assistant.message', { messageId: 'b', model: 'gpt-6-luna', content: 'Asking another', reasoningText: 'Delegate' }, { agentId: AGENT }),
    event('tool.execution_start', taskCall('call_inner', 'sync'), { agentId: AGENT }),
    event('subagent.started', agentStarted('call_inner', 'sync'), { agentId: INNER }),
    event('tool.execution_start', bash('call_ls'), { agentId: INNER }),
    event('tool.execution_complete', ok('call_ls', 'a\n<shellId: 2 completed with exit code 0>'), { agentId: INNER }),
    event('tool.execution_complete', ok('call_inner', 'One.'), { agentId: AGENT }),
    event('tool.execution_complete', ok('call_outer', 'One file.')),
  ]);
  assert.deepEqual(pick(rows, 'kind', 'parentToolUseId', 'content'), [
    ['tool_use', undefined, undefined],
    ['text', 'call_outer', 'Count them'], ['thinking', 'call_outer', 'Delegate'], ['text', 'call_outer', 'Asking another'], ['tool_use', 'call_outer', undefined],
    ['tool_use', 'call_inner', undefined], ['tool_result', 'call_inner', 'a'],
    ['tool_result', 'call_outer', 'One.'], ['tool_result', undefined, 'One file.'],
  ]);
  const prompt = rows.find((row) => row.content === 'Count them')!;
  assert.equal(prompt.transcriptAnchorId ?? prompt.forkAnchorId, undefined, 'what an agent was told is no place to edit or fork from');
});

/** An agent sent off to work, and Copilot's report of it: a notice, then a call it makes itself to hand over the answer. */
function backgroundAgent() {
  const event = copilotEvents();
  return {
    event,
    launch: [
      event('tool.execution_start', taskCall('call_task', 'background')),
      event('subagent.started', agentStarted('call_task', 'background'), { agentId: AGENT }),
      event('tool.execution_complete', ok('call_task', `Agent started in background with agent_id: ${AGENT}. You'll be notified when it completes.`)),
    ],
    report: [
      event('subagent.completed', { toolCallId: 'call_task', model: 'gpt-6-luna' }, { agentId: AGENT }),
      event('system.notification', {
        content: '<system_notification>\nAgent "counter" (explore) has finished processing and is now idle.\n</system_notification>', kind: { type: 'agent_idle', agentId: AGENT },
      }),
      event('assistant.message', { messageId: 'handover', content: '', toolRequests: [{ toolCallId: 'read-1', name: 'read_agent', arguments: { agent_id: AGENT } }] }),
      event('tool.execution_start', { toolCallId: 'read-1', toolName: 'read_agent', arguments: { agent_id: AGENT, since_turn: 0 } }),
      event('tool.execution_complete', ok('read-1', `Agent is idle (waiting for messages). agent_id: ${AGENT}, status: idle, total_turns: 2\n\n[Turn 0]\nTwo files.\n\n[Turn 1]\nThree files.`)),
    ],
  };
}

test('a background agent\'s answer replaces the empty result its launch left', () => {
  const { launch, report } = backgroundAgent();
  const target = reader();
  const launched = read(target, launch);
  assert.deepEqual(pick(launched, 'kind', 'id', 'content'), [['tool_use', 'call_task:call', undefined], ['tool_result', 'call_task:result', '']]);
  assert.equal(target.tasks.get(AGENT)?.status, 'running');
  const reported = read(target, report);
  // Copilot's own call to read the answer is not shown, and the last turn is the answer.
  assert.deepEqual(pick(reported, 'kind', 'id', 'toolName', 'content', 'isError'), [['tool_result', 'call_task:result', 'Task', 'Three files.', false]]);
  assert.deepEqual(reported[0].toolUseResult, { agentId: AGENT });
  assert.equal(target.tasks.get(AGENT)?.status, 'completed');
});

test('a background agent is announced once when it starts and once when it ends', () => {
  const { launch, report } = backgroundAgent();
  const statuses = read(reader(true), [...launch, ...report]).filter((row) => row.kind === 'task_status');
  assert.deepEqual(pick(statuses, 'event', 'status', 'taskId', 'toolUseId', 'taskType'), [
    ['started', 'running', AGENT, 'call_task', 'local_agent'], ['notification', 'completed', AGENT, 'call_task', 'local_agent'],
  ]);
  assert.equal(statuses[1].summary, 'Agent "counter" (explore) has finished processing and is now idle.');
});

const shellNotice = (exitCode: number) => ({
  content: `<system_notification>\nShell command "Tick" (shellId: 1) has ${exitCode ? `failed with exit code ${exitCode}` : 'completed successfully'}.\n</system_notification>`,
  kind: { type: 'shell_completed', shellId: '1', exitCode },
});

for (const [exitCode, status] of [[0, 'completed'], [2, 'failed']] as const) {
  test(`a background command that exits with ${exitCode} puts its output on its own card as ${status}`, () => {
    const event = copilotEvents();
    const target = reader(true);
    const rows = read(target, [
      event('tool.execution_start', bash('call_tick', { command: 'tick', description: 'Tick', mode: 'async' })),
      event('tool.execution_complete', ok('call_tick', '<command started in background with shellId: 1>')),
      event('system.notification', shellNotice(exitCode)),
      event('assistant.message', { messageId: 'handover', content: '', toolRequests: [{ toolCallId: 'read-1', name: 'read_bash', arguments: { shellId: '1', delay: 0 } }] }),
      event('tool.execution_start', { toolCallId: 'read-1', toolName: 'read_bash', arguments: { shellId: '1', delay: 0 } }),
      event('tool.execution_complete', ok('read-1', `tick 1\ntick 2\n<shellId: 1 completed with exit code ${exitCode}>`)),
    ]);
    const [task] = [...target.tasks.values()];
    assert.equal(task.status, status);
    assert.deepEqual(pick(rows, 'kind', 'event', 'status'), [
      ['tool_use', undefined, undefined], ['task_status', 'started', 'running'], ['tool_result', undefined, undefined], ['task_status', 'notification', status], ['tool_result', undefined, undefined],
    ]);
    const [launched, ended] = rows.filter((row) => row.kind === 'tool_result');
    assert.deepEqual(launched.toolUseResult, { backgroundTaskId: task.taskId });
    assert.deepEqual([ended.id, ended.toolName, ended.content, ended.isError], ['call_tick:result', 'Bash', 'tick 1\ntick 2', exitCode !== 0]);
  });
}

test('a command the model reads to its end or stops itself is over from then on', () => {
  const event = copilotEvents();
  const start = (toolCallId: string, shellId: string) => [
    event('tool.execution_start', bash(toolCallId, { command: 'sleep 8; echo one' })),
    event('tool.execution_complete', ok(toolCallId, `<command with shellId: ${shellId} moved to background for a new user message. It is still running.>`)),
  ];
  const target = reader(true);
  read(target, [...start('call_a', '3'), ...start('call_b', '4')]);
  const readOut = read(target, [
    event('tool.execution_start', { toolCallId: 'call_read', toolName: 'read_bash', arguments: { shellId: '3', delay: 10 } }),
    event('tool.execution_complete', ok('call_read', 'one\n<shellId: 3 completed with exit code 0>')),
  ]);
  assert.deepEqual(pick(readOut, 'kind', 'toolId', 'toolName', 'content'), [
    ['tool_use', 'call_read', 'BashOutput', undefined], ['task_status', undefined, undefined, undefined], ['tool_result', 'call_a', 'Bash', 'one'], ['tool_result', 'call_read', 'BashOutput', 'one'],
  ]);
  const stopped = read(target, [
    event('tool.execution_start', { toolCallId: 'call_stop', toolName: 'stop_bash', arguments: { shellId: '4' } }), event('tool.execution_complete', ok('call_stop', '<command with id: 4 stopped>')),
  ]);
  assert.deepEqual(pick(stopped.filter((row) => row.kind === 'task_status'), 'toolUseId', 'status'), [['call_b', 'stopped']]);
  assert.deepEqual([...target.tasks.values()].map((task) => task.status), ['completed', 'stopped']);
  // A partial read of a running command settles nothing.
  read(target, start('call_c', '5'));
  read(target, [event('tool.execution_start', { toolCallId: 'call_peek', toolName: 'read_bash', arguments: { shellId: '5' } }), event('tool.execution_complete', ok('call_peek', 'so far\n<shellId: 5 is still running>'))]);
  assert.equal([...target.tasks.values()][2].status, 'running');
});

test('a shell number used again after a restart belongs to the new command', () => {
  const event = copilotEvents();
  const start = (toolCallId: string) => [event('tool.execution_start', bash(toolCallId)), event('tool.execution_complete', ok(toolCallId, '<command started in background with shellId: 0>'))];
  const target = reader();
  read(target, [...start('call_old'), event('session.shutdown', {}), event('session.resume', {}), ...start('call_new')]);
  const tasks = [...target.tasks.values()];
  assert.deepEqual(tasks.map((task) => [task.toolCallId, task.status]), [['call_old', 'stopped'], ['call_new', 'running']]);
  assert.notEqual(tasks[0].taskId, tasks[1].taskId);
  read(target, [event('system.notification', { content: 'done', kind: { type: 'shell_completed', shellId: '0', exitCode: 0 } })]);
  assert.deepEqual(tasks.map((task) => task.status), ['stopped', 'completed']);
});

test('stopping a turn ends its unanswered calls as interrupted and leaves background work running', () => {
  const event = copilotEvents();
  const target = reader(true);
  read(target, [
    event('tool.execution_start', bash('call_bg', { command: 'serve', mode: 'async' })), event('tool.execution_complete', ok('call_bg', '<command started in background with shellId: 1>')),
    event('tool.execution_start', taskCall('call_task', 'background')), event('subagent.started', agentStarted('call_task', 'background'), { agentId: AGENT }),
    event('tool.execution_complete', ok('call_task', 'Agent started in background')), event('tool.execution_start', bash('call_agent_ls'), { agentId: AGENT }),
    event('tool.execution_start', bash('call_wait', { command: 'sleep 60' })),
    event('tool.execution_start', taskCall('call_sync', 'sync')), event('subagent.started', agentStarted('call_sync', 'sync'), { agentId: INNER }),
    event('tool.execution_start', bash('call_inner_ls'), { agentId: INNER }),
  ]);
  const rows = read(target, [event('abort', { reason: 'user_initiated' })]);
  assert.deepEqual(pick(rows, 'kind', 'id', 'isError', 'parentToolUseId'), [
    ['tool_result', 'call_wait:result', true, undefined], ['tool_result', 'call_sync:result', true, undefined], ['tool_result', 'call_inner_ls:result', true, 'call_sync'],
  ]);
  assert.match(rows[0].content!, /^Interrupted/);
  assert.deepEqual([...target.tasks.values()].map((task) => [task.toolCallId, task.status]), [['call_bg', 'running'], ['call_task', 'running'], ['call_sync', 'stopped']]);
  // The background agent's call still gets its result.
  assert.deepEqual(pick(read(target, [event('tool.execution_complete', ok('call_agent_ls', 'a'), { agentId: AGENT })]), 'id', 'isError'), [['call_agent_ls:result', false]]);
  assert.deepEqual(read(target, [event('abort', { reason: 'user_initiated' })]), [], 'an interrupted call is not interrupted twice');
});

test('an agent stopped with its turn stays stopped when Copilot reports it torn down', () => {
  const event = copilotEvents();
  const target = reader();
  read(target, [
    event('tool.execution_start', taskCall('call_sync', 'sync')), event('subagent.started', agentStarted('call_sync', 'sync'), { agentId: AGENT }),
    event('abort', { reason: 'user_initiated' }), event('subagent.completed', { toolCallId: 'call_sync', cancelled: true }, { agentId: AGENT }),
  ]);
  assert.equal(target.tasks.get(AGENT)?.status, 'stopped');
});

test('a background agent somebody stopped is stopped, not completed', () => {
  const { launch, event } = backgroundAgent();
  const target = reader();
  read(target, [...launch, event('subagent.completed', { toolCallId: 'call_task', cancelled: true }, { agentId: AGENT })]);
  assert.equal(target.tasks.get(AGENT)?.status, 'stopped');
});

test('an agent that finished before its process went away stays completed', () => {
  const { launch, report, event } = backgroundAgent();
  const target = reader();
  // Copilot tears every idle agent down as it exits, and says so with the same event.
  read(target, [...launch, ...report, event('subagent.completed', { toolCallId: 'call_task', cancelled: true }, { agentId: AGENT }), event('session.shutdown', {})]);
  assert.equal(target.tasks.get(AGENT)?.status, 'completed');
});

test('after an answer stopped half way, the next command\'s reply is still streamed', () => {
  const event = copilotEvents();
  const target = reader(true);
  // Copilot writes no `assistant.message` for an answer that was cut off.
  read(target, [event('assistant.message_delta', { messageId: 'message-1', deltaContent: 'Once upon' }, { ephemeral: true }), event('abort', { reason: 'user_initiated' })]);
  const rows = read(target, [event('session.info', { infoType: COPILOT_COMMAND_OUTPUT, message: 'Context Usage: 2%' })]);
  assert.deepEqual(pick(rows, 'kind', 'content'), [['stream_delta', 'Context Usage: 2%'], ['stream_end', undefined]]);
});

test('a thought that was cut off is not shown as part of the next one', () => {
  const event = copilotEvents();
  const target = reader(true);
  read(target, [event('assistant.reasoning_delta', { deltaContent: 'About foxes' }, { ephemeral: true }), event('abort', { reason: 'user_initiated' })]);
  const rows = read(target, [event('assistant.message_delta', { messageId: 'message-2', deltaContent: 'Hi' }, { ephemeral: true })]);
  assert.deepEqual(pick(rows, 'kind', 'content'), [['stream_delta', 'Hi']]);
});

test('what was answered before a stop is kept for the reload and not shown a second time live', () => {
  const event = copilotEvents();
  const target = reader(true);
  const [delta, abort] = [event('assistant.message_delta', { messageId: 'message-1', deltaContent: 'Once upon' }, { ephemeral: true }), event('abort', { reason: 'user_initiated' })];
  read(target, [delta, abort]);
  assert.equal(target.cutOff, 'Once upon');
  const kept = event('session.info', { infoType: COPILOT_CUT_OFF_ANSWER, message: target.cutOff });
  assert.deepEqual(read(target, [kept]), []);
  assert.deepEqual(pick(read(reader(), [abort, kept]), 'kind', 'id', 'role', 'content'), [['text', kept.id, 'assistant', 'Once upon']]);
});

test('a compaction is a card with its summary and sizes, or the reason it failed', () => {
  const event = copilotEvents();
  const [done, failed] = read(reader(), [
    event('session.compaction_complete', { success: true, trigger: 'manual', preCompactionTokens: 15_594, postCompactionTokens: 5_793, summaryContent: '<overview>\nTwo requests.\n</overview>' }),
    event('session.compaction_complete', { success: false, trigger: 'threshold', error: 'The model refused.' }),
  ]);
  assert.equal(done.isCompactSummary, true);
  assert.equal(done.content, '<overview>\nTwo requests.\n</overview>');
  assert.deepEqual(done.compact, { phase: 'done', trigger: 'manual', preTokens: 15_594, postTokens: 5_793 });
  assert.equal(failed.content, '');
  assert.deepEqual(failed.compact, { phase: 'failed', trigger: 'auto', error: 'The model refused.' });
});

test('a slash command and what it answered are both there after a reload', () => {
  const event = copilotEvents();
  const events = [
    event('session.info', { infoType: COPILOT_COMMAND, message: '/usage' }), event('session.info', { infoType: COPILOT_COMMAND_OUTPUT, message: 'Tokens: input 14.9k' }),
    event('session.info', { infoType: 'cancellation', message: 'Operation cancelled by user' }),
  ];
  assert.deepEqual(pick(read(reader(), events), 'id', 'role', 'content'), [[events[0].id, 'user', '/usage'], [events[1].id, 'assistant', 'Tokens: input 14.9k']]);
  assert.deepEqual(pick(read(reader(true), events), 'kind', 'content'), [['text', '/usage'], ['stream_delta', 'Tokens: input 14.9k'], ['stream_end', undefined]]);
});

test('an autopilot summary is the last word of its task, and a failure is an error row', () => {
  const event = copilotEvents();
  assert.deepEqual(pick(read(reader(), [
    event('session.task_complete', { summary: 'Created z.txt.', success: true }), event('session.task_complete', { summary: 'Gave up.', success: false }),
    event('session.error', { errorType: 'query', message: 'Execution failed: Model "x" is not available.' }),
  ]), 'kind', 'content'), [['text', 'Created z.txt.'], ['error', 'Execution failed: Model "x" is not available.']]);
});

test('a half-written or foreign line is no event', () => {
  const event = copilotEvents()('user.message', { content: 'hi' });
  assert.deepEqual(parseCopilotEvent(JSON.stringify(event)), event);
  for (const line of ['', JSON.stringify(event).slice(0, -5), '[]', 'null', '{"type":"user.message"}', '{"id":1,"type":"user.message","data":{}}']) {
    assert.equal(parseCopilotEvent(line), null, line);
  }
});

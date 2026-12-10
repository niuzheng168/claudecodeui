import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { codexAgentToolId, projectCodexDaemonItem } from '@/modules/providers/list/codex/codex-daemon-items.js';
import { CodexSessionsProvider } from '@/modules/providers/list/codex/codex-sessions.provider.js';
import type { AnyRecord } from '@/shared/index.js';

/**
 * Points every Codex reader at a scratch CODEX_HOME and Codey database. The
 * native reader is the fake `app-server` script below, run by Node as the
 * configured Codex executable — never a real Codex or its daemon socket.
 */
async function withCodexHome(run: (home: string) => Promise<void>, fakeServer?: string): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'codex-viewer-'));
  const home = path.join(root, 'home');
  const values: Record<string, string> = {
    CODEX_HOME: home,
    CODEY_CODEX_DAEMON_SOCKET: '',
    CODEY_CODEX_RUNTIME_TRANSPORT: '',
    CODEY_CODEX_EXECUTABLE: process.execPath,
    DATABASE_PATH: path.join(root, 'auth.db'),
  };
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  try {
    await mkdir(home, { recursive: true });
    if (fakeServer) {
      await writeFile(path.join(home, 'package.json'), '{"type":"commonjs"}');
      await writeFile(path.join(home, 'app-server'), fakeServer);
    }
    await writeFile(values.DATABASE_PATH, '');
    Object.assign(process.env, values);
    closeConnection();
    await initializeDatabase();
    await run(home);
  } finally {
    closeConnection();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
}

/** Codex's thread state, with the columns the subagent readers consult. */
function writeThreadState(home: string, threads: Array<Record<string, string | null>>): void {
  const state = new Database(path.join(home, 'state_5.sqlite'));
  state.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, history_mode TEXT, agent_nickname TEXT, agent_role TEXT, model TEXT, rollout_path TEXT, source TEXT);');
  const insert = state.prepare('INSERT INTO threads VALUES (@id, @history_mode, @agent_nickname, @agent_role, @model, @rollout_path, @source)');
  for (const thread of threads) {
    insert.run({ history_mode: null, agent_nickname: null, agent_role: null, model: null, rollout_path: null, source: null, ...thread });
  }
  state.close();
}

const spawnedBy = (parent: string) => JSON.stringify({ subagent: { thread_spawn: { parent_thread_id: parent, depth: 1 } } });

const PARENT = 'codex-viewer-parent';
const CHILD = 'codex-viewer-child';
const GRANDCHILD = 'codex-viewer-grandchild';
const STRANGER = 'codex-viewer-stranger';
const UNWAITED = 'codex-viewer-unwaited';

test('a legacy Codex agent\'s rollout is read whole, with its follow-ups, its own agent and its last turn', { concurrency: false }, async () => {
  await withCodexHome(async (home) => {
    const dayDir = path.join(home, 'sessions', '2026', '12', '10');
    await mkdir(dayDir, { recursive: true });
    const parentPath = path.join(dayDir, `rollout-2026-12-10T00-00-00-${PARENT}.jsonl`);
    await writeFile(parentPath, `${[
      { type: 'session_meta', payload: { id: PARENT, cwd: home } },
      { type: 'response_item', timestamp: '2026-12-10T00:00:01Z', payload: { type: 'function_call', name: 'spawn_agent', call_id: 'spawn-1', arguments: JSON.stringify({ task_name: 'survey', message: 'Survey the repo' }) } },
      { type: 'response_item', timestamp: '2026-12-10T00:00:02Z', payload: { type: 'function_call_output', call_id: 'spawn-1', output: JSON.stringify({ agent_id: CHILD, nickname: 'Hegel' }) } },
      { type: 'response_item', timestamp: '2026-12-10T00:00:09Z', payload: { type: 'function_call', name: 'wait_agent', call_id: 'wait-1', arguments: '{}' } },
      { type: 'response_item', timestamp: '2026-12-10T00:00:10Z', payload: { type: 'function_call_output', call_id: 'wait-1', output: JSON.stringify({ status: { [CHILD]: { completed: 'Survey done.' } }, timed_out: false }) } },
      { type: 'response_item', timestamp: '2026-12-10T00:00:11Z', payload: { type: 'function_call', name: 'spawn_agent', call_id: 'spawn-2', arguments: JSON.stringify({ task_name: 'lint', message: 'Lint it' }) } },
      { type: 'response_item', timestamp: '2026-12-10T00:00:12Z', payload: { type: 'function_call_output', call_id: 'spawn-2', output: JSON.stringify({ agent_id: UNWAITED, nickname: 'Hume' }) } },
    ].map((entry) => JSON.stringify(entry)).join('\n')}\n`);
    // Never waited on: only its own rollout says it finished.
    await writeFile(path.join(dayDir, `rollout-2026-12-10T00-00-12-${UNWAITED}.jsonl`), `${[
      { type: 'session_meta', payload: { id: UNWAITED, session_id: PARENT, parent_thread_id: PARENT, agent_nickname: 'Hume' } },
      { type: 'event_msg', payload: { type: 'task_started', turn_id: 'u1' } },
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Clean.' }] } },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'u1' } },
    ].map((entry) => JSON.stringify(entry)).join('\n')}\n`);
    const userItem = (text: string) => ({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', id: text, content: [{ type: 'text', text }] } } });
    await writeFile(path.join(dayDir, `rollout-2026-12-10T00-00-01-${CHILD}.jsonl`), `${[
      { type: 'session_meta', payload: { id: CHILD, session_id: PARENT, parent_thread_id: PARENT, agent_nickname: 'Hegel' } },
      { type: 'turn_context', payload: { model: 'gpt-test' } },
      { type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } },
      userItem('Survey the repo'),
      { type: 'response_item', payload: { type: 'function_call', name: 'shell_command', call_id: 'c-1', arguments: JSON.stringify({ command: 'ls' }) } },
      { type: 'response_item', payload: { type: 'function_call_output', call_id: 'c-1', output: 'Exit code: 0\nOutput:\nREADME.md\n' } },
      { type: 'response_item', payload: { type: 'function_call', name: 'spawn_agent', call_id: 'c-spawn', arguments: JSON.stringify({ task_name: 'deeper' }) } },
      { type: 'response_item', payload: { type: 'function_call_output', call_id: 'c-spawn', output: JSON.stringify({ agent_id: GRANDCHILD, nickname: 'Kant' }) } },
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'First pass done.' }] } },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1' } },
      { type: 'event_msg', payload: { type: 'task_started', turn_id: 't2' } },
      userItem('Now check the tests too.'),
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Survey done.' }] } },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 't2' } },
    ].map((entry) => JSON.stringify(entry)).join('\n')}\n`);
    await writeFile(path.join(dayDir, `rollout-2026-12-10T00-00-02-${STRANGER}.jsonl`), `${[
      { type: 'session_meta', payload: { id: STRANGER, session_id: 'someone-else' } },
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Not yours.' }] } },
    ].map((entry) => JSON.stringify(entry)).join('\n')}\n`);

    sessionsDb.createSession(PARENT, 'codex', home, 'Legacy parent', undefined, undefined, parentPath);
    const provider = new CodexSessionsProvider();

    const transcript = await provider.readSubagentTranscript(CHILD, CHILD, { offset: 0, limit: 500 }).catch(() => null);
    assert.equal(transcript, null, 'the root thread is not one of its own agents');

    const child = await provider.readSubagentTranscript(PARENT, CHILD, { offset: 0, limit: 500 });
    assert.ok(child);
    assert.equal(child.status, 'completed');
    assert.equal(child.name, 'Hegel');
    assert.equal(child.model, 'gpt-test');
    assert.equal(child.prompt, 'Survey the repo');
    assert.deepEqual(child.activity.map((entry) => `${entry.kind}:${entry.toolName ?? entry.content}`), [
      'user:Survey the repo', 'tool:Bash', 'tool:Task', 'text:First pass done.', 'user:Now check the tests too.', 'text:Survey done.',
    ]);
    assert.equal(child.activity[1].toolResult?.content, 'README.md\n');
    assert.equal(child.activity[2].agentId, GRANDCHILD);

    assert.equal(await provider.readSubagentTranscript(PARENT, STRANGER, { offset: 0, limit: 500 }), null);

    // The parent's history reads the answer off the `wait_agent` that collected it.
    const history = await provider.fetchHistory(PARENT);
    const card = history.messages.find((message) => message.kind === 'tool_use' && message.toolName === 'Task');
    assert.equal(card?.subagent?.id, CHILD);
    assert.equal(card?.subagent?.status, 'completed');
    assert.equal(card?.toolResult?.content, 'Survey done.');
    // The preview is the agent's own work: no sent turns.
    assert.ok(card?.subagentTools?.every((entry) => entry.kind !== 'user'));
    const unwaited = history.messages.find((message) => message.kind === 'tool_use' && message.subagent?.id === UNWAITED);
    assert.equal(unwaited?.subagent?.status, 'completed');
  });
});

test('a native collab spawn becomes the agent\'s card, and later agent states settle it', () => {
  const [spawn, spawnState] = projectCodexDaemonItem({
    type: 'collabAgentToolCall', id: 'call-spawn', tool: 'spawnAgent', status: 'completed',
    senderThreadId: PARENT, receiverThreadIds: [CHILD], prompt: 'Survey the repo\nin detail', model: 'gpt-test',
    agentsStates: { [CHILD]: { status: 'pendingInit', message: null } },
  }, '', '2026-12-10T00:00:00.000Z');
  assert.equal(spawn.type, 'tool_use');
  assert.equal(spawn.toolName, 'Task');
  assert.equal(spawn.toolCallId, codexAgentToolId(CHILD));
  assert.deepEqual(spawn.toolInput, { description: 'Survey the repo', prompt: 'Survey the repo\nin detail' });
  assert.deepEqual(spawn.subagent, { id: CHILD, status: 'running', model: 'gpt-test' });
  assert.equal(spawnState.type, 'codex_agent_state');

  const waited = projectCodexDaemonItem({
    type: 'collabAgentToolCall', id: 'call-wait', tool: 'wait', status: 'completed',
    senderThreadId: PARENT, receiverThreadIds: [CHILD], prompt: null, model: null,
    agentsStates: { [CHILD]: { status: 'completed', message: 'Survey done.' } },
  }, '', '2026-12-10T00:01:00.000Z');
  assert.deepEqual(waited.map((record) => [record.type, record.status, record.message]), [['codex_agent_state', 'completed', 'Survey done.']]);

  // Live, the state reaches the card as a task event and, once answered, its result.
  const live = new CodexSessionsProvider().normalizeMessage(waited[0], 'app-session');
  assert.deepEqual(live.map((message) => message.kind), ['task_status', 'tool_result']);
  assert.equal(live[0].toolUseId, codexAgentToolId(CHILD));
  assert.equal(live[0].status, 'completed');
  assert.equal(live[0].taskId, undefined, 'nothing can stop a Codex agent by id');
  assert.equal(live[1].toolId, codexAgentToolId(CHILD));
  assert.equal(live[1].content, 'Survey done.');

  // A runtime that has lost the agent says nothing about how it ended.
  const lost = projectCodexDaemonItem({
    type: 'collabAgentToolCall', id: 'call-wait-again', tool: 'wait', status: 'completed',
    senderThreadId: PARENT, receiverThreadIds: [CHILD], prompt: null, model: null,
    agentsStates: { [CHILD]: { status: 'notFound', message: null } },
  }, '', '2026-12-10T00:02:00.000Z');
  assert.deepEqual(lost, []);
});

/** A read-only app-server serving three native threads: the parent, its agent, and an unrelated thread. */
const nativeServer = `
const readline = require('node:readline');
const reply = (id, result) => console.log(JSON.stringify({ id, result }));
const turn = (id, status, items) => ({ id, startedAt: 1765324800, status, items });
const threads = {
  '${PARENT}': { sessionId: '${PARENT}', parentThreadId: null, turns: [turn('p-1', 'completed', [
    { id: 'p-user', type: 'userMessage', content: [{ type: 'text', text: 'Investigate with an agent' }] },
    { id: 'call-spawn', type: 'collabAgentToolCall', tool: 'spawnAgent', status: 'completed', senderThreadId: '${PARENT}', receiverThreadIds: ['${CHILD}'], prompt: 'Survey the repo', model: 'gpt-test', reasoningEffort: null, agentsStates: { '${CHILD}': { status: 'pendingInit', message: null } } },
    { id: 'call-wait', type: 'collabAgentToolCall', tool: 'wait', status: 'completed', senderThreadId: '${PARENT}', receiverThreadIds: ['${CHILD}'], prompt: null, model: null, reasoningEffort: null, agentsStates: { '${CHILD}': { status: 'completed', message: 'Survey done.' } } },
    { id: 'p-reply', type: 'agentMessage', text: 'The agent finished.' },
  ])] },
  '${CHILD}': { sessionId: '${PARENT}', parentThreadId: '${PARENT}', turns: [
    turn('c-1', 'completed', [
      { id: 'c-user', type: 'userMessage', content: [{ type: 'text', text: 'Survey the repo' }] },
      { id: 'c-cmd', type: 'commandExecution', status: 'completed', command: 'ls', aggregatedOutput: 'README.md\\n', exitCode: 0 },
      { id: 'c-msg', type: 'agentMessage', text: 'First pass done.' },
    ]),
    turn('c-2', 'completed', [
      { id: 'c-user-2', type: 'userMessage', content: [{ type: 'text', text: 'Now check the tests too.' }] },
      { id: 'c-msg-2', type: 'agentMessage', text: 'Survey done.' },
    ]),
  ] },
  '${STRANGER}': { sessionId: 'someone-else', parentThreadId: null, turns: [turn('s-1', 'completed', [{ id: 's-msg', type: 'agentMessage', text: 'Not yours.' }])] },
};
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const request = JSON.parse(line);
  if (!request.id) return;
  if (request.method === 'initialize') return reply(request.id, {});
  if (request.method === 'thread/loaded/list') return reply(request.id, { data: [] });
  const thread = threads[request.params.threadId];
  if (!thread) return console.log(JSON.stringify({ id: request.id, error: { code: -32000, message: 'no such thread' } }));
  if (request.method === 'thread/read') {
    return reply(request.id, { thread: { id: request.params.threadId, sessionId: thread.sessionId, parentThreadId: thread.parentThreadId, status: { type: 'notLoaded' }, createdAt: 1765324800, model: 'gpt-test' } });
  }
  if (request.method === 'thread/turns/list') {
    const turns = request.params.sortDirection === 'desc' ? [...thread.turns].reverse() : thread.turns;
    return reply(request.id, { data: turns.slice(0, request.params.limit), nextCursor: null });
  }
  throw new Error('Unexpected method ' + request.method);
});
`;

test('a native Codex agent is a card in its parent\'s history and its own thread is read whole', { concurrency: false }, async () => {
  await withCodexHome(async (home) => {
    writeThreadState(home, [
      { id: PARENT, history_mode: 'paginated' },
      { id: CHILD, history_mode: 'paginated', agent_nickname: 'Hegel', source: spawnedBy(PARENT) },
      { id: STRANGER, history_mode: 'paginated' },
    ]);
    sessionsDb.createSession(PARENT, 'codex', home, 'Native parent');
    const provider = new CodexSessionsProvider();

    const history = await provider.fetchHistory(PARENT);
    const card = history.messages.find((message) => message.kind === 'tool_use' && message.toolName === 'Task');
    assert.ok(card, 'a native spawn must produce a Task card');
    assert.equal(card.toolId, codexAgentToolId(CHILD));
    assert.equal(card.subagent?.id, CHILD);
    assert.equal(card.subagent?.status, 'completed');
    assert.equal(card.subagent?.name, 'Hegel');
    assert.equal(card.toolResult?.content, 'Survey done.');
    // The collab bookkeeping draws nothing of its own.
    assert.ok(!history.messages.some((message) => message.kind === 'task_status' || message.kind === 'tool_result'));
    assert.deepEqual(history.messages.map((message) => message.kind), ['text', 'tool_use', 'text']);

    const child = await provider.readSubagentTranscript(PARENT, CHILD, { offset: 0, limit: 500 });
    assert.ok(child);
    assert.equal(child.status, 'completed');
    assert.equal(child.name, 'Hegel');
    assert.equal(child.prompt, 'Survey the repo');
    assert.deepEqual(child.activity.map((entry: AnyRecord) => `${entry.kind}:${entry.toolName ?? entry.content}`), [
      'user:Survey the repo', 'tool:Bash', 'text:First pass done.', 'user:Now check the tests too.', 'text:Survey done.',
    ]);
    assert.equal(child.activity[1].toolResult?.content, 'README.md\n');

    // A thread outside this session's tree is not one of its agents.
    assert.equal(await provider.readSubagentTranscript(PARENT, STRANGER, { offset: 0, limit: 500 }), null);
  }, nativeServer);
});

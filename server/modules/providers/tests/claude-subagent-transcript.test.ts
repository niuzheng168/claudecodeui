import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';

const SESSION_ID = 'claude-viewer-session';
const AGENT_ID = 'a0123456789abcdef';
const NESTED_AGENT_ID = 'afedcba9876543210';
const AGENT_TOOL_USE_ID = 'toolu_viewer_agent';
const BASH_TASK_ID = 'bviewer01';

async function withIsolatedDatabase(runTest: () => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'claude-viewer-db-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();
  try {
    await runTest();
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabasePath;
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

const row = (fields: Record<string, unknown>) => JSON.stringify({ sessionId: SESSION_ID, cwd: '/workspace/demo', ...fields });

/** The parent transcript: a prompt, then one background agent launch (and, optionally, its notification). */
function parentRows({ notified = false, bashOutputPath }: { notified?: boolean; bashOutputPath?: string } = {}): string[] {
  const rows = [
    row({ type: 'user', uuid: 'p-1', parentUuid: null, timestamp: '2026-12-10T10:00:00.000Z', message: { role: 'user', content: 'Investigate the viewer' } }),
    row({
      type: 'assistant', uuid: 'p-2', parentUuid: 'p-1', timestamp: '2026-12-10T10:00:01.000Z',
      message: { role: 'assistant', model: 'claude-test', content: [{ type: 'tool_use', id: AGENT_TOOL_USE_ID, name: 'Agent', input: { description: 'Survey the viewer', prompt: 'Find every viewer', run_in_background: true } }] },
    }),
    row({
      type: 'user', uuid: 'p-3', parentUuid: 'p-2', timestamp: '2026-12-10T10:00:02.000Z',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: AGENT_TOOL_USE_ID, content: 'Async agent launched successfully.' }] },
      toolUseResult: { agentId: AGENT_ID, isAsync: true, status: 'async_launched' },
    }),
  ];
  if (bashOutputPath) {
    rows.push(
      row({
        type: 'assistant', uuid: 'p-4', parentUuid: 'p-3', timestamp: '2026-12-10T10:00:03.000Z',
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_bash', name: 'Bash', input: { command: 'npm test', run_in_background: true } }] },
      }),
      row({
        type: 'user', uuid: 'p-5', parentUuid: 'p-4', timestamp: '2026-12-10T10:00:04.000Z',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_bash', content: `Command running in background with ID: ${BASH_TASK_ID}. Output is being written to: ${bashOutputPath}. You will be notified when it completes.` }] },
        toolUseResult: { stdout: '', stderr: '', backgroundTaskId: BASH_TASK_ID },
      }),
    );
  }
  if (notified) {
    rows.push(row({
      type: 'user', uuid: 'p-9', parentUuid: 'p-3', timestamp: '2026-12-10T10:05:00.000Z',
      message: { role: 'user', content: `<task-notification>\n<task-id>${AGENT_ID}</task-id>\n<tool-use-id>${AGENT_TOOL_USE_ID}</tool-use-id>\n<status>completed</status>\n<summary>Agent finished</summary>\n<result>All viewers found.</result>\n</task-notification>` },
    }));
  }
  return rows;
}

/** The agent's own transcript: its task, a tool call with its result, a nested agent, a follow-up and its answer. */
function agentRows(): string[] {
  const agentRow = (fields: Record<string, unknown>) => row({ isSidechain: true, agentId: AGENT_ID, ...fields });
  return [
    agentRow({ type: 'user', uuid: 'a-1', timestamp: '2026-12-10T10:00:02.500Z', message: { role: 'user', content: 'Find every viewer' } }),
    agentRow({ type: 'user', uuid: 'a-1b', timestamp: '2026-12-10T10:00:02.600Z', message: { role: 'user', content: [{ type: 'text', text: '<system-reminder>internal</system-reminder>' }] } }),
    agentRow({
      type: 'assistant', uuid: 'a-2', timestamp: '2026-12-10T10:00:03.000Z',
      message: { role: 'assistant', model: 'claude-agent-model', content: [{ type: 'thinking', thinking: 'Plan the search' }, { type: 'tool_use', id: 'toolu_grep', name: 'Grep', input: { pattern: 'Viewer' } }] },
    }),
    agentRow({
      type: 'user', uuid: 'a-3', timestamp: '2026-12-10T10:00:04.000Z',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_grep', content: `src/Viewer.tsx\n${'x'.repeat(30_000)}` }] },
    }),
    agentRow({
      type: 'assistant', uuid: 'a-4', timestamp: '2026-12-10T10:00:05.000Z',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_nested', name: 'Agent', input: { description: 'Nested check', prompt: 'Check deeper' } }] },
    }),
    agentRow({
      type: 'user', uuid: 'a-5', timestamp: '2026-12-10T10:00:06.000Z',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_nested', content: 'Deeper is fine.' }] },
      toolUseResult: { agentId: NESTED_AGENT_ID, status: 'completed' },
    }),
    agentRow({ type: 'user', uuid: 'a-6', timestamp: '2026-12-10T10:00:07.000Z', message: { role: 'user', content: 'Also check the drawer, please.' } }),
    agentRow({
      type: 'assistant', uuid: 'a-7', timestamp: '2026-12-10T10:00:08.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Viewers found: two.' }] },
    }),
  ];
}

async function writeFixture(root: string, options: { notified?: boolean; finished?: boolean; bashOutputPath?: string } = {}): Promise<string> {
  const projectDir = path.join(root, 'projects', '-workspace-demo');
  const subagentsDir = path.join(projectDir, SESSION_ID, 'subagents');
  await mkdir(subagentsDir, { recursive: true });
  const parentPath = path.join(projectDir, `${SESSION_ID}.jsonl`);
  await writeFile(parentPath, `${parentRows(options).join('\n')}\n`);
  await writeFile(path.join(subagentsDir, `agent-${AGENT_ID}.jsonl`), `${agentRows().join('\n')}\n`);
  await writeFile(path.join(subagentsDir, `agent-${AGENT_ID}.meta.json`), JSON.stringify({
    agentType: 'Explore', description: 'Survey the viewer', ...(options.finished ? { finished: true } : {}),
  }));
  return parentPath;
}

async function withFixture(
  options: { notified?: boolean; finished?: boolean; bashOutputPath?: string },
  run: (root: string) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'claude-viewer-fixture-'));
  try {
    const parentPath = await writeFixture(root, options);
    await withIsolatedDatabase(async () => {
      const now = new Date().toISOString();
      sessionsDb.createSession(SESSION_ID, 'claude', '/workspace/demo', 'Viewer session', now, now, parentPath);
      await run(root);
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('a Claude subagent transcript is read whole: task, follow-ups, steps and the nested agent to open', { concurrency: false }, async () => {
  await withFixture({ notified: true }, async () => {
    const provider = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
    const transcript = await provider.readSubagentTranscript(SESSION_ID, AGENT_ID, { offset: 0, limit: 500 });
    assert.ok(transcript);
    assert.equal(transcript.status, 'completed');
    assert.equal(transcript.prompt, 'Find every viewer');
    assert.equal(transcript.name, 'Explore');
    assert.equal(transcript.description, 'Survey the viewer');
    assert.equal(transcript.model, 'claude-agent-model');
    assert.deepEqual(transcript.activity.map((entry) => entry.kind), ['user', 'thinking', 'tool', 'tool', 'user', 'text']);
    // Injected reminders are bookkeeping, never a turn the agent was sent.
    assert.ok(!transcript.activity.some((entry) => entry.content?.includes('system-reminder')));
    assert.equal(transcript.activity[4].content, 'Also check the drawer, please.');
    assert.equal(transcript.activity[3].agentId, NESTED_AGENT_ID);
    // Far above the preview's 4000 characters, but still capped.
    const grep = transcript.activity[2].toolResult?.content ?? '';
    assert.ok(grep.length > 4000 && grep.length < 21_000);
    assert.match(grep, /more characters$/);
    assert.equal(transcript.total, 6);
    assert.equal(transcript.nextOffset, null);
  });
});

test('a Claude subagent transcript pages from an offset or reads its newest entries', { concurrency: false }, async () => {
  await withFixture({ notified: true }, async () => {
    const provider = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
    const first = await provider.readSubagentTranscript(SESSION_ID, AGENT_ID, { offset: 0, limit: 4 });
    assert.equal(first?.activity.length, 4);
    assert.equal(first?.offset, 0);
    assert.equal(first?.nextOffset, 4);
    const second = await provider.readSubagentTranscript(SESSION_ID, AGENT_ID, { offset: 4, limit: 4 });
    assert.deepEqual(second?.activity.map((entry) => entry.kind), ['user', 'text']);
    assert.equal(second?.nextOffset, null);
    const tail = await provider.readSubagentTranscript(SESSION_ID, AGENT_ID, { offset: 0, limit: 500, tail: 2 });
    assert.equal(tail?.offset, 4);
    assert.deepEqual(tail?.activity.map((entry) => entry.content), ['Also check the drawer, please.', 'Viewers found: two.']);
  });
});

test('a Claude subagent is running while the run that launched it is, and settled by its notification or finished mark', { concurrency: false }, async () => {
  const liveRunStartedAt = Date.parse('2026-12-10T09:59:00.000Z');
  await withFixture({}, async () => {
    const live = new ClaudeSessionsProvider({ getLiveRunStartTime: () => liveRunStartedAt });
    assert.equal((await live.readSubagentTranscript(SESSION_ID, AGENT_ID, { offset: 0, limit: 10 }))?.status, 'running');
    const gone = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
    assert.equal((await gone.readSubagentTranscript(SESSION_ID, AGENT_ID, { offset: 0, limit: 10 }))?.status, 'stopped');
  });
  await withFixture({ finished: true }, async () => {
    const live = new ClaudeSessionsProvider({ getLiveRunStartTime: () => liveRunStartedAt });
    assert.equal((await live.readSubagentTranscript(SESSION_ID, AGENT_ID, { offset: 0, limit: 10 }))?.status, 'completed');
  });
});

test('a Claude subagent transcript is not found for another session, an unknown agent, or a path-shaped id', { concurrency: false }, async () => {
  await withFixture({ notified: true }, async () => {
    const provider = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
    assert.equal(await provider.readSubagentTranscript('no-such-session', AGENT_ID, { offset: 0, limit: 10 }), null);
    assert.equal(await provider.readSubagentTranscript(SESSION_ID, 'a1111111111111111', { offset: 0, limit: 10 }), null);
    assert.equal(await provider.readSubagentTranscript(SESSION_ID, '../../etc', { offset: 0, limit: 10 }), null);
  });
});

test('a backgrounded command\'s output is the tail of the file its acknowledgement names', { concurrency: false }, async () => {
  const tasksDir = await mkdtemp(path.join(os.tmpdir(), 'claude-viewer-tasks-'));
  const outputPath = path.join(tasksDir, 'project', SESSION_ID, 'tasks', `${BASH_TASK_ID}.output`);
  try {
    await mkdir(path.dirname(outputPath), { recursive: true });
    await writeFile(outputPath, `${Array.from({ length: 200 }, (_, index) => `line ${index}`).join('\n')}\n\u001b[32mPASS\u001b[0m\n`);
    await withFixture({ bashOutputPath: outputPath }, async () => {
      const provider = new ClaudeSessionsProvider({ getLiveRunStartTime: () => Date.parse('2026-12-10T09:59:00.000Z') });
      const whole = await provider.readBackgroundTaskOutput(SESSION_ID, BASH_TASK_ID, { tailBytes: 256 * 1024 });
      assert.ok(whole);
      assert.equal(whole.status, 'running');
      assert.equal(whole.outputFile, outputPath);
      assert.equal(whole.truncated, false);
      assert.match(whole.content, /^line 0\n/);
      // Colour codes are stripped for the viewer.
      assert.match(whole.content, /\nPASS\n$/);

      const tail = await provider.readBackgroundTaskOutput(SESSION_ID, BASH_TASK_ID, { tailBytes: 64 });
      assert.equal(tail?.truncated, true);
      assert.ok(tail && tail.size > 64);
      assert.ok(!tail?.content.startsWith('line 0'));
      assert.match(tail?.content ?? '', /PASS\n$/);

      // A task the session never launched has no output to show.
      assert.equal(await provider.readBackgroundTaskOutput(SESSION_ID, 'bnotours1', { tailBytes: 1024 }), null);
      // An agent's id is not a command.
      assert.equal(await provider.readBackgroundTaskOutput(SESSION_ID, AGENT_ID, { tailBytes: 1024 }), null);
    });
  } finally {
    await rm(tasksDir, { recursive: true, force: true });
  }
});

test('a backgrounded command\'s output is read only from its own file under a Claude task directory', { concurrency: false }, async () => {
  const tasksDir = await mkdtemp(path.join(os.tmpdir(), 'claude-viewer-guard-'));
  try {
    // Named in the transcript, but outside any temp task directory.
    await withFixture({ bashOutputPath: `/etc/${BASH_TASK_ID}.output` }, async () => {
      const provider = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
      assert.equal(await provider.readBackgroundTaskOutput(SESSION_ID, BASH_TASK_ID, { tailBytes: 1024 }), null);
    });
    // The right shape, but a link out of the task directory.
    const linkPath = path.join(tasksDir, 'project', SESSION_ID, 'tasks', `${BASH_TASK_ID}.output`);
    await mkdir(path.dirname(linkPath), { recursive: true });
    await symlink('/etc/hosts', linkPath);
    await withFixture({ bashOutputPath: linkPath }, async () => {
      const provider = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
      assert.equal(await provider.readBackgroundTaskOutput(SESSION_ID, BASH_TASK_ID, { tailBytes: 1024 }), null);
    });
    // Not the task's own file name.
    await withFixture({ bashOutputPath: path.join(tasksDir, 'project', SESSION_ID, 'tasks', 'other.output') }, async () => {
      const provider = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
      assert.equal(await provider.readBackgroundTaskOutput(SESSION_ID, BASH_TASK_ID, { tailBytes: 1024 }), null);
    });
    // Its own file, not written yet: empty, and stopped once the run is gone.
    const pendingPath = path.join(tasksDir, 'pending', SESSION_ID, 'tasks', `${BASH_TASK_ID}.output`);
    await withFixture({ bashOutputPath: pendingPath }, async () => {
      const provider = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
      const output = await provider.readBackgroundTaskOutput(SESSION_ID, BASH_TASK_ID, { tailBytes: 1024 });
      assert.deepEqual(output, { taskId: BASH_TASK_ID, status: 'stopped', outputFile: pendingPath, content: '', truncated: false, size: 0 });
    });
  } finally {
    await rm(tasksDir, { recursive: true, force: true });
  }
});

test('Claude history marks a nested agent on its parent agent\'s timeline but keeps sent turns out of the preview', { concurrency: false }, async () => {
  await withFixture({ notified: true }, async () => {
    const provider = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
    const history = await provider.fetchHistory(SESSION_ID, { providerSessionId: SESSION_ID });
    const card = history.messages.find((message) => message.kind === 'tool_use' && message.toolName === 'Agent');
    assert.ok(card?.subagentTools);
    assert.ok(!card.subagentTools.some((entry) => entry.kind === 'user'));
    assert.equal(card.subagentTools.find((entry) => entry.toolName === 'Agent')?.agentId, NESTED_AGENT_ID);
  });
});

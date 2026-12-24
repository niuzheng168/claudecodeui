import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

import { sessionsDb } from '@/modules/database/index.js';
import { COPILOT_COMMAND, COPILOT_COMMAND_OUTPUT } from '@/modules/providers/list/copilot/copilot-events.service.js';
import { readCopilotHistory } from '@/modules/providers/list/copilot/copilot-history.service.js';
import { CopilotProviderModels } from '@/modules/providers/list/copilot/copilot-models.provider.js';
import { listCopilotProcesses } from '@/modules/providers/list/copilot/copilot-process.service.js';
import { createCopilotRuntime } from '@/modules/providers/list/copilot/copilot-runtime.provider.js';
import { copilotTranscriptPath } from '@/modules/providers/list/copilot/copilot-settings.service.js';
import type { AnyRecord, IProviderRuntime, NormalizedMessage } from '@/shared/index.js';
import type { ProviderRuntimeContext, ProviderRuntimeWriter } from '@/shared/types.js';

import { copilotEvents, copilotLines, until, withFakeCopilot } from './fixtures/fake-copilot-runtime.js';
import type { CopilotHomeFixture, FakeCopilot } from './fixtures/fake-copilot-runtime.js';

const APP = 'app-session';
const NATIVE = '7efca5ad-1cd0-4d52-89b6-00a15aedae2c';

type Fixture = CopilotHomeFixture & {
  copilot: FakeCopilot;
  runtime: IProviderRuntime;
  /** The rows of the runs Codey opened for turns nobody sent. */
  followUps: NormalizedMessage[][];
  /** Starts a turn; its rows fill in while it runs. */
  start(prompt: string, options?: AnyRecord): { rows: NormalizedMessage[]; done: Promise<unknown> };
  /** Runs a turn to its end. */
  turn(prompt: string, options?: AnyRecord): Promise<NormalizedMessage[]>;
  /** Ties the session to a conversation that is on disk already. */
  adopt(nativeId: string): void;
  ask(question: string, signal?: AbortSignal): Promise<{ outcome: AnyRecord; deltas: string[] }>;
};

/** Drives the real runtime and session process over a scripted Copilot. */
async function withRuntime(run: (fixture: Fixture) => Promise<void>): Promise<void> {
  await withFakeCopilot(async (home) => {
    sessionsDb.createAppSession(APP, 'copilot', home.workspace, 'Test');
    const runtime = createCopilotRuntime();
    const followUps: NormalizedMessage[][] = [];
    let nativeId: string | null = null;
    const writerInto = (rows: NormalizedMessage[]): ProviderRuntimeWriter => (
      { userId: null, send: (row) => { rows.push(row as NormalizedMessage); }, setSessionId: (id) => { nativeId = id; } }
    );
    const context: ProviderRuntimeContext = {
      resolveProviderSessionId: () => nativeId,
      resolveResumeModel: async (_id, requested) => requested ?? undefined,
      getProviderModels: () => new CopilotProviderModels().getSupportedModels(),
      normalizeMessage: () => [],
      isProviderInstalled: async () => true,
      startFollowUpRun: () => { const rows: NormalizedMessage[] = []; followUps.push(rows); return writerInto(rows); },
    };
    const start: Fixture['start'] = (prompt, options = {}) => {
      const rows: NormalizedMessage[] = [];
      return { rows, done: Promise.resolve(runtime.run(prompt, { sessionId: APP, cwd: home.workspace, ...options }, writerInto(rows), context)) };
    };
    await run({
      ...home, runtime, followUps, start,
      async turn(prompt, options) { const { rows, done } = start(prompt, options); await done; return rows; },
      adopt: (id) => { nativeId = id; },
      async ask(question, signal = new AbortController().signal) {
        const deltas: string[] = [];
        const outcome = await runtime.askSideQuestion!(
          { appSessionId: APP, providerSessionId: nativeId, projectPath: home.workspace, question, model: null, signal }, { delta: (chunk) => { deltas.push(chunk); } }, context,
        );
        return { outcome: outcome as AnyRecord, deltas };
      },
    });
  });
}

const kinds = (rows: NormalizedMessage[]) => rows.filter((row) => row.kind !== 'status').map((row) => row.kind);
const text = (rows: NormalizedMessage[]) => rows.filter((row) => row.kind === 'stream_delta').map((row) => row.content).join('');
/** How a turn ended. There is exactly one of these, and it is the last row. */
const ending = (rows: NormalizedMessage[]) => {
  assert.equal(rows.filter((row) => row.kind === 'complete').length, 1);
  const last = rows[rows.length - 1];
  assert.equal(last.kind, 'complete');
  return { exitCode: last.exitCode, aborted: last.aborted };
};
const FINE = { exitCode: 0, aborted: false };

test('a first message opens a conversation and streams its answer', async () => {
  await withRuntime(async ({ turn, copilot, workspace }) => {
    const rows = await turn('Hello', { model: 'gpt-6-luna', effort: 'high', clientMessageId: 'client-1' });
    assert.deepEqual(kinds(rows), ['session_created', 'stream_delta', 'stream_end', 'complete']);
    assert.equal(rows.find((row) => row.kind === 'session_created')?.newSessionId, copilot.session.sessionId);
    assert.equal(text(rows), 'Done.');
    assert.deepEqual(ending(rows), FINE);
    assert.deepEqual(copilot.session.sent, [{ prompt: 'Hello', clientTurnId: 'client-1' }]);
    const { config, client } = copilot.session;
    assert.deepEqual([config.model, config.workingDirectory, config.inference.reasoningEffort, config.permissions.mode], ['gpt-6-luna', workspace, 'high', 'manual']);
    assert.equal(client.resolvedEnv.CODEY_SESSION_ID, APP, 'what the session starts can tell which session it is');
    const budget = rows.find((row) => row.text === 'token_budget')?.tokenBudget as AnyRecord;
    assert.deepEqual([budget.used, budget.total], [110, 1_000]);
  });
});

test('the next message goes to the same process, with the settings it was sent with', async () => {
  await withRuntime(async ({ turn, copilot }) => {
    await turn('One', { effort: 'low' });
    await turn('Two', { effort: 'low' });
    assert.deepEqual(copilot.session.calls, [], 'nothing changed, so nothing is set');
    await turn('Three', { effort: 'high', permissionMode: 'bypassPermissions' });
    await turn('Four', { effort: 'high', permissionMode: 'plan' });
    assert.equal(copilot.sessions.length, 1);
    assert.deepEqual(copilot.session.calls, [
      ['setModel', { model: 'gpt-6-luna', contextTier: 'default', reasoningEffort: 'high' }], ['permissions.setMode', 'allow-all'], ['permissions.setMode', 'manual'], ['mode.set', 'plan'],
    ]);
    assert.deepEqual(copilot.session.sent.map((sent) => sent.prompt), ['One', 'Two', 'Three', 'Four']);
  });
});

test('a turn is over when the session itself is idle, not when one of its agents is', async () => {
  await withRuntime(async ({ start, copilot, runtime }) => {
    copilot.onSend = (session, input) => { session.begin(input); };
    const { rows, done } = start('Work');
    await until(() => copilot.sessions[0]?.sent.length && rows.some((row) => row.kind === 'status'), 'the turn to start');
    await delay(5);
    copilot.session.emit('assistant.idle', {}, { agentId: 'agent-1', ephemeral: true });
    copilot.session.emit('assistant.turn_end', { turnId: '0' });
    copilot.session.emit('session.idle', {}, { ephemeral: true });
    await delay(10);
    assert.ok(!rows.some((row) => row.kind === 'complete'));
    assert.equal(runtime.canInterrupt!(APP), true);
    copilot.session.say('Finished.');
    copilot.session.idle();
    await done;
    assert.equal(text(rows), 'Finished.');
    assert.deepEqual(ending(rows), FINE);
    assert.equal(runtime.canInterrupt!(APP), false);
  });
});

test('a page that reloads as the turn ends finds the whole answer in the transcript', async () => {
  await withRuntime(async ({ start, copilot }) => {
    // Copilot writes a moment behind what it announces.
    copilot.onSend = (session, input) => { session.held = []; session.begin(input); session.say('The end.'); session.idle(); };
    const { rows, done } = start('Write');
    await until(() => text(rows) === 'The end.', 'the answer');
    await delay(60);
    assert.ok(!rows.some((row) => row.kind === 'complete'), 'not over before it is written');
    copilot.session.flush();
    await done;
    assert.deepEqual(ending(rows), FINE);
  });
});

test('a transcript that never catches up does not hold the turn for good', async () => {
  await withRuntime(async ({ turn, copilot }) => {
    copilot.onSend = (session, input) => { session.held = []; session.begin(input); session.say('The end.'); session.idle(); };
    assert.deepEqual(ending(await turn('Write')), FINE);
  });
});

test('stopping a turn ends it as aborted, denies what it was asking and keeps the process', async () => {
  await withRuntime(async ({ start, turn, copilot, runtime }) => {
    let decision: unknown;
    copilot.onSend = async (session, input) => {
      session.begin(input);
      session.call('call_rm', 'bash', { command: 'rm a' });
      decision = await session.config.permissions.onRequest({
        kind: 'shell', toolCallId: 'call_rm', fullCommandText: 'rm a', commands: [{ identifier: 'rm', readOnly: false }], possiblePaths: [], possibleUrls: [], canOfferSessionApproval: true,
      });
    };
    const { rows, done } = start('Delete a');
    await until(() => runtime.permissions!.listPending(APP).length, 'the approval');
    assert.equal(await runtime.abort(APP), true);
    await done;
    assert.deepEqual(ending(rows), { exitCode: 0, aborted: true });
    assert.deepEqual(decision, { kind: 'user-not-available' });
    assert.equal(rows.find((row) => row.kind === 'permission_cancelled')?.reason, 'aborted');
    assert.deepEqual(runtime.permissions!.listPending(APP), []);
    assert.deepEqual(rows.filter((row) => row.kind === 'tool_result').map((row) => [row.toolId, row.isError]), [['call_rm', true]]);
    // A message still queued in Copilot would start a turn of its own right after.
    assert.deepEqual(copilot.session.calls.map(([name]) => name), ['queue.clear', 'abort']);

    copilot.onSend = (session, input) => { session.begin(input); session.say('Again.'); session.idle(); };
    const next = await turn('Go on');
    assert.deepEqual([text(next), ending(next), copilot.sessions.length], ['Again.', FINE, 1]);
  });
});

test('what was answered before a stop is still there after a reload', async () => {
  await withRuntime(async ({ start, turn, copilot, runtime }) => {
    copilot.onSend = (session, input) => { session.begin(input); session.emit('assistant.message_delta', { messageId: 'message-1', deltaContent: 'Once upon a time' }, { ephemeral: true }); };
    const { rows, done } = start('Tell me a story');
    await until(() => text(rows), 'the answer to start');
    await runtime.abort(APP);
    await done;
    assert.deepEqual([text(rows), ending(rows)], ['Once upon a time', { exitCode: 0, aborted: true }], 'shown once');
    const history = await readCopilotHistory(copilotTranscriptPath(copilot.session.sessionId), APP);
    assert.deepEqual(history.messages.map((row) => row.content), ['Tell me a story', 'Once upon a time']);
    // A command's reply comes without deltas, and must not be taken for the rest of that answer.
    copilot.commands = { usage: { kind: 'text', text: 'Tokens: 14.9k' } };
    assert.equal(text(await turn('/usage')), 'Tokens: 14.9k');
  });
});

test('stopping before the process is up still stops the turn', async () => {
  await withRuntime(async ({ start, copilot, runtime }) => {
    const { rows, done } = start('Hello');
    assert.equal(runtime.canInterrupt!(APP), true);
    assert.equal(await runtime.abort(APP), true);
    await done;
    assert.deepEqual(ending(rows), { exitCode: 0, aborted: true });
    assert.deepEqual(copilot.session.sent, []);
  });
});

test('a runtime that dies ends its turn with an error, and the next message continues in a new one', async () => {
  await withRuntime(async ({ start, turn, copilot }) => {
    copilot.onSend = (session, input) => { session.begin(input); setImmediate(() => copilot.crash(session)); };
    const { rows, done } = start('Work');
    await done;
    assert.deepEqual(ending(rows), { exitCode: 1, aborted: false });
    assert.match(rows.find((row) => row.kind === 'error')!.content!, /stopped unexpectedly/);
    assert.deepEqual(listCopilotProcesses(), []);

    copilot.onSend = (session, input) => { session.begin(input); session.say('Back.'); session.idle(); };
    const next = await turn('Continue');
    assert.deepEqual([text(next), ending(next)], ['Back.', FINE]);
    assert.equal(copilot.sessions.length, 2);
    assert.equal(copilot.sessions[1].sessionId, copilot.sessions[0].sessionId);
    assert.ok(!next.some((row) => row.kind === 'session_created'));
  });
});

test('an error Copilot reports is shown once and fails the turn, unless it goes on after all', async () => {
  await withRuntime(async ({ turn, copilot }) => {
    const failure = { errorType: 'query', message: 'Execution failed: Model "x" is not available.' };
    copilot.onSend = (session, input) => { session.begin(input); session.emit('session.error', failure); session.idle(); };
    const failed = await turn('Hello');
    assert.deepEqual(failed.filter((row) => row.kind === 'error').map((row) => row.content), [failure.message]);
    assert.deepEqual(ending(failed), { exitCode: 1, aborted: false });
    copilot.onSend = (session, input) => { session.begin(input); session.emit('session.error', failure); session.say('On another model.'); session.idle(); };
    assert.deepEqual(ending(await turn('Hello again')), FINE);
  });
});

test('without a GitHub account the turn fails with what to do, and works once there is one', async () => {
  await withRuntime(async ({ turn, copilot }) => {
    const signedIn = copilot.auth;
    copilot.auth = { isAuthenticated: false };
    const failed = await turn('Hello');
    assert.deepEqual(ending(failed), { exitCode: 1, aborted: false });
    const error = failed.find((row) => row.kind === 'error');
    assert.equal(error?.code, 'COPILOT_NOT_SIGNED_IN');
    assert.match(error!.content!, /Sign in to GitHub/);
    copilot.auth = signedIn;
    assert.deepEqual(ending(await turn('Hello')), FINE);
  });
});

test('what background work reports after the turn gets a run of its own', async () => {
  await withRuntime(async ({ turn, copilot, runtime, followUps }) => {
    copilot.onSend = (session, input) => { session.begin(input); session.startShell('call_tick', '1'); session.say('Started.'); session.idle(); };
    assert.deepEqual(ending(await turn('Tick')), FINE);
    const work = () => runtime.listBackgroundWork!() as AnyRecord[];
    assert.deepEqual(work().map((entry) => [entry.sessionId, entry.tasks[0].toolUseId, entry.tasks[0].taskType, entry.tasks[0].description]), [[APP, 'call_tick', 'local_bash', 'Sleep']]);
    assert.equal(runtime.canInterrupt!(APP), false, 'the session can take a message meanwhile');
    assert.equal(followUps.length, 0);

    const { session } = copilot;
    session.emit('system.notification', { content: 'done', kind: { type: 'shell_completed', shellId: '1', exitCode: 0 } });
    session.emit('assistant.message', { messageId: 'handover', content: '', toolRequests: [{ toolCallId: 'read-1' }] });
    session.call('read-1', 'read_bash', { shellId: '1', delay: 0 });
    session.finish('read-1', 'tick\n<shellId: 1 completed with exit code 0>');
    assert.equal(runtime.canInterrupt!(APP), true);
    session.emit('assistant.turn_start', { turnId: '0' });
    session.say('It ticked.');
    session.idle();
    await until(() => followUps[0]?.some((row) => row.kind === 'complete'), 'the follow-up run to end');
    assert.equal(followUps.length, 1);
    assert.deepEqual(ending(followUps[0]), FINE);
    assert.deepEqual(kinds(followUps[0]), ['task_status', 'tool_result', 'stream_delta', 'stream_end', 'complete']);
    assert.deepEqual(followUps[0].filter((row) => row.kind === 'tool_result').map((row) => [row.toolId, row.content]), [['call_tick', 'tick']]);
    assert.deepEqual(work(), []);
  });
});

test('a message sent while Copilot relays background work is answered by its own turn', async () => {
  await withRuntime(async ({ turn, start, copilot, followUps }) => {
    copilot.onSend = (session, input) => { session.begin(input); session.startShell('call_tick', '1'); session.say('Started.'); session.idle(); };
    await turn('Tick');
    const { session } = copilot;
    copilot.onSend = () => {};
    session.emit('system.notification', { content: 'done', kind: { type: 'shell_completed', shellId: '1', exitCode: 0 } });
    session.emit('assistant.turn_start', { turnId: '0' });
    const { rows, done } = start('And now?', { clientMessageId: 'client-2' });
    await until(() => session.sent.length === 2, 'the message to be sent');
    session.say('It ticked.');
    session.idle(); // That was the relay, not this turn.
    await delay(10);
    assert.ok(!rows.some((row) => row.kind === 'complete'));
    session.begin({ prompt: 'And now?', clientTurnId: 'client-2' });
    session.say('Nothing left.');
    session.idle();
    await done;
    assert.deepEqual(ending(rows), FINE);
    assert.ok(text(rows).endsWith('Nothing left.'));
    assert.deepEqual(ending(followUps[0]), FINE);
  });
});

test('background work can be stopped by itself', async () => {
  await withRuntime(async ({ turn, copilot, runtime }) => {
    copilot.onSend = (session, input) => { session.begin(input); session.startShell('call_tick', '1'); session.say('Started.'); session.idle(); };
    const rows = await turn('Tick');
    const [{ tasks: [task] }] = runtime.listBackgroundWork!() as AnyRecord[];
    assert.equal(await runtime.stopBackgroundTask!(APP, 'shell-9-unknown'), false);
    assert.equal(await runtime.stopBackgroundTask!(APP, task.taskId), true);
    assert.deepEqual(copilot.session.calls, [['tasks.cancel', '1']], 'by Copilot\'s own number');
    assert.deepEqual(rows.filter((row) => row.kind === 'task_status').map((row) => row.status), ['running', 'stopped']);
    assert.deepEqual(runtime.listBackgroundWork!(), []);
  });
});

test('work Copilot dropped without a word is not listed as running any more', async () => {
  await withRuntime(async ({ turn, copilot, runtime }) => {
    copilot.onSend = (session, input) => { session.begin(input); session.startShell('call_tick', '1'); session.say('Started.'); session.idle(); };
    const rows = await turn('Tick');
    copilot.session.emit('session.background_tasks_changed', {}, { ephemeral: true });
    await delay(5);
    assert.equal((runtime.listBackgroundWork!() as unknown[]).length, 1);
    copilot.tasks.clear();
    copilot.session.emit('session.background_tasks_changed', {}, { ephemeral: true });
    await until(() => !(runtime.listBackgroundWork!() as unknown[]).length, 'the task to go');
    assert.deepEqual(rows.filter((row) => row.kind === 'task_status').map((row) => row.status), ['running', 'stopped']);
  });
});

test('Stop between turns ends the background work with its process', async () => {
  await withRuntime(async ({ turn, copilot, runtime }) => {
    copilot.onSend = (session, input) => { session.begin(input); session.startShell('call_tick', '1'); session.say('Started.'); session.idle(); };
    await turn('Tick');
    assert.equal(await runtime.abort(APP), false, 'there is no turn to report as aborted');
    assert.deepEqual([listCopilotProcesses(), runtime.listBackgroundWork!()], [[], []]);
    assert.equal(await runtime.abort(APP), false);
  });
});

test('scheduled prompts keep the process and are listed with when they run', async () => {
  await withRuntime(async ({ turn, copilot, runtime }) => {
    copilot.schedules = [
      { id: 1, intervalMs: 3_600_000, recurring: true, prompt: 'say hi', nextRunAt: '2026-12-24T11:00:00.000Z' },
      { id: 2, at: Date.UTC(2026, 11, 24, 12), recurring: false, prompt: 'x'.repeat(500), displayPrompt: 'later', nextRunAt: '2026-12-24T12:00:00.000Z' },
    ];
    await turn('Hello');
    const [{ scheduled }] = runtime.listBackgroundWork!() as AnyRecord[];
    assert.deepEqual(scheduled.map((entry: AnyRecord) => [entry.id, entry.schedule, entry.recurring, entry.prompt]), [['1', 'every 1h', true, 'say hi'], ['2', '2026-12-24T12:00:00.000Z', false, 'later']]);
  });
});

test('text that only looks like a command is sent as it is', async () => {
  await withRuntime(async ({ turn, copilot }) => {
    copilot.commands = { usage: { kind: 'text', text: 'Tokens: 14.9k' } };
    for (const prompt of ['/bogus is a word I made up', '/etc/hostname is a file']) {
      assert.deepEqual(ending(await turn(prompt)), FINE);
      assert.equal(copilot.session.sent[copilot.session.sent.length - 1].prompt, prompt);
    }
    assert.deepEqual(copilot.session.calls, []);
  });
});

test('Copilot\'s own command is answered without a turn, and both are kept in the transcript', async () => {
  await withRuntime(async ({ turn, copilot }) => {
    await turn('Hello');
    copilot.commands = { usage: { kind: 'text', text: 'Tokens: 14.9k' } };
    const rows = await turn('/usage now');
    assert.deepEqual([text(rows), ending(rows)], ['Tokens: 14.9k', FINE]);
    assert.deepEqual(copilot.session.calls, [['command', { name: 'usage', input: 'now' }]]);
    assert.equal(copilot.session.sent.length, 1);
    const history = await readCopilotHistory(copilotTranscriptPath(copilot.session.sessionId), APP);
    assert.deepEqual(history.events.filter((event) => event.type === 'session.info').map((event) => event.data.infoType), [COPILOT_COMMAND, COPILOT_COMMAND_OUTPUT]);
    assert.deepEqual(history.messages.slice(-2).map((row) => [row.role, row.content]), [['user', '/usage now'], ['assistant', 'Tokens: 14.9k']]);
    // It may have changed the model, so the next turn sets its own again.
    await turn('Next');
    assert.deepEqual(copilot.session.calls.slice(1).map(([name]) => name), ['setModel', 'permissions.setMode', 'mode.set']);
  });
});

test('a command that stands for a prompt runs it in the mode it asks for', async () => {
  await withRuntime(async ({ turn, copilot }) => {
    copilot.commands = { autopilot: { kind: 'agent-prompt', prompt: 'Autopilot objective: build it', displayPrompt: '/autopilot build it', mode: 'autopilot' } };
    assert.deepEqual(ending(await turn('/autopilot build it')), FINE);
    assert.deepEqual(copilot.session.calls, [['command', { name: 'autopilot', input: 'build it' }], ['mode.set', 'autopilot']]);
    const { prompt, displayPrompt } = copilot.session.sent[0];
    assert.deepEqual([prompt, displayPrompt], ['Autopilot objective: build it', '/autopilot build it']);
  });
});

test('/plan plans without accepting edits, whatever the session\'s mode is', async () => {
  await withRuntime(async ({ turn, copilot }) => {
    assert.equal((await turn('/plan')).find((row) => row.kind === 'error')?.code, 'PLAN_PROMPT_REQUIRED');
    assert.deepEqual(ending(await turn('/plan add z.txt', { permissionMode: 'bypassPermissions' })), FINE);
    assert.equal(copilot.session.config.permissions.mode, 'manual');
    assert.equal(copilot.session.mode, 'plan');
    assert.deepEqual(copilot.session.sent.map((sent) => sent.prompt), ['add z.txt']);
  });
});

test('/compact replaces the conversation, and says so when there is nothing to compact', async () => {
  await withRuntime(async ({ turn, copilot }) => {
    assert.equal((await turn('/compact')).find((row) => row.kind === 'error')?.code, 'COMPACT_WITHOUT_SESSION');
    await turn('Hello');
    copilot.onCompact = (session) => {
      session.emit('session.compaction_start', { trigger: 'manual' });
      session.emit('session.compaction_complete', { success: true, trigger: 'manual', preCompactionTokens: 500, postCompactionTokens: 50, summaryContent: 'Said hello.' });
      return { success: true };
    };
    const rows = await turn('/compact keep numbers');
    assert.deepEqual(ending(rows), FINE);
    assert.deepEqual(copilot.session.calls, [['compact', { trigger: 'manual', customInstructions: 'keep numbers' }]]);
    assert.equal(rows.find((row) => row.isCompactSummary)?.content, 'Said hello.');
    assert.equal((rows.filter((row) => row.text === 'token_budget').pop()!.tokenBudget as AnyRecord).used, 50);
    copilot.onCompact = () => ({ success: false });
    const nothing = await turn('/compact');
    assert.deepEqual(ending(nothing), { exitCode: 1, aborted: false });
    assert.match(nothing.find((row) => row.kind === 'error')!.content!, /nothing to compact/);
  });
});

test('a conversation open in another Copilot process is refused, and can be continued once it closed', async () => {
  await withRuntime(async ({ turn, adopt, writeSession, directory, copilot }) => {
    await writeSession(NATIVE, [copilotEvents()('session.start', { sessionId: NATIVE })]);
    adopt(NATIVE);
    const lock = path.join(directory(NATIVE), `inuse.${process.pid}.lock`);
    await writeFile(lock, '');
    const refused = await turn('Hello');
    assert.deepEqual(ending(refused), { exitCode: 1, aborted: false });
    const error = refused.find((row) => row.kind === 'error');
    assert.equal(error?.code, 'COPILOT_SESSION_OPEN_ELSEWHERE');
    assert.match(error!.content!, new RegExp(`PID ${process.pid}`));
    assert.equal(copilot.sessions.length, 0);
    await writeFile(path.join(directory(NATIVE), 'inuse.1073741900.lock'), '');
    await rm(lock);
    assert.deepEqual(ending(await turn('Hello')), FINE);
    assert.equal(copilot.session.sessionId, NATIVE);
  });
});

test('a conversation a terminal continued in the meantime is opened again', async () => {
  await withRuntime(async ({ turn, copilot, transcript }) => {
    await turn('My number is 41');
    const { sessionId } = copilot.session;
    const event = copilotEvents();
    await appendFile(transcript(sessionId), copilotLines([event('session.resume'), event('user.message', { content: 'My number is 42' }), event('session.shutdown')]));
    await turn('What is my number?');
    assert.deepEqual(copilot.sessions.map((session) => session.sessionId), [sessionId, sessionId]);
    assert.equal(copilot.sessions[0].client.cliProcess.exitCode, 0, 'the outdated one is gone');
  });
});

test('a conversation continued more than once keeps its process and background work between turns', async () => {
  await withRuntime(async ({ turn, adopt, writeSession, copilot, runtime }) => {
    const event = copilotEvents();
    await writeSession(NATIVE, [
      event('session.start', { sessionId: NATIVE }), event('user.message', { content: 'Hello' }), event('session.shutdown'), event('session.resume'), event('session.shutdown'),
    ]);
    adopt(NATIVE);
    copilot.onSend = (session, input) => { session.begin(input); session.startShell('call_tick', '1'); session.say('Started.'); session.idle(); };
    await turn('Tick');
    copilot.onSend = (session, input) => { session.begin(input); session.say('Still here.'); session.idle(); };
    await turn('And?');
    assert.equal(copilot.sessions.length, 1);
    assert.equal((runtime.listBackgroundWork!() as unknown[]).length, 1);
  });
});

test('a message sent into a running turn joins it, and the turn waits until it was taken up', async () => {
  await withRuntime(async ({ start, copilot, runtime }) => {
    await assert.rejects(async () => { await runtime.steer!(APP, 'Too early', {}); }, { code: 'STEER_UNAVAILABLE' });
    copilot.onSend = (session, input) => { if (!input.mode) session.begin(input); };
    const { rows, done } = start('Work');
    await until(() => runtime.canSteer!(APP), 'the turn to run');
    assert.deepEqual(await runtime.steer!(APP, 'Say BANANA', { clientMessageId: 'client-2' }), { clientMessageId: 'client-2' });
    const { session } = copilot;
    assert.deepEqual(session.sent[1], { prompt: 'Say BANANA', clientTurnId: 'client-2', mode: 'immediate' });
    session.say('Done.');
    session.idle();
    await delay(10);
    assert.ok(!rows.some((row) => row.kind === 'complete'), 'Copilot starts another turn for a message that just missed this one');
    session.begin({ prompt: 'Say BANANA', clientTurnId: 'client-2' }, { delivery: 'steering' });
    session.say('BANANA');
    session.idle();
    await done;
    assert.deepEqual([text(rows), ending(rows)], ['Done.BANANA', FINE]);
    assert.ok(!rows.some((row) => row.kind === 'text'), 'the page shows what it sent already');
  });
});

test('a direct sender gets its message back once it is taken up; a command waits for its own turn', async () => {
  await withRuntime(async ({ start, copilot, runtime }) => {
    copilot.onSend = (session, input) => { if (!input.mode) session.begin(input); };
    const { rows, done } = start('Work');
    await until(() => runtime.canSteer!(APP), 'the turn to run');
    assert.equal(await runtime.steer!(APP, 'From another session', { messageId: 'row-7' }), true);
    copilot.session.begin({ prompt: 'From another session', clientTurnId: 'row-7' }, { delivery: 'steering' });
    assert.deepEqual(rows.filter((row) => row.kind === 'text').map((row) => [row.id, row.role, row.content, row.transcriptAnchorId]), [['row-7', 'user', 'From another session', undefined]]);
    assert.equal(await runtime.steer!(APP, '/compact', { messageId: 'row-8' }), false);
    await assert.rejects(async () => { await runtime.steer!(APP, '/compact', {}); }, { code: 'STEER_UNAVAILABLE', message: /slash command/ });
    copilot.session.idle();
    await done;
    assert.deepEqual(ending(rows), FINE);
  });
});

const writeRequest = (fileName: string, toolCallId = 'call_edit') => ({ kind: 'write', toolCallId, fileName, diff: '', canOfferSessionApproval: true });

test('an approval reaches the page as its tool card, and the answer reaches Copilot', async () => {
  await withRuntime(async ({ turn, start, copilot, runtime, workspace }) => {
    const decisions: unknown[] = [];
    copilot.onSend = async (session, input) => {
      session.begin(input);
      session.call('call_edit', 'edit', { path: `${workspace}/a.ts`, old_str: 'a', new_str: 'b' });
      decisions.push(await session.config.permissions.onRequest(writeRequest(`${workspace}/a.ts`)));
      session.finish('call_edit', 'ok');
      session.idle();
    };
    for (const answer of [{ allow: true }, { allow: true, rememberEntry: 'Edit' }, { allow: false, message: 'Not that file.' }]) {
      const { rows, done } = start('Edit a.ts');
      await until(() => rows.some((row) => row.kind === 'permission_request'), 'the approval');
      const request = rows.find((row) => row.kind === 'permission_request')!;
      assert.deepEqual([request.toolName, request.input], ['Edit', { file_path: `${workspace}/a.ts`, old_string: 'a', new_string: 'b' }]);
      assert.deepEqual((runtime.permissions!.listPending(APP) as AnyRecord[]).map((prompt) => prompt.requestId), [request.requestId], 'a page opened now shows it too');
      runtime.permissions!.resolve(request.requestId!, answer);
      await done;
      assert.equal(rows.find((row) => row.kind === 'permission_resolved')?.requestId, request.requestId);
    }
    // Accepting edits takes effect with the next message, for the workspace only.
    const accepted = await turn('Edit a.ts', { permissionMode: 'acceptEdits' });
    assert.ok(!accepted.some((row) => row.kind === 'permission_request'));
    assert.deepEqual(decisions, [
      { kind: 'approve-once' }, { kind: 'approve-for-session', approval: { kind: 'write' } }, { kind: 'reject', feedback: 'Not that file.' }, { kind: 'approve-once' },
    ]);
  });
});

test('a question, a plan and a form go through the same prompts', async () => {
  await withRuntime(async ({ start, copilot, runtime }) => {
    const answers: unknown[] = [];
    copilot.onSend = async (session, input) => {
      session.begin(input);
      const { interaction } = session.config;
      answers.push(await interaction.onUserInputRequest({ question: 'Which colour?', choices: ['Red', 'Blue'] }));
      answers.push(await interaction.onUserInputRequest({ question: 'Which colour?', choices: ['Red', 'Blue'] }));
      answers.push(await interaction.onExitPlanModeRequest({ summary: 'Create p.txt.', planContent: '# Plan' }));
      answers.push(await interaction.onExitPlanModeRequest({ summary: 'Create p.txt.' }));
      answers.push(await interaction.onElicitationRequest({ mode: 'form', message: 'Where?', elicitationSource: 'probe', requestedSchema: { type: 'object' } }));
      session.idle();
    };
    const { rows, done } = start('Ask me');
    const reply = async (number: number, decision: { allow: boolean; updatedInput?: unknown; message?: string }) => {
      const requests = () => rows.filter((row) => row.kind === 'permission_request');
      await until(() => requests().length === number, `prompt ${number}`);
      const request = requests()[number - 1];
      runtime.permissions!.resolve(request.requestId!, decision);
      return [request.toolName, request.input];
    };
    assert.equal((await reply(1, { allow: true, updatedInput: { answers: { 'Which colour?': 'green' } } }))[0], 'AskUserQuestion');
    await reply(2, { allow: false });
    assert.deepEqual(await reply(3, { allow: true }), ['ExitPlanMode', { plan: '# Plan' }]);
    assert.deepEqual(await reply(4, { allow: false, message: 'Shorter.' }), ['ExitPlanMode', { plan: 'Create p.txt.' }]);
    assert.equal((await reply(5, { allow: true, updatedInput: { content: { city: 'Paris' } } }))[0], 'McpElicitation');
    await done;
    assert.deepEqual(answers, [
      { answer: 'green', wasFreeform: true }, { answer: 'The user closed the question without answering it.', wasFreeform: true },
      { approved: true, selectedAction: 'interactive' }, { approved: false, feedback: 'Shorter.' }, { action: 'accept', content: { city: 'Paris' } },
    ]);
    assert.deepEqual(ending(rows), FINE);
  });
});

test('a session nobody watches is never left waiting for an answer', async () => {
  await withRuntime(async ({ turn, copilot }) => {
    const answers: AnyRecord[] = [];
    copilot.onSend = async (session, input) => {
      session.begin(input);
      const { interaction, permissions } = session.config;
      answers.push(await permissions.onRequest(writeRequest('/etc/hosts')), await interaction.onUserInputRequest({ question: 'Which?' }), await interaction.onExitPlanModeRequest({ summary: 'x' }));
      assert.equal(interaction.onElicitationRequest, undefined);
      session.idle();
    };
    const rows = await turn('Work', { unattended: true });
    assert.ok(!rows.some((row) => row.kind === 'permission_request'));
    assert.deepEqual([answers[0].kind, answers[1].wasFreeform, answers[2].approved], ['user-not-available', true, false]);
    assert.deepEqual(ending(rows), FINE);
  });
});

test('uploads go along with the message, files from elsewhere do not', async () => {
  await withRuntime(async ({ turn, copilot, workspace, root }) => {
    await writeFile(path.join(workspace, 'notes.txt'), 'x');
    await writeFile(path.join(root, 'private.txt'), 'x');
    await turn('Read it', { files: [{ path: path.join(workspace, 'notes.txt'), name: 'My notes' }] });
    assert.deepEqual(copilot.session.sent[0].attachments?.map(({ type, displayName }) => [type, displayName]), [['file', 'My notes']]);
    const refused = await turn('Read it', { files: [{ path: path.join(root, 'private.txt') }] });
    assert.equal(refused.find((row) => row.kind === 'error')?.code, 'ATTACHMENT_NOT_ALLOWED');
    assert.equal(copilot.session.sent.length, 1);
  });
});

test('a side question is answered from the conversation without a turn in it', async () => {
  await withRuntime(async ({ turn, ask, copilot, runtime }) => {
    assert.deepEqual((await ask('Too early')).outcome.status, 'error');
    await turn('Hello');
    copilot.onAside = async (session, question) => {
      const requestId = randomUUID();
      session.emit('ui.ephemeral_query', { phase: 'started', requestId }, { ephemeral: true });
      session.emit('ui.ephemeral_query', { phase: 'chunk', requestId: 'another', chunk: 'not this' }, { ephemeral: true });
      session.emit('ui.ephemeral_query', { phase: 'chunk', requestId, chunk: 'Hel' }, { ephemeral: true });
      session.emit('ui.ephemeral_query', { phase: 'chunk', requestId, chunk: 'lo' }, { ephemeral: true });
      return `Hello: ${question}`;
    };
    assert.deepEqual(await ask('What did I say?'), { outcome: { status: 'done', answer: 'Hello: What did I say?' }, deltas: ['Hel', 'lo'] });
    assert.equal(copilot.session.sent.length, 1);

    // Dismissed while the model thinks: whoever asked is told at once, though Copilot cannot take it back.
    const dismissed = new AbortController();
    let answer = (_text: string) => {};
    copilot.onAside = () => new Promise((resolve) => { answer = resolve; });
    const waiting = ask('Never mind', dismissed.signal);
    await delay(5);
    dismissed.abort();
    assert.equal((await waiting).outcome.status, 'error');
    answer('Too late');

    // Without a process the conversation is opened just for the question, leaving no trace of it.
    await runtime.abort(APP);
    copilot.onAside = (session) => {
      session.emit('ui.ephemeral_query', { phase: 'chunk', requestId: 'r', chunk: 'From disk' }, { ephemeral: true });
      return 'From disk';
    };
    assert.deepEqual(await ask('Still there?'), { outcome: { status: 'done', answer: 'From disk' }, deltas: ['From disk'] });
    assert.equal(copilot.session.config.suppressResumeEvent, true);
    assert.deepEqual(copilot.session.calls, [['disconnect', null]]);
  });
});

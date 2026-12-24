import assert from 'node:assert/strict';
import { appendFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import type { CopilotEvent } from '@/modules/providers/list/copilot/copilot-events.service.js';
import { listForeignCopilotTurns, prepareCopilotObservation } from '@/modules/providers/list/copilot/copilot-foreign-turns.service.js';
import type { NormalizedMessage } from '@/shared/index.js';
import type { ProviderRuntimeContext } from '@/shared/types.js';

import { copilotEvents, copilotLines, until, withCopilotHome } from './fixtures/fake-copilot-runtime.js';
import type { CopilotHomeFixture } from './fixtures/fake-copilot-runtime.js';

const ID = '9993a310-12ac-413c-8d31-b8d1b04195cb';
const AGENT = '94afd564-cc6d-48a8-bcba-254278b23a5f';

/** A session another living process has open: this one, whose ID no Copilot runtime of ours has. */
async function withForeignSession(run: (fixture: CopilotHomeFixture & {
  event: ReturnType<typeof copilotEvents>;
  write(events: CopilotEvent[]): Promise<unknown>;
  append(events: CopilotEvent[]): Promise<void>;
  release(): Promise<void>;
}) => Promise<void>): Promise<void> {
  await withCopilotHome(async (home) => {
    const lock = path.join(home.directory(ID), `inuse.${process.pid}.lock`);
    await home.writeSession(ID, []);
    await writeFile(lock, '');
    await run({
      ...home, event: copilotEvents(), write: (events) => home.writeSession(ID, events),
      append: (events) => appendFile(home.transcript(ID), copilotLines(events)), release: () => rm(lock),
    });
  });
}

const context = { resolveProviderSessionId: () => ID } as unknown as ProviderRuntimeContext;

test('a turn in Copilot\'s terminal is found from the end of its transcript, with when it began', async () => {
  await withForeignSession(async ({ event, write, release }) => {
    const earlier = [event('session.start', { sessionId: ID }), event('user.message', { content: 'Before', delivery: 'idle' }), event('assistant.turn_end'), event('session.usage_checkpoint')];
    const prompt = event('user.message', { content: 'Now', delivery: 'idle' });
    const working = [event('assistant.turn_start'), event('tool.execution_start', { toolCallId: 'call_1', toolName: 'bash', arguments: {} })];
    const turns = async (events: CopilotEvent[]) => { await write(events); return listForeignCopilotTurns(); };
    const found = [{ nativeId: ID, startedAt: Date.parse(prompt.timestamp) }];

    assert.deepEqual(await turns([...earlier, prompt, ...working]), found);
    // A message that joined the turn does not start it over.
    assert.deepEqual(await turns([...earlier, prompt, ...working, event('user.message', { content: 'Also', delivery: 'steering' }), event('assistant.turn_start')]), found);
    // The step ended, the turn has not: only its accounting says so.
    assert.deepEqual(await turns([...earlier, prompt, ...working, event('assistant.turn_end')]), found);

    assert.deepEqual(await turns([...earlier, prompt, ...working, event('assistant.turn_end'), event('session.usage_checkpoint')]), []);
    assert.deepEqual(await turns([...earlier, prompt, event('session.error', { message: 'No such model.' })]), []);
    assert.deepEqual(await turns(earlier.slice(0, 1)), [], 'opened, nothing said');

    await turns([...earlier, prompt, ...working]);
    await release();
    assert.deepEqual(await listForeignCopilotTurns(), [], 'a process that died left the turn unfinished');
  });
});

test('an agent still writing in the background is not a turn; Copilot relaying its report is', async () => {
  await withForeignSession(async ({ event, write, append }) => {
    await write([
      event('user.message', { content: 'Launch', delivery: 'idle' }), event('assistant.turn_end'), event('session.usage_checkpoint'),
      event('user.message', { content: 'Count' }, { agentId: AGENT }), event('assistant.turn_start', {}, { agentId: AGENT }), event('tool.execution_start', { toolCallId: 'call_1' }, { agentId: AGENT }),
    ]);
    assert.deepEqual(await listForeignCopilotTurns(), []);
    assert.equal(await prepareCopilotObservation('app-session', context), null);
    const relay = event('assistant.message', { messageId: 'handover', content: '' });
    await append([event('system.notification', { content: 'done', kind: { type: 'agent_idle', agentId: AGENT } }), relay]);
    assert.deepEqual(await listForeignCopilotTurns(), [{ nativeId: ID, startedAt: Date.parse(relay.timestamp) }]);
  });
});

test('directories that are no sessions are passed over', async () => {
  await withCopilotHome(async ({ writeSession }) => {
    assert.deepEqual(await listForeignCopilotTurns(), []);
    await writeSession('not-a-session', [copilotEvents()('user.message', { content: 'x' })]);
    assert.deepEqual(await listForeignCopilotTurns(), []);
  });
});

test('following such a turn forwards what is new, whole, and ends with the turn', async () => {
  await withForeignSession(async ({ event, write, append, transcript }) => {
    await write([
      event('user.message', { content: 'Run it', messageId: 'message-1', delivery: 'idle' }), event('assistant.message', { messageId: 'old', model: 'gpt-6-luna', content: 'On it.' }),
      event('tool.execution_start', { toolCallId: 'call_ls', toolName: 'bash', arguments: { command: 'ls' } }),
    ]);
    const observation = await prepareCopilotObservation('app-session', context);
    assert.ok(observation);
    const rows: NormalizedMessage[] = [];
    const following = observation.start({ send: (row) => { rows.push(row as NormalizedMessage); } });
    await until(() => rows.length, 'the first row');
    assert.deepEqual([rows[0].kind, rows[0].canInterrupt, rows[0].canSteer], ['status', false, false]);

    const answer = copilotLines([event('assistant.message', { messageId: 'new', model: 'gpt-6-luna', content: 'Schöne Grüße.' })]);
    await append([event('tool.execution_complete', { toolCallId: 'call_ls', success: true, result: { content: 'a\n<shellId: 0 completed with exit code 0>' } })]);
    // Copilot is in the middle of writing the answer, in the middle of a character.
    const bytes = Buffer.from(answer);
    const half = bytes.indexOf(Buffer.from('ö')) + 1;
    await appendFile(transcript(ID), bytes.subarray(0, half));
    await until(() => rows.some((row) => row.kind === 'tool_result'), 'the result');
    assert.ok(!rows.some((row) => row.kind === 'stream_delta'));
    await appendFile(transcript(ID), bytes.subarray(half));
    await append([
      event('session.usage_record', { usage: { inputTokens: 100, outputTokens: 10, maxPromptTokens: 1_000 } }),
      // What an agent does in the background does not end or prolong the turn.
      event('session.error', { message: 'inner' }, { agentId: AGENT }), event('assistant.turn_end'), event('session.usage_checkpoint'),
    ]);
    await following;

    assert.deepEqual(rows.filter((row) => row.kind !== 'status' && row.kind !== 'error').map((row) => [row.kind, row.toolId ?? row.content]), [
      ['tool_result', 'call_ls'], ['stream_delta', 'Schöne Grüße.'], ['stream_end', undefined], ['complete', undefined],
    ]);
    assert.equal(rows.find((row) => row.kind === 'tool_result')?.toolName, 'Bash', 'its call was written before anyone followed');
    assert.equal((rows.find((row) => row.text === 'token_budget')!.tokenBudget as { used: number }).used, 110);
    assert.deepEqual([rows[rows.length - 1].kind, rows[rows.length - 1].exitCode], ['complete', 0]);
  });
});

test('following ends when the other process goes away, after what it wrote last', async () => {
  await withForeignSession(async ({ event, write, append, release }) => {
    await write([event('user.message', { content: 'Run it', delivery: 'idle' })]);
    const observation = await prepareCopilotObservation('app-session', context);
    const rows: NormalizedMessage[] = [];
    const following = observation!.start({ send: (row) => { rows.push(row as NormalizedMessage); } });
    await until(() => rows.length, 'the first row');
    await append([event('assistant.message', { messageId: 'new', content: 'Last words.' })]);
    await release();
    await following;
    assert.deepEqual(rows.slice(1).map((row) => [row.kind, row.content]), [['stream_delta', 'Last words.'], ['stream_end', undefined], ['complete', undefined]]);
  });
});

test('a page that closes stops following at once', async () => {
  await withForeignSession(async ({ event, write }) => {
    await write([event('user.message', { content: 'Run it', delivery: 'idle' })]);
    const observation = await prepareCopilotObservation('app-session', context);
    const rows: NormalizedMessage[] = [];
    const following = observation!.start({ send: (row) => { rows.push(row as NormalizedMessage); } });
    await until(() => rows.length, 'the first row');
    const stopped = Date.now();
    observation!.dispose!();
    await following;
    assert.ok(Date.now() - stopped < 500);
  });
});

test('there is nothing to follow without a conversation, or in one that is idle', async () => {
  await withForeignSession(async ({ event, write }) => {
    await write([event('user.message', { content: 'Run it', delivery: 'idle' })]);
    const observe = (nativeId: string | null) => prepareCopilotObservation('app-session', { resolveProviderSessionId: () => nativeId } as unknown as ProviderRuntimeContext);
    assert.equal(await observe(null), null);
    assert.equal(await observe('../../elsewhere'), null);
    assert.ok(await observe(ID));
  });
});

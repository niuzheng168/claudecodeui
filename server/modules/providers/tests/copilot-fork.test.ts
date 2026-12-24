import assert from 'node:assert/strict';
import test from 'node:test';

import { COPILOT_COMMAND_OUTPUT, COPILOT_CUT_OFF_ANSWER } from '@/modules/providers/list/copilot/copilot-events.service.js';
import { CopilotForkProvider, findCopilotForkEnd } from '@/modules/providers/list/copilot/copilot-fork.provider.js';

import { copilotEvents, withFakeCopilot } from './fixtures/fake-copilot-runtime.js';

const ID = 'c85cff3e-9cc2-4241-b707-5e5e78e1fd67';
const FORK = '15a64b20-9c44-4f0c-bb59-2d5253b77e0c';

const event = copilotEvents();
const prompt = (content: string, delivery = 'idle') => event('user.message', { content, delivery });
const step = (content: string) => event('assistant.message', { messageId: content, content });
const stepEnd = () => event('assistant.turn_end', { turnId: '0' });

const first = prompt('First');
const working = step('Working');
const calling = event('tool.execution_start', { toolCallId: 'call_1', toolName: 'bash', arguments: {} });
const inAgent = event('user.message', { content: 'Told to an agent' }, { agentId: 'agent-1' });
const agentStep = event('assistant.turn_end', { turnId: '0' }, { agentId: 'agent-1' });
const called = event('tool.execution_complete', { toolCallId: 'call_1', success: true, result: { content: 'x' } });
const steer = prompt('Also this', 'steering');
const answer = step('Answered');
const second = prompt('Second');
const last = step('Last');
const events = [event('session.start'), first, working, calling, inAgent, agentStep, called, stepEnd(), steer, answer, stepEnd(), second, last, stepEnd()];

test('a branch from a prompt keeps the whole answer to it', () => {
  assert.equal(findCopilotForkEnd(events, first.id), second.id, 'neither a steering message nor an agent\'s prompt ends it');
  assert.equal(findCopilotForkEnd(events, steer.id), second.id);
  assert.equal(findCopilotForkEnd(events, second.id), null, 'the last one keeps everything');
});

test('a branch from a reply ends with the step that wrote it, tool results included', () => {
  assert.equal(findCopilotForkEnd(events, working.id), steer.id);
  assert.equal(findCopilotForkEnd(events, answer.id), second.id);
  assert.equal(findCopilotForkEnd(events, last.id), null);
  assert.equal(findCopilotForkEnd(events.slice(0, -1), last.id), null, 'a step that has not ended yet');
});

test('a branch from a command\'s reply, or an answer that was stopped, does not take the next turn with it', () => {
  for (const infoType of [COPILOT_COMMAND_OUTPUT, COPILOT_CUT_OFF_ANSWER]) {
    const said = event('session.info', { infoType, message: 'Tokens: 14.9k' });
    const next = prompt('Next');
    const turns = [event('session.start'), first, working, stepEnd(), said, next, step('Answered next'), stepEnd(), prompt('And next')];
    assert.equal(findCopilotForkEnd(turns, said.id), next.id, infoType);
    assert.equal(findCopilotForkEnd(turns.slice(0, 5), said.id), null);
  }
});

test('an anchor that is gone, or belongs to an agent, is no place to branch from', () => {
  assert.equal(findCopilotForkEnd(events, 'gone'), undefined);
  assert.equal(findCopilotForkEnd(events, inAgent.id), undefined);
  assert.equal(findCopilotForkEnd([], first.id), undefined);
});

const input = { providerSessionId: ID, jsonlPath: '', projectPath: '/ws' };

test('forking asks Copilot for the branch and hands back the transcript it wrote', async () => {
  await withFakeCopilot(async ({ writeSession, transcript, copilot }) => {
    await writeSession(ID, events);
    copilot.onFork = async () => { await writeSession(FORK, events); return { sessionId: FORK }; };
    const provider = new CopilotForkProvider();
    assert.deepEqual(await provider.forkSession({ ...input, title: 'Say "hi"\nagain' }), { providerSessionId: FORK, jsonlPath: transcript(FORK) });
    await provider.forkSession({ ...input, upToAnchorId: first.id, title: 'x'.repeat(150) });
    await provider.forkSession({ ...input, upToAnchorId: last.id, title: ' "" ' });
    assert.deepEqual(copilot.forks, [
      // Copilot refuses a name with quotes or line breaks in it.
      { sessionId: ID, name: 'Say  hi again' }, { sessionId: ID, toEventId: second.id, name: 'x'.repeat(100) }, { sessionId: ID },
    ]);
  });
});

test('a fork that cannot be made as asked fails instead of giving something else', async () => {
  await withFakeCopilot(async ({ writeSession, copilot }) => {
    await writeSession(ID, events);
    const provider = new CopilotForkProvider();
    await assert.rejects(provider.forkSession({ ...input, upToAnchorId: 'gone' }), { code: 'FORK_ANCHOR_NOT_FOUND', statusCode: 409 });
    assert.deepEqual(copilot.forks, []);
    copilot.onFork = () => ({ sessionId: FORK });
    await assert.rejects(provider.forkSession(input), { code: 'FORK_FAILED' });
  });
});

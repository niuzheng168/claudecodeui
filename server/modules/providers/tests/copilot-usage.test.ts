import assert from 'node:assert/strict';
import test from 'node:test';

import { sessionsDb } from '@/modules/database/index.js';
import type { CopilotEvent } from '@/modules/providers/list/copilot/copilot-events.service.js';
import { CopilotUsageMeter, readCopilotTokenUsage, summarizeCopilotUsage } from '@/modules/providers/list/copilot/copilot-usage.service.js';
import { providerTokenUsageService } from '@/modules/providers/services/provider-token-usage.service.js';

import { copilotEvents, withCopilotHome } from './fixtures/fake-copilot-runtime.js';

const ID = 'a629aef6-024c-46c8-ad0f-ab95dc606d9b';
const AGENT = '94afd564-cc6d-48a8-bcba-254278b23a5f';
const event = copilotEvents();

const call = (inputTokens: number, outputTokens: number, cacheReadTokens = 0, cacheWriteTokens = 0) => (
  { model: 'gpt-6-luna', inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, maxPromptTokens: 872_000 }
);
const recorded = (usage: Record<string, unknown>, agentId?: string) => event('session.usage_record', { usage }, agentId ? { agentId } : {});

test('cached tokens are part of the input and counted once', () => {
  assert.deepEqual(summarizeCopilotUsage([recorded(call(14_842, 42, 9_370, 5_469))]), {
    used: 14_884, total: 872_000, sessionTokens: 14_884, inputTokens: 14_842, outputTokens: 42,
    cacheReadTokens: 9_370, cacheCreationTokens: 5_469, cacheTokens: 14_839, breakdown: { input: 14_842, output: 42 },
  });
});

test('the context is the latest call\'s, the spend is all of them, an agent\'s calls only the spend', () => {
  const usage = summarizeCopilotUsage([recorded(call(1_000, 100)), recorded(call(1_200, 50)), recorded(call(8_000, 300), AGENT)]);
  assert.equal(usage?.used, 1_250);
  assert.equal(usage?.sessionTokens, 1_100 + 1_250 + 8_300);
  assert.equal(usage?.inputTokens, 1_200);
  assert.equal(summarizeCopilotUsage([recorded(call(8_000, 300), AGENT)]), null, 'an agent alone says nothing about the session\'s context');
});

test('a running session reads the same as its transcript', () => {
  const calls = [call(1_000, 100, 900), call(1_200, 50, 1_000)];
  const live = new CopilotUsageMeter();
  assert.equal(live.observe(event('session.usage_info', { tokenLimit: 872_000 }, { ephemeral: true })), false);
  for (const usage of calls) assert.equal(live.observe(event('assistant.usage', usage, { ephemeral: true })), true);
  assert.deepEqual(live.read(), summarizeCopilotUsage(calls.map((usage) => recorded(usage))));
});

test('a fork starts counting anew, with the context it was given', () => {
  const usage = summarizeCopilotUsage([
    recorded(call(1_000, 100)),
    event('session.info', { infoType: 'fork', message: `Forked from "Reply OK" (c85cff3e-9cc2-4241-b707-5e5e78e1fd67) as "Reply OK (fork)" (${ID}).` }),
  ]);
  assert.equal(usage?.sessionTokens, 0);
  assert.equal(usage?.used, 1_100);
});

test('the session a fork was taken from keeps its count', () => {
  const usage = summarizeCopilotUsage([
    recorded(call(1_000, 100)),
    event('session.info', { infoType: 'fork', message: 'Forked this session into "forked" (0f5366fe-553d-4b9d-a8a8-c9f6f0b6eec7) before event 69bd9f6c-3a9a-4b1d-94d2-f363bea79ae6.' }),
  ]);
  assert.equal(usage?.sessionTokens, 1_100);
});

test('compacting shrinks the context and leaves the spend; a failed one changes neither', () => {
  const before = [recorded(call(300_000, 1_000))];
  const compacted = summarizeCopilotUsage([...before, event('session.compaction_complete', { success: true, postCompactionTokens: 15_793 })]);
  assert.deepEqual([compacted?.used, compacted?.sessionTokens], [15_793, 301_000]);
  const failed = summarizeCopilotUsage([...before, event('session.compaction_complete', { success: false, postCompactionTokens: 5 })]);
  assert.equal(failed?.used, 301_000);
  assert.equal(summarizeCopilotUsage([...before, event('session.compaction_complete', { success: true, postCompactionTokens: 15_793 }), recorded(call(16_000, 10))])?.used, 16_010);
});

test('the usage route answers from the transcript, and says nothing about the context before the first call', async () => {
  await withCopilotHome(async ({ writeSession, workspace }) => {
    const events: CopilotEvent[] = [event('user.message', { content: 'hi' })];
    const transcript = await writeSession(ID, events);
    const empty = await readCopilotTokenUsage(transcript);
    assert.deepEqual([empty.used, empty.contextUsageAvailable], [0, false]);
    await writeSession(ID, [...events, recorded(call(1_000, 100))]);
    sessionsDb.createSession(ID, 'copilot', workspace, 'Usage', undefined, undefined, transcript);
    const usage = await providerTokenUsageService.getSessionTokenUsage(ID);
    assert.deepEqual([usage.used, usage.sessionTokens, usage.total], [1_100, 1_100, 872_000]);
  });
});

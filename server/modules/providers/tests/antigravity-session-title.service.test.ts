import assert from 'node:assert/strict';
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

import { createAntigravitySessionTitleService } from '@/modules/providers/list/antigravity/antigravity-session-title.service.js';
import type { NewSessionTitleRequest } from '@/shared/index.js';

const REQUEST: NewSessionTitleRequest = {
  sessionId: 'codey-app', providerSessionId: 'native-session', initialMessage: 'Find why my Mac node is offline',
};

function fixture() {
  const row = {
    session_id: REQUEST.sessionId, provider: 'antigravity', provider_session_id: REQUEST.providerSessionId,
    jsonl_path: '/tmp/codey-antigravity/sessions/native-session/messages.jsonl' as string | null,
    custom_name: 'Find why my Mac' as string | null, custom_name_source: 'auto' as 'auto' | 'user',
    forked_from_session_id: null as string | null, isArchived: 0, is_ephemeral: 0,
    model: 'gemini-4-carbon' as string | null,
  };
  let exists = true;
  let desktop = false;
  let metadataModel: string | undefined = undefined;
  let generations = 0;
  const writes: unknown[][] = [];
  const persisted: unknown[][] = [];
  const notices: string[] = [];
  const warnings: string[] = [];
  const dependencies: NonNullable<Parameters<typeof createAntigravitySessionTitleService>[0]> = {
    getSession: () => exists ? { ...row } : null,
    readMetadata: async () => metadataModel ? { model: metadataModel } : null,
    isDesktopTranscript: () => desktop,
    generate: async input => {
      generations++;
      assert.equal(input.model, metadataModel ?? 'gemini-4-carbon');
      assert.equal(input.message, REQUEST.initialMessage);
      assert.equal(input.signal.aborted, false);
      return 'Investigate offline Mac node';
    },
    updateTitle: (...args) => { writes.push(args); return true; },
    persistTitle: async (...args) => { persisted.push(args); },
    notify: async id => { notices.push(id); },
    warn: message => { warnings.push(message); },
  };
  return {
    row, dependencies, writes, persisted, notices, warnings,
    remove: () => { exists = false; },
    setDesktop: (value: boolean) => { desktop = value; },
    setMetadataModel: (value: string | undefined) => { metadataModel = value; },
    generations: () => generations,
  };
}

test('a new Antigravity SDK session gets one generated title cached, persisted and broadcast', async () => {
  const f = fixture();
  await createAntigravitySessionTitleService(f.dependencies).schedule(REQUEST);
  assert.equal(f.generations(), 1);
  assert.deepEqual(f.writes, [[REQUEST.sessionId, 'Investigate offline Mac node', REQUEST.providerSessionId]]);
  assert.deepEqual(f.persisted, [[REQUEST.providerSessionId, 'Investigate offline Mac node']]);
  assert.deepEqual(f.notices, [REQUEST.sessionId]);
  assert.deepEqual(f.warnings, []);
});

test('falls back to metadata.json model when session row model is null and allows null initial custom_name', async () => {
  const f = fixture();
  f.row.model = null;
  f.row.custom_name = null;
  f.setMetadataModel('gemini-3.8-flash');
  f.dependencies.generate = async input => {
    assert.equal(input.model, 'gemini-3.8-flash');
    // Simulate AntigravitySessionSynchronizer filling raw title while model works.
    f.row.custom_name = 'Find why my Mac node is offline';
    return 'Investigate offline Mac node';
  };
  await createAntigravitySessionTitleService(f.dependencies).schedule(REQUEST);
  assert.deepEqual(f.writes, [[REQUEST.sessionId, 'Investigate offline Mac node', REQUEST.providerSessionId]]);
  assert.deepEqual(f.notices, [REQUEST.sessionId]);
});

for (const state of [
  'local rename', 'archive', 'ephemeral', 'removed', 'repointed', 'imported', 'fork',
  'other provider', 'desktop transcript', 'no model', 'concurrent title',
] as const) {
  for (const when of ['before generation', 'during generation'] as const) {
    if (state === 'concurrent title' && when === 'before generation') continue;
    if (state === 'no model' && when === 'during generation') continue;
    test(`${state} ${when} prevents automatic name writes`, async () => {
      const f = fixture();
      const mutate = () => {
        if (state === 'local rename') f.row.custom_name_source = 'user';
        if (state === 'archive') f.row.isArchived = 1;
        if (state === 'ephemeral') f.row.is_ephemeral = 1;
        if (state === 'removed') f.remove();
        if (state === 'repointed') f.row.provider_session_id = 'another-session';
        if (state === 'imported') f.row.session_id = REQUEST.providerSessionId;
        if (state === 'fork') f.row.forked_from_session_id = 'source';
        if (state === 'other provider') f.row.provider = 'claude';
        if (state === 'desktop transcript') f.setDesktop(true);
        if (state === 'no model') f.row.model = null;
        if (state === 'concurrent title') f.row.custom_name = 'Other title';
      };
      if (when === 'before generation') mutate();
      else f.dependencies.generate = async () => { mutate(); return 'Generated title'; };
      await createAntigravitySessionTitleService(f.dependencies).schedule(REQUEST);
      assert.deepEqual(f.writes, []);
      assert.deepEqual(f.persisted, []);
      assert.deepEqual(f.notices, []);
      if (when === 'before generation') assert.equal(f.generations(), 0);
    });
  }
}

test('a rename that wins the database race is neither persisted to disk nor broadcast', async () => {
  const f = fixture();
  f.dependencies.updateTitle = (...args) => { f.writes.push(args); return false; };
  await createAntigravitySessionTitleService(f.dependencies).schedule(REQUEST);
  assert.equal(f.writes.length, 1);
  assert.deepEqual(f.persisted, []);
  assert.deepEqual(f.notices, []);
});

test('failed requests and unusable output only skip naming, without disclosing private text', async () => {
  for (const mode of ['failure', 'no-title', 'notify-failure'] as const) {
    const f = fixture();
    if (mode === 'notify-failure') f.dependencies.notify = async () => { throw new Error('secret broadcast'); };
    else f.dependencies.generate = async () => {
      if (mode === 'failure') throw new Error('secret credential');
      return null;
    };
    await createAntigravitySessionTitleService(f.dependencies).schedule(REQUEST);
    assert.equal(f.writes.length, mode === 'notify-failure' ? 1 : 0);
    assert.equal(f.warnings.length, mode === 'no-title' ? 0 : 1);
    assert.ok(f.warnings.every(message => !/secret|Mac node/.test(message)));
  }
});

test('a title that arrives after the deadline is never written', async () => {
  const f = fixture();
  let signal: AbortSignal | undefined;
  f.dependencies.generate = async input => {
    signal = input.signal;
    await delay(20);
    return 'Too late';
  };
  await createAntigravitySessionTitleService({ ...f.dependencies, timeoutMs: 5 }).schedule(REQUEST);
  assert.equal(signal?.aborted, true);
  assert.deepEqual(f.writes, []);
  assert.equal(f.warnings.length, 1);
});

test('duplicate creation events share one job; blank messages do no work; input is bounded', async () => {
  const f = fixture();
  const messages: string[] = [];
  f.dependencies.generate = async input => { messages.push(input.message); return 'Title'; };
  const service = createAntigravitySessionTitleService(f.dependencies);
  const first = service.schedule({ ...REQUEST, initialMessage: `  ${'长'.repeat(5_000)}  ` });
  assert.equal(service.schedule(REQUEST), first);
  await first;
  await service.schedule({ ...REQUEST, initialMessage: ' ' });
  assert.deepEqual(messages.map(message => message.length), [4_000]);
});

test('background title work is bounded to two requests and 32 queued jobs', async () => {
  let live = 0;
  let maximumLive = 0;
  let generations = 0;
  let openGate = () => {};
  const gate = new Promise<void>(resolve => { openGate = resolve; });
  const service = createAntigravitySessionTitleService({
    getSession: id => ({
      session_id: id, provider: 'antigravity', provider_session_id: `native-${id}`,
      jsonl_path: `/tmp/codey-antigravity/sessions/native-${id}/messages.jsonl`,
      custom_name: 'A task', custom_name_source: 'auto', isArchived: 0, is_ephemeral: 0,
      forked_from_session_id: null, model: 'gemini-4-carbon',
    }),
    readMetadata: async () => null,
    isDesktopTranscript: () => false,
    generate: async () => {
      generations++;
      live++;
      maximumLive = Math.max(maximumLive, live);
      await gate;
      live--;
      return 'A generated title';
    },
    updateTitle: () => true, persistTitle: async () => {}, notify: async () => {}, warn: () => {},
  });
  const jobs = Array.from({ length: 33 }, (_, index) => service.schedule({
    sessionId: `app-${index}`, providerSessionId: `native-app-${index}`, initialMessage: 'A task',
  }));
  await tick();
  assert.equal(generations, 2);
  openGate();
  await Promise.all(jobs);
  assert.equal(generations, 32);
  assert.equal(maximumLive, 2);
});

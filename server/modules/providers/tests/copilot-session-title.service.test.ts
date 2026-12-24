import assert from 'node:assert/strict';
import test from 'node:test';

import { createCopilotSessionTitleService } from '@/modules/providers/list/copilot/copilot-session-title.service.js';
import type { NewSessionTitleRequest } from '@/shared/index.js';

const REQUEST: NewSessionTitleRequest = {
  sessionId: 'codey-app', providerSessionId: 'native-session', initialMessage: '  Find why "my" Mac\nnode is offline ',
};

function fixture() {
  const row = {
    session_id: REQUEST.sessionId, provider: 'copilot', provider_session_id: REQUEST.providerSessionId, custom_name: 'Find why my Mac',
    custom_name_source: 'auto' as 'auto' | 'user', forked_from_session_id: null as string | null, isArchived: 0, is_ephemeral: 0,
  };
  const state = { exists: true, hasProcess: true, answer: async () => '{"title":"Investigate offline Mac node"}' };
  const questions: string[] = [];
  const named: string[] = [];
  const writes: unknown[][] = [];
  const notices: string[] = [];
  const warnings: string[] = [];
  const dependencies: NonNullable<Parameters<typeof createCopilotSessionTitleService>[0]> = {
    findProcess: () => state.hasProcess ? {
      askAside: async (question) => { questions.push(question); return state.answer(); },
      setAutomaticName: async (name) => { named.push(name); },
    } : undefined,
    getSession: (() => state.exists ? { ...row } : null) as never,
    updateTitle: (...args) => { writes.push(args); return true; },
    notify: async (id) => { notices.push(id); },
    warn: (message) => { warnings.push(message); },
  };
  return { row, state, dependencies, questions, named, writes, notices, warnings, schedule: () => createCopilotSessionTitleService(dependencies).schedule(REQUEST) };
}

test('a new session is named by its own process, from the message quoted in the question', async () => {
  const f = fixture();
  await f.schedule();
  assert.equal(f.questions.length, 1);
  // Asked inside the conversation, "the first message" could be taken for the question itself.
  assert.ok(f.questions[0].endsWith(JSON.stringify('Find why "my" Mac\nnode is offline')));
  assert.deepEqual(f.writes, [[REQUEST.sessionId, 'Investigate offline Mac node', REQUEST.providerSessionId]]);
  assert.deepEqual(f.named, ['Investigate offline Mac node'], 'Copilot\'s terminal shows the same name');
  assert.deepEqual(f.notices, [REQUEST.sessionId]);
  assert.deepEqual(f.warnings, []);
});

test('a long first message is cut, and an answer in a code fence is read', async () => {
  const f = fixture();
  f.state.answer = async () => '```json\n{"title":"Fenced"}\n```\n';
  await createCopilotSessionTitleService(f.dependencies).schedule({ ...REQUEST, initialMessage: 'x'.repeat(10_000) });
  assert.ok(f.questions[0].length < 7_000);
  assert.equal(f.writes[0][1], 'Fenced');
});

for (const state of ['manual rename', 'archive', 'removed', 'side chat', 'fork', 'repointed', 'other provider'] as const) {
  for (const when of ['before', 'while'] as const) {
    test(`${state} ${when} the model names the session wins`, async () => {
      const f = fixture();
      const change = () => {
        if (state === 'manual rename') f.row.custom_name_source = 'user';
        if (state === 'archive') f.row.isArchived = 1;
        if (state === 'removed') f.state.exists = false;
        if (state === 'side chat') f.row.is_ephemeral = 1;
        if (state === 'fork') f.row.forked_from_session_id = 'source';
        if (state === 'repointed') f.row.provider_session_id = 'another';
        if (state === 'other provider') f.row.provider = 'codex';
      };
      if (when === 'before') change();
      else f.state.answer = async () => { change(); return '{"title":"Too late"}'; };
      await f.schedule();
      assert.deepEqual([f.writes, f.named, f.notices], [[], [], []]);
      assert.equal(f.questions.length, when === 'before' ? 0 : 1);
    });
  }
}

test('a rename that wins in the database is not overwritten in Copilot either', async () => {
  const f = fixture();
  f.dependencies.updateTitle = () => false;
  await f.schedule();
  assert.deepEqual([f.named, f.notices], [[], []]);
});

test('without a usable title the first words stay, and nothing of the conversation is logged', async () => {
  for (const answer of ['Investigate offline Mac node', '{"title":""}', '{"title":"a","other":1}', '']) {
    const f = fixture();
    f.state.answer = async () => answer;
    await f.schedule();
    assert.deepEqual([f.writes, f.warnings], [[], []], answer);
  }
  const f = fixture();
  f.state.answer = async () => { throw new Error('secret prompt text'); };
  await f.schedule();
  assert.deepEqual(f.writes, []);
  assert.equal(f.warnings.length, 1);
  assert.doesNotMatch(f.warnings[0], /secret|Mac/);
  const idle = fixture();
  idle.state.hasProcess = false;
  await idle.schedule();
  assert.deepEqual([idle.writes, idle.warnings], [[], []]);
});

test('a session whose name Copilot refuses to take still gets it in Codey', async () => {
  const f = fixture();
  const { findProcess } = f.dependencies;
  f.dependencies.findProcess = (id) => ({ ...findProcess!(id)!, setAutomaticName: async () => { throw new Error('refused'); } });
  await f.schedule();
  assert.equal(f.writes.length, 1);
  assert.deepEqual(f.notices, [REQUEST.sessionId]);
});

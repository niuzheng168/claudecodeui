import assert from 'node:assert/strict';
import { access, appendFile, mkdir, utimes } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { appConfigDb, sessionsDb } from '@/modules/database/index.js';
import { copilotTranscriptPath } from '@/modules/providers/list/copilot/copilot-settings.service.js';
import { CopilotSessionsProvider, CopilotSessionSynchronizer } from '@/modules/providers/list/copilot/copilot-sessions.provider.js';
import type { AnyRecord } from '@/shared/index.js';

import { copilotEvents, copilotLines, withCopilotHome, withFakeCopilot } from './fixtures/fake-copilot-runtime.js';

const ID = 'c85cff3e-9cc2-4241-b707-5e5e78e1fd67';
const FORK = '15a64b20-9c44-4f0c-bb59-2d5253b77e0c';
const INDEXED_KEY = 'copilot_sessions_indexed_v1';

/** `turns` questions, each with its answer, as a finished session leaves them. */
function conversation(turns = 1, event = copilotEvents()) {
  const events = [event('session.start', { sessionId: ID })];
  for (let turn = 1; turn <= turns; turn += 1) {
    events.push(
      event('user.message', { content: `Question ${turn}`, messageId: `question-${turn}`, delivery: 'idle' }),
      event('assistant.turn_start', { turnId: '0' }),
      event('assistant.message', { messageId: `answer-${turn}`, model: 'gpt-6-luna', content: `Answer ${turn}`, toolRequests: [] }),
      event('assistant.turn_end', { turnId: '0' }),
    );
  }
  return events;
}

test('a conversation from Copilot\'s own terminal is indexed with its directory, name and dates', async () => {
  await withCopilotHome(async ({ writeSession, workspace }) => {
    const events = [...conversation(2)];
    const lastAnswer = events[events.length - 2];
    // The accounting written as the process exits is nobody saying anything.
    events.push({ ...lastAnswer, id: 'shutdown', type: 'session.shutdown', data: {}, timestamp: '2026-12-31T00:00:00.000Z' });
    const transcript = await writeSession(ID, events, { name: 'Request to Reply OK' });
    assert.equal(await new CopilotSessionSynchronizer().synchronizeFile(transcript), ID);
    const row = sessionsDb.getSessionById(ID);
    assert.equal(row?.provider, 'copilot');
    assert.equal(row?.provider_session_id, ID);
    assert.equal(row?.project_path, workspace);
    assert.equal(row?.jsonl_path, transcript);
    assert.equal(row?.custom_name, 'Request to Reply OK');
    assert.equal(new Date(row!.created_at).toISOString(), '2026-12-24T10:00:00.000Z');
    assert.equal(new Date(row!.updated_at).toISOString(), lastAnswer.timestamp);
  });
});

test('a session opened and closed without a word, or not readable as one, is not indexed', async () => {
  await withCopilotHome(async ({ root, writeSession }) => {
    const synchronizer = new CopilotSessionSynchronizer();
    const event = copilotEvents();
    const silent = await writeSession(ID, [event('session.start', { sessionId: ID }), event('session.shutdown', {})]);
    assert.equal(await synchronizer.synchronizeFile(silent), null);
    const unnamed = await writeSession(FORK, conversation(), null);
    assert.equal(await synchronizer.synchronizeFile(unnamed), null, 'workspace.yaml is not there yet');
    assert.equal(await synchronizer.synchronizeFile(path.join(root, 'elsewhere', ID, 'events.jsonl')), null);
    assert.equal(await synchronizer.synchronize(), 0);
    assert.equal(sessionsDb.getSessionById(ID), null);
  });
});

test('the first scan takes every conversation there is, later ones only what changed', async () => {
  await withCopilotHome(async ({ writeSession }) => {
    const synchronizer = new CopilotSessionSynchronizer();
    assert.equal(appConfigDb.get(INDEXED_KEY), null);
    // Codey scanned other harnesses long after this conversation ended.
    const old = await writeSession(ID, conversation(), { name: 'Old' });
    const longAgo = new Date('2026-01-01T00:00:00.000Z');
    await utimes(old, longAgo, longAgo);
    const cursor = new Date('2026-06-01T00:00:00.000Z');
    assert.equal(await synchronizer.synchronize(cursor), 1);
    assert.ok(appConfigDb.get(INDEXED_KEY));
    assert.equal(await synchronizer.synchronize(cursor), 0);
    await writeSession(FORK, conversation(), { name: 'New' });
    assert.equal(await synchronizer.synchronize(cursor), 1);
    assert.equal(sessionsDb.getSessionById(FORK)?.custom_name, 'New');
    assert.equal(await synchronizer.synchronize(), 2, 'a full scan still reads them all');
  });
});

test('a home without any session is scanned once all the same', async () => {
  await withCopilotHome(async () => {
    assert.equal(await new CopilotSessionSynchronizer().synchronize(new Date()), 0);
    assert.ok(appConfigDb.get(INDEXED_KEY));
  });
});

test('a name given in Copilot beats a generated one, and one given in Codey beats both', async () => {
  await withCopilotHome(async ({ writeSession, workspace }) => {
    const synchronizer = new CopilotSessionSynchronizer();
    const sync = async (fields: AnyRecord) => {
      await synchronizer.synchronizeFile(await writeSession(ID, conversation(), fields));
      return sessionsDb.getSessionById('app-session')?.custom_name;
    };
    sessionsDb.createAppSession('app-session', 'copilot', workspace, 'Question 1');
    sessionsDb.assignProviderSessionId('app-session', ID);
    sessionsDb.updateSessionSyncedName('app-session', 'Generated by Codey', ID);
    assert.equal(await sync({ name: 'Summary by Copilot' }), 'Generated by Codey');
    assert.equal(await sync({ name: 'Named in the terminal', user_named: true }), 'Named in the terminal');
    sessionsDb.updateSessionCustomName('app-session', 'Named in Codey');
    assert.equal(await sync({ name: 'Named in the terminal again', user_named: true }), 'Named in Codey');
    assert.equal(sessionsDb.getSessionById(ID), null, 'it stays one session');
  });
});

test('activity in Copilot does not bring back a session archived after its last message', async () => {
  await withCopilotHome(async ({ writeSession }) => {
    const synchronizer = new CopilotSessionSynchronizer();
    const transcript = await writeSession(ID, conversation());
    await synchronizer.synchronizeFile(transcript);
    sessionsDb.updateSessionIsArchived(ID, true);
    const event = copilotEvents();
    await appendFile(transcript, copilotLines([{ ...event('session.shutdown', {}), timestamp: '2026-12-31T00:00:00.000Z' }]));
    await synchronizer.synchronizeFile(transcript);
    assert.ok(sessionsDb.getSessionById(ID)?.isArchived);
    await appendFile(transcript, copilotLines([{ ...event('user.message', { content: 'Back' }), timestamp: '2026-12-31T00:00:01.000Z' }]));
    await synchronizer.synchronizeFile(transcript);
    assert.ok(!sessionsDb.getSessionById(ID)?.isArchived);
  });
});

/** The row Copilot writes at the top of a fork's own part, after the copied one. */
const forkRow = (event: ReturnType<typeof copilotEvents>, end = '') => (
  event('session.info', { infoType: 'fork', message: `Forked from "Request (draft)" (${ID})${end} as "Request (draft) (fork)" (${FORK}).` })
);

test('a fork made in Copilot is listed under the conversation it came from', async () => {
  await withCopilotHome(async ({ writeSession }) => {
    const synchronizer = new CopilotSessionSynchronizer();
    await synchronizer.synchronizeFile(await writeSession(ID, conversation(2)));
    for (const end of ['', ' before event 123c5c8c-c80e-4dc7-a930-02d4d028d654']) {
      const event = copilotEvents();
      sessionsDb.deleteSessionById(FORK);
      await synchronizer.synchronizeFile(await writeSession(FORK, [...conversation(1, event), forkRow(event, end)]));
      assert.equal(sessionsDb.getSessionById(FORK)?.parent_session_id, ID);
    }
  });
});

test('history is paged from its end', async () => {
  await withCopilotHome(async ({ writeSession }) => {
    await writeSession(ID, conversation(3));
    const provider = new CopilotSessionsProvider();
    const contents = async (options: AnyRecord) => {
      const { messages, total, hasMore } = await provider.fetchHistory(ID, options);
      return [messages.map((row) => row.content), total, hasMore];
    };
    assert.deepEqual(await contents({ limit: 2 }), [['Question 3', 'Answer 3'], 6, true]);
    assert.deepEqual(await contents({ limit: 2, offset: 4 }), [['Question 1', 'Answer 1'], 6, false]);
    assert.deepEqual(await contents({ limit: null }), [['Question 1', 'Answer 1', 'Question 2', 'Answer 2', 'Question 3', 'Answer 3'], 6, false]);
    assert.deepEqual(await provider.fetchHistory(FORK), { messages: [], total: 0, hasMore: false, offset: 0, limit: 50 });
    assert.deepEqual((await provider.fetchHistory('../../etc/passwd')).messages, []);
  });
});

test('a prompt is edited by going back to just before it; other rows cannot be edited', async () => {
  await withCopilotHome(async ({ writeSession }) => {
    const events = conversation(2);
    await writeSession(ID, events);
    const provider = new CopilotSessionsProvider();
    const [first, second] = events.filter((event) => event.type === 'user.message');
    assert.deepEqual(await provider.resolveEditAnchor(ID, second.id), { found: true, resumeThroughId: events[events.indexOf(second) - 1].id });
    assert.deepEqual(await provider.resolveEditAnchor(ID, first.id), { found: true, resumeThroughId: null }, 'nothing is left before the first one');
    assert.deepEqual(await provider.resolveEditAnchor(ID, events[3].id), { found: false, resumeThroughId: null });
    assert.deepEqual(await provider.resolveEditAnchor(FORK, first.id), { found: false, resumeThroughId: null });
  });
});

test('rewinding cuts the conversation at the prompt being replaced, and never at a point that is gone', async () => {
  await withFakeCopilot(async ({ writeSession, copilot }) => {
    const events = conversation(2);
    await writeSession(ID, events);
    const provider = new CopilotSessionsProvider();
    const [first, second] = events.filter((event) => event.type === 'user.message');
    for (const prompt of [second, first]) {
      const { resumeThroughId } = await provider.resolveEditAnchor(ID, prompt.id);
      await provider.rewindSession(ID, resumeThroughId);
      assert.deepEqual(copilot.session.calls, [['truncate', prompt.id], ['disconnect', null]]);
      assert.equal(copilot.session.config.suppressResumeEvent, true, 'looking a session up is not continuing it');
    }
    await assert.rejects(provider.rewindSession(ID, 'gone'), { code: 'EDIT_ANCHOR_NOT_FOUND' });
    await writeSession(FORK, conversation(0));
    await assert.rejects(provider.rewindSession(FORK, null), { code: 'EDIT_ANCHOR_NOT_FOUND' });
    assert.equal(copilot.sessions.length, 2);
  });
});

test('deleting removes the conversation from Copilot too, also when nobody is signed in', async () => {
  await withFakeCopilot(async ({ writeSession, copilot, directory }) => {
    const provider = new CopilotSessionsProvider();
    await writeSession(ID, conversation());
    assert.equal(await provider.deletePersistedSession(ID), true);
    assert.deepEqual(copilot.deleted, [ID]);
    await assert.rejects(access(directory(ID)));
    assert.equal(await provider.deletePersistedSession(ID), false);

    copilot.onDelete = () => { throw new Error('Not signed in.'); };
    await writeSession(FORK, conversation());
    await mkdir(path.join(directory(FORK), 'files'));
    assert.equal(await provider.deletePersistedSession(FORK), true);
    await assert.rejects(access(copilotTranscriptPath(FORK)));
    await assert.rejects(provider.deletePersistedSession('..'), /Invalid Copilot session ID/);
  });
});

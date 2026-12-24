import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';
import express, { type NextFunction, type Request, type Response } from 'express';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import providerRouter from '@/modules/providers/provider.routes.js';
import { listUsageOwners } from '@/modules/providers/services/session-usage-owners.service.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import { AppError } from '@/shared/index.js';

/** A throwaway index, and a Codex home whose thread state holds `agents` (thread -> the thread that spawned it). */
async function withSessions(agents: Record<string, string>, run: (root: string) => Promise<void>): Promise<void> {
  const previous = { ...process.env };
  const root = await mkdtemp(path.join(os.tmpdir(), 'usage-owners-'));
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  process.env.CODEX_HOME = path.join(root, 'codex');
  process.env.CODEY_ANTIGRAVITY_HOME = path.join(root, 'antigravity');
  await mkdir(process.env.CODEX_HOME);
  await writeFile(process.env.DATABASE_PATH, '');
  const threads = new Database(path.join(process.env.CODEX_HOME, 'state_5.sqlite'));
  threads.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, source TEXT)');
  for (const [id, parent] of Object.entries(agents)) {
    threads.prepare('INSERT INTO threads VALUES (?, ?)').run(id, JSON.stringify({ subagent: { thread_spawn: { parent_thread_id: parent, depth: 1 } } }));
  }
  threads.prepare('INSERT INTO threads VALUES (?, ?)').run('thread-cli', 'cli');
  threads.close();
  closeConnection();
  await initializeDatabase();
  try {
    await run(root);
  } finally {
    closeConnection();
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
    await rm(root, { recursive: true, force: true });
  }
}

/** Each asked id's session, null for an id nothing is known of. */
async function ownersOf(...ids: string[]): Promise<Record<string, string | null>> {
  const owners = new Map((await listUsageOwners(ids)).map((owner) => [owner.id, owner.sessionId]));
  return Object.fromEntries(ids.map((id) => [id, owners.get(id) ?? null]));
}

test('a session made in Codey is found by the id its harness gave it, and one found on disk by its own', async () => {
  await withSessions({}, async (root) => {
    for (const provider of ['claude', 'codex', 'copilot', 'antigravity']) {
      sessionsDb.createAppSession(`app-${provider}`, provider, root, `A ${provider} chat`);
      sessionsDb.assignProviderSessionId(`app-${provider}`, `native-${provider}`);
      assert.deepEqual(await ownersOf(`native-${provider}`), { [`native-${provider}`]: `app-${provider}` });
    }
    sessionsDb.createSession('from-cli', 'claude', root, 'Started in a terminal', undefined, undefined, path.join(root, 'from-cli.jsonl'));
    sessionsDb.updateSessionIsArchived('app-claude', true);

    const owners = await listUsageOwners(['native-claude', 'from-cli', 'nobody']);
    assert.deepEqual(owners.map(({ createdAt, ...owner }) => owner), [
      { id: 'native-claude', sessionId: 'app-claude', title: 'A claude chat', projectPath: root },
      { id: 'from-cli', sessionId: 'from-cli', title: 'Started in a terminal', projectPath: root },
    ], 'archived sessions keep their usage, unknown ids are left out');
    assert.ok(owners.every((owner) => owner.createdAt && !Number.isNaN(Date.parse(owner.createdAt))));
  });
});

test('what a session ran on before it was cleared, edited or forked stays with the right session', async () => {
  await withSessions({}, async (root) => {
    sessionsDb.createAppSession('app-main', 'codex', root, 'Main');
    sessionsDb.assignProviderSessionId('app-main', 'native-1');
    assert.equal(sessionsDb.clearProviderSessionContext('app-main'), true);
    assert.deepEqual(await ownersOf('native-1'), { 'native-1': 'app-main' }, 'before the next turn starts');
    sessionsDb.assignProviderSessionId('app-main', 'native-2');
    sessionsDb.markProviderSessionSuperseded({ providerSessionId: 'native-2', provider: 'codex', sessionId: 'app-main', jsonlPath: null });
    sessionsDb.repointSessionToProviderSession('app-main', { providerSessionId: 'native-3', jsonlPath: path.join(root, '3.jsonl') });
    sessionsDb.createForkedSession({
      sessionId: 'app-fork', provider: 'codex', projectPath: root, customName: 'Fork', providerSessionId: 'native-fork',
      jsonlPath: path.join(root, 'fork.jsonl'), forkedFromSessionId: 'app-main', model: null, effort: null,
    });
    assert.deepEqual(await ownersOf('native-1', 'native-2', 'native-3', 'native-fork'), {
      'native-1': 'app-main', 'native-2': 'app-main', 'native-3': 'app-main', 'native-fork': 'app-fork',
    });
  });
});

test('a side chat counts for the session it was opened from, open or closed', async () => {
  await withSessions({}, async (root) => {
    for (const provider of ['claude', 'codex']) {
      sessionsDb.createAppSession(`app-${provider}`, provider, root, 'Main');
      sessionsDb.assignProviderSessionId(`app-${provider}`, `native-${provider}`);
      sessionsDb.createForkedSession({
        sessionId: `side-${provider}`, provider, projectPath: root, customName: 'Main (side chat)', providerSessionId: `native-side-${provider}`,
        jsonlPath: path.join(root, `side-${provider}.jsonl`), forkedFromSessionId: `app-${provider}`, model: null, effort: null, isEphemeral: true,
      });
      const expected = { [`native-side-${provider}`]: `app-${provider}` };
      assert.deepEqual(await ownersOf(`native-side-${provider}`), expected);
      assert.equal((await sessionsService.destroySideChatSession(`side-${provider}`)).destroyed, true);
      assert.equal(sessionsDb.getSessionById(`side-${provider}`), null);
      assert.deepEqual(await ownersOf(`native-side-${provider}`), expected);
    }
    sessionsDb.deleteSessionById('app-claude');
    assert.deepEqual(await ownersOf('native-side-claude'), { 'native-side-claude': null });
  });
});

test('the threads Codex runs its agents on count for the session that spawned them, however deep', async () => {
  await withSessions({ 'agent-1': 'native-codex', 'agent-2': 'agent-1', lost: 'gone', loop: 'loop' }, async (root) => {
    sessionsDb.createAppSession('app-codex', 'codex', root, 'Main');
    sessionsDb.assignProviderSessionId('app-codex', 'native-codex');
    assert.deepEqual(await ownersOf('agent-1', 'agent-2', 'lost', 'loop', 'thread-cli'), {
      'agent-1': 'app-codex', 'agent-2': 'app-codex', lost: null, loop: null, 'thread-cli': null,
    });
  });
});

test('POST /api/providers/sessions/usage-owners answers for up to 1000 ids', async () => {
  await withSessions({}, async (root) => {
    sessionsDb.createAppSession('app-claude', 'claude', root, 'Main');
    sessionsDb.assignProviderSessionId('app-claude', 'native-claude');
    const app = express().use(express.json()).use('/api/providers', providerRouter);
    app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
      res.status(error instanceof AppError ? error.statusCode : 500).json({ success: false });
    });
    const server = createServer(app).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const ask = (body: unknown) => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/providers/sessions/usage-owners`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    try {
      const ids = ['native-claude', ...Array.from({ length: 999 }, (_, index) => `id-${index}`)];
      const response = await ask({ ids });
      assert.equal(response.status, 200);
      const { data } = await response.json() as { data: { sessions: Array<{ id: string; sessionId: string }> } };
      assert.deepEqual(data.sessions.map((owner) => [owner.id, owner.sessionId]), [['native-claude', 'app-claude']]);
      for (const body of [{}, { ids: [] }, { ids: ['../x', 7] }, { ids: [...ids, 'one-more'] }]) assert.equal((await ask(body)).status, 400);
    } finally {
      await new Promise((resolve) => { server.close(resolve); });
    }
  });
});

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';
import express, { type NextFunction, type Request, type Response } from 'express';

import {
  closeConnection,
  getConnection,
  initializeDatabase,
  memoryArchiveDb,
  projectsDb,
  sessionsDb,
} from '@/modules/database/index.js';
import { AntigravityForkProvider } from '@/modules/providers/list/antigravity/antigravity-fork.provider.js';
import { antigravitySessionStore, AntigravitySessionSynchronizer } from '@/modules/providers/list/antigravity/antigravity-sessions.provider.js';
import { readAntigravityTokenUsage } from '@/modules/providers/list/antigravity/antigravity-usage.service.js';
import providerRouter from '@/modules/providers/provider.routes.js';
import { providerCapabilitiesService } from '@/modules/providers/services/provider-capabilities.service.js';
import {
  applyDiscoveredSessionParent,
  HOST_SESSION_LINEAGE_ENV_KEYS,
  stripHostSessionLineageEnv,
} from '@/modules/providers/services/session-lineage.service.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';
import { AppError } from '@/shared/index.js';

async function withIsolatedDb<T>(run: (tempDir: string) => Promise<T>): Promise<T> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const previousMemoryCacheRoot = process.env.CODEY_MEMORY_CACHE_ROOT;
  const previousAntigravityHome = process.env.CODEY_ANTIGRAVITY_HOME;
  const previousAntigravityDesktopHome = process.env.CODEY_ANTIGRAVITY_DESKTOP_HOME;
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'session-hierarchy-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDir, 'auth.db');
  process.env.CODEY_MEMORY_CACHE_ROOT = path.join(tempDir, 'memory-cache');
  process.env.CODEY_ANTIGRAVITY_HOME = path.join(tempDir, 'antigravity-home');
  process.env.CODEY_ANTIGRAVITY_DESKTOP_HOME = path.join(tempDir, 'antigravity-desktop');
  await writeFile(process.env.DATABASE_PATH, '');
  await initializeDatabase();

  try {
    return await run(tempDir);
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabasePath;
    if (previousMemoryCacheRoot === undefined) delete process.env.CODEY_MEMORY_CACHE_ROOT;
    else process.env.CODEY_MEMORY_CACHE_ROOT = previousMemoryCacheRoot;
    if (previousAntigravityHome === undefined) delete process.env.CODEY_ANTIGRAVITY_HOME;
    else process.env.CODEY_ANTIGRAVITY_HOME = previousAntigravityHome;
    if (previousAntigravityDesktopHome === undefined) delete process.env.CODEY_ANTIGRAVITY_DESKTOP_HOME;
    else process.env.CODEY_ANTIGRAVITY_DESKTOP_HOME = previousAntigravityDesktopHome;
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function withProviderHttpServer(
  run: (baseUrl: string, workspacePath: string) => Promise<void>,
): Promise<void> {
  await withIsolatedDb(async (tempDir) => {
    const app = express().use(express.json()).use('/api/providers', providerRouter);
    app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
      if (error instanceof AppError) {
        res.status(error.statusCode).json({
          success: false,
          error: { code: error.code, message: error.message },
        });
        return;
      }
      res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR' } });
    });
    const server = createServer(app).listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address() as AddressInfo;
      await run(`http://127.0.0.1:${address.port}`, path.join(tempDir, 'workspace'));
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
}

test('database migration backfills parent_session_id from forked_from_session_id and defaults parent_detached to 0', { concurrency: false }, async () => {
  await withIsolatedDb(async () => {
    const db = getConnection();
    projectsDb.createProjectPath('/tmp/proj');
    db.exec(`
      DROP INDEX IF EXISTS idx_sessions_parent_session_id;
      ALTER TABLE sessions DROP COLUMN parent_session_id;
      ALTER TABLE sessions DROP COLUMN parent_detached;
      INSERT INTO sessions (session_id, provider_session_id, provider, project_path, forked_from_session_id)
      VALUES
        ('parent-app', 'parent-native', 'claude', '/tmp/proj', NULL),
        ('child-from-app', 'child-native-1', 'claude', '/tmp/proj', 'parent-app'),
        ('child-from-native', 'child-native-2', 'codex', '/tmp/proj', 'parent-native'),
        ('self-bad', 'self-bad', 'claude', '/tmp/proj', 'self-bad');
    `);

    await initializeDatabase();

    const rows = db.prepare('SELECT session_id, parent_session_id, parent_detached FROM sessions ORDER BY session_id').all() as Array<{
      session_id: string;
      parent_session_id: string | null;
      parent_detached: number;
    }>;
    const byId = new Map(rows.map((row) => [row.session_id, row]));
    assert.equal(byId.get('parent-app')?.parent_session_id, null);
    assert.equal(byId.get('child-from-app')?.parent_session_id, 'parent-app');
    assert.equal(byId.get('child-from-app')?.parent_detached, 0);
    assert.equal(byId.get('child-from-native')?.parent_session_id, 'parent-app');
    assert.equal(byId.get('self-bad')?.parent_session_id, null);
  });
});

test('setSessionParentIfUnset rejects self-links and cycles, resolves canonical app ids, and respects permanent detach', { concurrency: false }, async () => {
  await withIsolatedDb(async () => {
    sessionsDb.createSession('app-parent', 'codex', '/tmp/p', 'Parent', '2026-10-01T01:00:00.000Z', '2026-10-01T01:00:00.000Z');
    sessionsDb.assignProviderSessionId('app-parent', 'native-parent');
    sessionsDb.createSession('app-child', 'codex', '/tmp/p', 'Child', '2026-10-01T02:00:00.000Z', '2026-10-01T02:00:00.000Z');
    sessionsDb.createSession('app-grand', 'codex', '/tmp/p', 'Grandchild', '2026-10-01T03:00:00.000Z', '2026-10-01T03:00:00.000Z');

    // Canonical resolution converts native-parent -> app-parent.
    assert.equal(sessionsDb.setSessionParentIfUnset('app-child', 'native-parent'), true);
    assert.equal(sessionsDb.getSessionById('app-child')?.parent_session_id, 'app-parent');

    // Grandchild attaches to child.
    assert.equal(sessionsDb.setSessionParentIfUnset('app-grand', 'app-child'), true);

    // Self-parent and ancestor-to-descendant cycle are rejected.
    assert.equal(sessionsDb.setSessionParentIfUnset('app-parent', 'app-parent'), false);
    assert.equal(sessionsDb.setSessionParentIfUnset('app-parent', 'app-grand'), false);
    assert.equal(sessionsDb.getSessionById('app-parent')?.parent_session_id, null);

    // Detaching clears parent_session_id and permanently marks parent_detached = 1.
    assert.equal(sessionsDb.detachSession('app-child'), true);
    const detached = sessionsDb.getSessionById('app-child');
    assert.equal(detached?.parent_session_id, null);
    assert.equal(detached?.parent_detached, 1);

    // Future sync attempts must NEVER re-attach a detached child.
    assert.equal(sessionsDb.setSessionParentIfUnset('app-child', 'app-parent'), false);
    assert.equal(sessionsDb.setSessionParentIfUnset('app-child', 'native-parent'), false);
    assert.equal(sessionsDb.getSessionById('app-child')?.parent_session_id, null);
  });
});

test('getSessionsByProjectPathPage orders roots strictly by parent recency and expands full subtrees per page', { concurrency: false }, async () => {
  await withIsolatedDb(async () => {
    const projectPath = '/tmp/tree-ordering';
    projectsDb.createProjectPath(projectPath);

    // Older root has a brand-new child & grandchild; newer root has no children.
    sessionsDb.createSession('root-old', 'claude', projectPath, 'Old root', '2026-10-01T01:00:00.000Z', '2026-10-01T01:00:00.000Z');
    sessionsDb.createSession('root-new', 'claude', projectPath, 'New root', '2026-10-01T05:00:00.000Z', '2026-10-01T05:00:00.000Z');
    sessionsDb.createSession('child-of-old', 'claude', projectPath, 'Fresh child', '2026-10-01T09:00:00.000Z', '2026-10-01T09:00:00.000Z');
    sessionsDb.setSessionParentIfUnset('child-of-old', 'root-old');
    sessionsDb.createSession('grand-of-old', 'claude', projectPath, 'Fresh grand', '2026-10-01T10:00:00.000Z', '2026-10-01T10:00:00.000Z');
    sessionsDb.setSessionParentIfUnset('grand-of-old', 'child-of-old');
    sessionsDb.createSession('child-of-new', 'claude', projectPath, 'New root child', '2026-10-01T06:00:00.000Z', '2026-10-01T06:00:00.000Z');
    sessionsDb.setSessionParentIfUnset('child-of-new', 'root-new');

    const full = sessionsDb.getSessionsByProjectPathPage(projectPath, 10, 0);
    assert.deepEqual(
      full.map((row) => row.session_id),
      ['root-new', 'child-of-new', 'root-old', 'child-of-old', 'grand-of-old'],
    );
    assert.equal(sessionsDb.countSessionsByProjectPath(projectPath), 5);

    // Page 1 with limit 1 returns root-new AND its child without cutting off the subtree.
    const page1 = sessionsDb.getSessionsByProjectPathPage(projectPath, 1, 0);
    assert.deepEqual(page1.map((row) => row.session_id), ['root-new', 'child-of-new']);

    // Page 2 with offset = page1.length returns root-old and BOTH descendants.
    const page2 = sessionsDb.getSessionsByProjectPathPage(projectPath, 1, page1.length);
    assert.deepEqual(page2.map((row) => row.session_id), ['root-old', 'child-of-old', 'grand-of-old']);
  });
});

test('assignProviderSessionId repoints child sessions and clears accidental self-parenting', { concurrency: false }, async () => {
  await withIsolatedDb(async () => {
    sessionsDb.createAppSession('app-root', 'claude', '/tmp/repoint', 'Root');
    sessionsDb.createSession('native-root', 'claude', '/tmp/repoint', 'Native root');
    sessionsDb.createSession('child-1', 'claude', '/tmp/repoint', 'Child');
    assert.equal(sessionsDb.setSessionParentIfUnset('child-1', 'native-root'), true);

    sessionsDb.assignProviderSessionId('app-root', 'native-root');
    assert.equal(sessionsDb.getSessionById('native-root'), null);
    assert.equal(sessionsDb.getSessionById('child-1')?.parent_session_id, 'app-root');
    assert.equal(sessionsDb.getSessionById('app-root')?.parent_session_id, null);

    // Accidental self-parenting when app row had parent_session_id pointing to its own future native id.
    sessionsDb.createAppSession('app-self', 'claude', '/tmp/repoint', 'Self', 'native-self');
    assert.equal(sessionsDb.getSessionById('app-self')?.parent_session_id, 'native-self');
    sessionsDb.assignProviderSessionId('app-self', 'native-self');
    assert.equal(sessionsDb.getSessionById('app-self')?.parent_session_id, null);
  });
});

test('HTTP routes cascade-archive descendants with skipMemory, block when a child is busy, and support /detach', { concurrency: false }, async () => {
  await withProviderHttpServer(async (baseUrl, workspacePath) => {
    sessionsDb.createSession('p-root', 'codex', workspacePath, 'Root');
    sessionsDb.createSession('p-child', 'codex', workspacePath, 'Child');
    sessionsDb.setSessionParentIfUnset('p-child', 'p-root');
    sessionsDb.createSession('p-grand', 'codex', workspacePath, 'Grandchild');
    sessionsDb.setSessionParentIfUnset('p-grand', 'p-child');
    sessionsDb.createSession('p-detached', 'codex', workspacePath, 'Detached');
    sessionsDb.setSessionParentIfUnset('p-detached', 'p-root');

    // Detach one child via HTTP route first.
    const detachRes = await fetch(`${baseUrl}/api/providers/sessions/p-detached/detach`, { method: 'POST' });
    assert.equal(detachRes.status, 200);
    const detachBody = await detachRes.json() as { data: { sessionId: string; parentSessionId: null } };
    assert.deepEqual(detachBody.data, { sessionId: 'p-detached', parentSessionId: null });
    assert.equal(sessionsDb.getSessionById('p-detached')?.parent_detached, 1);

    // 404 on missing session.
    const missingDetach = await fetch(`${baseUrl}/api/providers/sessions/does-not-exist/detach`, { method: 'POST' });
    assert.equal(missingDetach.status, 404);

    // Simulate active child run -> parent archive must fail 409 SESSION_BUSY and archive nothing.
    chatRunRegistry.startRun({
      appSessionId: 'p-grand',
      provider: 'codex',
      providerSessionId: null,
      connection: null,
      userId: null,
    });
    try {
      const busyRes = await fetch(`${baseUrl}/api/providers/sessions/p-root`, { method: 'DELETE' });
      assert.equal(busyRes.status, 409);
      const busyBody = await busyRes.json() as { error: { code: string } };
      assert.equal(busyBody.error.code, 'SESSION_BUSY');
      assert.equal(sessionsDb.getSessionById('p-root')?.isArchived, 0);
      assert.equal(sessionsDb.getSessionById('p-child')?.isArchived, 0);
      assert.equal(sessionsDb.getSessionById('p-grand')?.isArchived, 0);
    } finally {
      chatRunRegistry.clearAll();
    }

    // Archive without memory cascades to p-root, p-child, p-grand, leaving p-detached active.
    const archiveRes = await fetch(`${baseUrl}/api/providers/sessions/p-root/archive-without-memory`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(archiveRes.status, 200);
    const archiveBody = await archiveRes.json() as { data: { archivedSessionIds: string[]; memorySkipped: boolean } };
    assert.deepEqual(archiveBody.data.archivedSessionIds, ['p-root', 'p-child', 'p-grand']);
    assert.equal(archiveBody.data.memorySkipped, true);

    for (const id of ['p-root', 'p-child', 'p-grand']) {
      assert.equal(sessionsDb.getSessionById(id)?.isArchived, 1);
      assert.equal(memoryArchiveDb.get(id)?.skip_memory, 1);
    }
    assert.equal(sessionsDb.getSessionById('p-detached')?.isArchived, 0);
  });
});

test('stripHostSessionLineageEnv and applyDiscoveredSessionParent wire hook lineage while respecting detach', { concurrency: false }, async () => {
  await withIsolatedDb(async (tempDir) => {
    const cleaned = stripHostSessionLineageEnv({
      PATH: '/usr/bin',
      CODEY_SESSION_ID: 'outer-1',
      CLAUDE_CODE_SESSION_ID: 'outer-claude',
      CODEX_THREAD_ID: 'outer-codex',
      CODEY_ANTIGRAVITY_SESSION_ID: 'outer-ag',
      COPILOT_AGENT_SESSION_ID: 'outer-copilot',
      KEEP_ME: 'ok',
    });
    assert.equal(HOST_SESSION_LINEAGE_ENV_KEYS.includes('COPILOT_AGENT_SESSION_ID'), true);
    for (const key of HOST_SESSION_LINEAGE_ENV_KEYS) {
      assert.equal(cleaned[key], undefined);
    }
    assert.equal(cleaned.KEEP_ME, 'ok');

    const cacheRoot = path.join(tempDir, 'memory-cache');
    await mkdir(path.join(cacheRoot, 'lineage'), { recursive: true });
    sessionsDb.createSession('host-parent', 'antigravity', '/tmp/hook-proj', 'Host parent');
    sessionsDb.createSession('spawned-codex', 'codex', '/tmp/hook-proj', 'Spawned child');

    await writeFile(
      path.join(cacheRoot, 'lineage', 'codex-native-child-99.json'),
      JSON.stringify({
        provider: 'codex',
        childSessionId: 'native-child-99',
        parentSessionId: 'host-parent',
        createdAt: Date.now(),
      }),
    );

    const attached = await applyDiscoveredSessionParent('spawned-codex', 'codex', 'native-child-99', null, { root: cacheRoot });
    assert.equal(attached, true);
    assert.equal(sessionsDb.getSessionById('spawned-codex')?.parent_session_id, 'host-parent');

    // Once detached, hook lineage re-discovery must never re-attach.
    sessionsService.detachSessionById('spawned-codex');
    const reattached = await applyDiscoveredSessionParent('spawned-codex', 'codex', 'native-child-99', null, { root: cacheRoot });
    assert.equal(reattached, false);
    assert.equal(sessionsDb.getSessionById('spawned-codex')?.parent_session_id, null);
  });
});

test('AntigravityForkProvider clones WAL SQLite trajectories, preserves sdkConversationId across chained forks, and supports usage & sync', { concurrency: false }, async () => {
  await withIsolatedDb(async (tempDir) => {
    assert.equal(providerCapabilitiesService.getProviderCapabilities('antigravity').supportsSessionForking, true);

    const workspacePath = path.join(tempDir, 'ag-workspace');
    await mkdir(workspacePath, { recursive: true });

    const parentNativeId = '11111111-1111-4111-8111-111111111111';
    const parentDir = antigravitySessionStore.directory(parentNativeId);
    const parentTrajDir = path.join(parentDir, 'sdk', 'trajectories');
    const parentBrainDir = path.join(parentDir, 'sdk', 'app', 'brain', parentNativeId, '.system_generated', 'logs');
    await mkdir(parentTrajDir, { recursive: true });
    await mkdir(parentBrainDir, { recursive: true });

    // Create a WAL-mode SQLite trajectory database with uncheckpointed WAL frames!
    const parentDbPath = path.join(parentTrajDir, `${parentNativeId}.db`);
    const parentDb = new Database(parentDbPath);
    parentDb.pragma('journal_mode = WAL');
    parentDb.pragma('wal_autocheckpoint = 0');
    parentDb.exec('CREATE TABLE steps (id INTEGER PRIMARY KEY, text TEXT)');
    parentDb.prepare('INSERT INTO steps (id, text) VALUES (?, ?)').run(1, 'from-parent-main');
    parentDb.prepare('INSERT INTO steps (id, text) VALUES (?, ?)').run(2, 'from-parent-wal');

    // Write brain artifact, transcript, and metadata.
    await writeFile(path.join(parentBrainDir, 'note.txt'), 'artifact-v1');
    await writeFile(
      antigravitySessionStore.transcript(parentNativeId),
      `${JSON.stringify({ id: 'm1', provider: 'antigravity', kind: 'user', text: 'hello' })}\n`,
    );
    await writeFile(
      path.join(parentDir, 'metadata.json'),
      JSON.stringify({
        id: parentNativeId,
        projectPath: workspacePath,
        title: 'Parent AG',
        createdAt: '2026-10-01T00:00:00.000Z',
        model: 'gemini-2.5-pro',
      }),
    );

    // Also create a usage log file keyed by sdkConversationId under sdk/app/brain/<id>/.system_generated/logs/
    const forkProvider = new AntigravityForkProvider();

    // Non-anchorable synthetic messages (and DBs without trajectory step schema)
    // must be rejected cleanly with 409 FORK_ANCHOR_UNSUPPORTED.
    await assert.rejects(
      () => forkProvider.forkSession({
        providerSessionId: parentNativeId,
        jsonlPath: antigravitySessionStore.transcript(parentNativeId),
        projectPath: workspacePath,
        upToAnchorId: 'm1',
      }),
      (error: unknown) => error instanceof AppError && error.code === 'FORK_ANCHOR_UNSUPPORTED' && error.statusCode === 409,
    );

    // Fork #1 while parent DB is STILL open with uncheckpointed WAL rows!
    const fork1 = await forkProvider.forkSession({
      providerSessionId: parentNativeId,
      jsonlPath: antigravitySessionStore.transcript(parentNativeId),
      projectPath: workspacePath,
      title: 'Forked AG',
    });
    parentDb.close();

    const fork1Dir = antigravitySessionStore.directory(fork1.providerSessionId);
    const fork1Meta = await antigravitySessionStore.read(fork1.providerSessionId);
    assert.equal(fork1Meta?.id, fork1.providerSessionId);
    assert.equal(fork1Meta?.sdkConversationId, parentNativeId);
    assert.equal(fork1Meta?.forkedFromNativeId, parentNativeId);
    assert.equal(fork1Meta?.title, 'Forked AG');

    // Verify zero stale WAL/SHM sidecars in fork1 trajectories directory.
    const fork1TrajFiles = await readdir(path.join(fork1Dir, 'sdk', 'trajectories'));
    assert.deepEqual(fork1TrajFiles, [`${parentNativeId}.db`]);

    // Verify fork1 DB contains BOTH rows (including uncheckpointed WAL row) and diverges cleanly from parent.
    const fork1DbPath = path.join(fork1Dir, 'sdk', 'trajectories', `${parentNativeId}.db`);
    const fork1Db = new Database(fork1DbPath);
    const fork1Rows = fork1Db.prepare('SELECT id, text FROM steps ORDER BY id').all();
    assert.deepEqual(fork1Rows, [
      { id: 1, text: 'from-parent-main' },
      { id: 2, text: 'from-parent-wal' },
    ]);
    fork1Db.prepare('INSERT INTO steps (id, text) VALUES (?, ?)').run(3, 'only-in-fork-1');
    fork1Db.close();

    const parentVerifyDb = new Database(parentDbPath, { readonly: true });
    const parentVerifyRows = parentVerifyDb.prepare('SELECT id, text FROM steps ORDER BY id').all();
    parentVerifyDb.close();
    assert.equal(parentVerifyRows.length, 2, 'mutating forked trajectory DB must never mutate parent DB');

    // Verify brain artifact cloned cleanly.
    const clonedArtifact = await readFile(
      path.join(fork1Dir, 'sdk', 'app', 'brain', parentNativeId, '.system_generated', 'logs', 'note.txt'),
      'utf8',
    );
    assert.equal(clonedArtifact, 'artifact-v1');

    // Fork #2 (fork of a fork!) must keep original sdkConversationId while setting forkedFromNativeId = fork1.
    const fork2 = await forkProvider.forkSession({
      providerSessionId: fork1.providerSessionId,
      jsonlPath: fork1.jsonlPath,
      projectPath: workspacePath,
      title: 'Grandchild AG',
    });
    const fork2Meta = await antigravitySessionStore.read(fork2.providerSessionId);
    assert.equal(fork2Meta?.sdkConversationId, parentNativeId);
    assert.equal(fork2Meta?.forkedFromNativeId, fork1.providerSessionId);

    // Synchronizer discovers parent -> fork1 -> fork2 hierarchy automatically, and respects detach on re-sync!
    const sync = new AntigravitySessionSynchronizer();
    await sync.synchronize();
    assert.equal(sessionsDb.getSessionById(fork1.providerSessionId)?.parent_session_id, parentNativeId);
    assert.equal(sessionsDb.getSessionById(fork2.providerSessionId)?.parent_session_id, fork1.providerSessionId);

    // Detach fork1, re-sync, verify fork1 stays detached!
    sessionsDb.detachSession(fork1.providerSessionId);
    await sync.synchronize();
    assert.equal(sessionsDb.getSessionById(fork1.providerSessionId)?.parent_session_id, null);
    assert.equal(sessionsDb.getSessionById(fork1.providerSessionId)?.parent_detached, 1);

    // Usage lookup on fork1 reads metadata.json sdkConversationId gracefully without throwing.
    const usage = await readAntigravityTokenUsage(fork1.providerSessionId, fork1.jsonlPath);
    assert.equal(typeof usage.contextUsageAvailable, 'boolean');

    // Verify DB consistency (no dangling self-links).
    const selfCount = (getConnection().prepare('SELECT COUNT(*) as c FROM sessions WHERE parent_session_id = session_id').get() as { c: number }).c;
    assert.equal(selfCount, 0);
  });
});

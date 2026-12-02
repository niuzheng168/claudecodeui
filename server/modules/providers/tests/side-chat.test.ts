import assert from 'node:assert/strict';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express, { type NextFunction, type Request, type Response } from 'express';

import {
  activityChangesDb,
  closeConnection,
  getConnection,
  initializeDatabase,
  memoryArchiveDb,
  projectsDb,
  sessionDraftsDb,
  sessionsDb,
} from '@/modules/database/index.js';
import { antigravitySessionStore } from '@/modules/providers/list/antigravity/antigravity-sessions.provider.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import providerRouter from '@/modules/providers/provider.routes.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import { broadcastSessionUpserted, connectedClients, WS_OPEN_STATE } from '@/modules/websocket/index.js';
import { AppError } from '@/shared/index.js';

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function withIsolatedDb<T>(run: (tempDir: string) => Promise<T>): Promise<T> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const previousMemoryCacheRoot = process.env.CODEY_MEMORY_CACHE_ROOT;
  const previousAntigravityHome = process.env.CODEY_ANTIGRAVITY_HOME;
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'side-chat-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDir, 'auth.db');
  process.env.CODEY_MEMORY_CACHE_ROOT = path.join(tempDir, 'memory-cache');
  process.env.CODEY_ANTIGRAVITY_HOME = path.join(tempDir, 'antigravity-home');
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
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function withProviderHttpServer(
  run: (baseUrl: string, tempDir: string) => Promise<void>,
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
      await run(`http://127.0.0.1:${address.port}`, tempDir);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
}

test('ephemeral side-chat sessions are hidden from all listings, counts, archives, broadcasts, activity changes, and memory triggers', { concurrency: false }, async () => {
  await withIsolatedDb(async (tempDir) => {
    const projectPath = path.join(tempDir, 'workspace');
    await mkdir(projectPath, { recursive: true });
    projectsDb.createProjectPath(projectPath);

    activityChangesDb.initialize();
    memoryArchiveDb.initialize();

    sessionsDb.createSession('main-1', 'claude', projectPath, 'Main chat', '2026-10-01T01:00:00.000Z', '2026-10-01T01:00:00.000Z', path.join(tempDir, 'main-1.jsonl'));
    sessionsDb.createForkedSession({
      sessionId: 'side-1',
      provider: 'claude',
      projectPath,
      customName: 'Main chat (side chat)',
      providerSessionId: 'native-side-1',
      jsonlPath: path.join(tempDir, 'native-side-1.jsonl'),
      forkedFromSessionId: 'main-1',
      model: 'claude-sonnet-4-5',
      effort: 'medium',
      isEphemeral: true,
    });

    // Hidden from every user-facing query.
    assert.deepEqual(sessionsDb.getAllSessions().map((r) => r.session_id), ['main-1']);
    assert.deepEqual(sessionsDb.getSessionsByProjectPath(projectPath).map((r) => r.session_id), ['main-1']);
    assert.deepEqual(sessionsDb.getSessionsByProjectPathIncludingArchived(projectPath).map((r) => r.session_id), ['main-1']);
    assert.deepEqual(sessionsDb.getSessionsByProjectPathPage(projectPath, 20, 0).map((r) => r.session_id), ['main-1']);
    assert.equal(sessionsDb.countSessionsByProjectPath(projectPath), 1);
    assert.deepEqual(sessionsDb.getRecentSessionsPage(20, 0).sessions.map((r) => r.session_id), ['main-1']);
    assert.equal(sessionsDb.getRecentSessionsPage(20, 0).total, 1);
    assert.deepEqual(sessionsDb.getDescendantSessionIds('main-1', { activeOnly: true }), []);
    assert.deepEqual(sessionsDb.getEphemeralSessions().map((r) => r.session_id), ['side-1']);

    // Never broadcast to sidebar clients.
    const broadcasted: string[] = [];
    const fakeClient = {
      readyState: WS_OPEN_STATE,
      send: (payload: string) => {
        broadcasted.push(payload);
      },
    };
    connectedClients.add(fakeClient);
    try {
      await broadcastSessionUpserted('side-1');
      await broadcastSessionUpserted('native-side-1');
      assert.deepEqual(broadcasted, []);
    } finally {
      connectedClients.delete(fakeClient);
    }

    // Archiving / deleting an ephemeral row does not leak into Portal outboxes or project memory.
    sessionsDb.updateSessionIsArchived('side-1', true);
    assert.deepEqual(sessionsDb.getArchivedSessions(), []);
    assert.equal(memoryArchiveDb.get('side-1'), undefined);
    assert.equal(activityChangesDb.pending(20).some((change) => change.sessionId === 'side-1'), false);

    sessionsDb.deleteSessionById('side-1');
    assert.equal(activityChangesDb.pending(20).some((change) => change.sessionId === 'side-1'), false);
  });
});

test('POST /api/providers/sessions/:id/side-chat and DELETE /api/providers/side-chats/:id fork and burn Antigravity side chats cleanly', { concurrency: false }, async () => {
  await withProviderHttpServer(async (baseUrl, tempDir) => {
    const projectPath = path.join(tempDir, 'workspace');
    await mkdir(projectPath, { recursive: true });
    projectsDb.createProjectPath(projectPath);

    const sourceNativeId = '11111111-1111-4111-8111-111111111111';
    await antigravitySessionStore.create({
      id: sourceNativeId,
      projectPath,
      title: 'Main Antigravity Chat',
      createdAt: '2026-10-01T01:00:00.000Z',
      model: 'gemini-3-pro',
    });
    await antigravitySessionStore.append(sourceNativeId, {
      id: 'msg-1',
      sessionId: sourceNativeId,
      provider: 'antigravity',
      kind: 'text',
      role: 'user',
      content: 'Explain the scheduler architecture',
      timestamp: '2026-10-01T01:00:01.000Z',
    });
    await antigravitySessionStore.append(sourceNativeId, {
      id: 'msg-2',
      sessionId: sourceNativeId,
      provider: 'antigravity',
      kind: 'text',
      role: 'assistant',
      content: 'The scheduler polls due jobs every 10s.',
      timestamp: '2026-10-01T01:00:02.000Z',
    });

    sessionsDb.createSession(
      sourceNativeId,
      'antigravity',
      projectPath,
      'Main Antigravity Chat',
      '2026-10-01T01:00:00.000Z',
      '2026-10-01T01:00:02.000Z',
      antigravitySessionStore.transcript(sourceNativeId),
    );
    sessionsDb.setSessionModel(sourceNativeId, 'gemini-3-pro');
    sessionsDb.setSessionEffort(sourceNativeId, 'high');

    // Create side chat via HTTP route.
    const createRes = await fetch(`${baseUrl}/api/providers/sessions/${sourceNativeId}/side-chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as {
      success: boolean;
      data: {
        sessionId: string;
        provider: string;
        ephemeral: boolean;
        inheritedMessageCount: number;
        lastInheritedMessageId: string | null;
      };
    };
    assert.equal(created.success, true);
    assert.equal(created.data.provider, 'antigravity');
    assert.equal(created.data.ephemeral, true);
    assert.equal(created.data.inheritedMessageCount, 2);
    assert.equal(created.data.lastInheritedMessageId, 'msg-2');

    const sideRow = sessionsDb.getSessionById(created.data.sessionId);
    assert.ok(sideRow);
    assert.equal(sideRow.is_ephemeral, 1);
    assert.equal(sideRow.model, 'gemini-3-pro');
    assert.equal(sideRow.effort, 'high');
    assert.ok(sideRow.provider_session_id);
    const sideDir = antigravitySessionStore.directory(sideRow.provider_session_id);
    assert.equal(await pathExists(sideDir), true);

    // Side chat is hidden from project listings while active.
    assert.deepEqual(sessionsDb.getAllSessions().map((r) => r.session_id), [sourceNativeId]);

    // Refuses nesting a side chat inside a side chat.
    const nestRes = await fetch(`${baseUrl}/api/providers/sessions/${created.data.sessionId}/side-chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(nestRes.status, 409);

    // Refuses destroying a normal session through the side-chat burn route.
    const unsafeDeleteRes = await fetch(`${baseUrl}/api/providers/side-chats/${sourceNativeId}`, {
      method: 'DELETE',
    });
    assert.equal(unsafeDeleteRes.status, 400);
    assert.ok(sessionsDb.getSessionById(sourceNativeId));

    // Burn the side chat: removes DB row and Antigravity disk directory.
    const destroyRes = await fetch(`${baseUrl}/api/providers/side-chats/${created.data.sessionId}`, {
      method: 'DELETE',
    });
    assert.equal(destroyRes.status, 200);
    const destroyed = (await destroyRes.json()) as {
      success: boolean;
      data: { destroyed: boolean; deletedFromDisk: boolean };
    };
    assert.equal(destroyed.data.destroyed, true);
    assert.equal(destroyed.data.deletedFromDisk, true);
    assert.equal(sessionsDb.getSessionById(created.data.sessionId), null);
    assert.equal(await pathExists(sideDir), false);

    // Main session remains completely intact.
    assert.ok(sessionsDb.getSessionById(sourceNativeId));
    assert.equal(await pathExists(antigravitySessionStore.directory(sourceNativeId)), true);

    // Destroying an already-burned side chat is idempotent.
    const secondDestroyRes = await fetch(`${baseUrl}/api/providers/side-chats/${created.data.sessionId}`, {
      method: 'DELETE',
    });
    assert.equal(secondDestroyRes.status, 200);
    const secondDestroyed = (await secondDestroyRes.json()) as { data: { destroyed: boolean } };
    assert.equal(secondDestroyed.data.destroyed, false);
  });
});

test('cleanupOrphanedEphemeralSessions purges idle ephemeral rows, transcripts, drafts, and marks Codex rows superseded', { concurrency: false }, async () => {
  await withIsolatedDb(async (tempDir) => {
    const projectPath = path.join(tempDir, 'workspace');
    await mkdir(projectPath, { recursive: true });
    projectsDb.createProjectPath(projectPath);

    // Create a user so session_drafts FK is satisfied.
    const db = getConnection();
    db.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)').run('tester', 'hash');
    const user = db.prepare('SELECT id FROM users WHERE username = ?').get('tester') as { id: number };

    const claudeFile = path.join(tempDir, 'claude-ephemeral.jsonl');
    const codexFile = path.join(tempDir, 'codex-ephemeral.jsonl');
    await writeFile(claudeFile, '{"type":"user"}\n');
    await writeFile(codexFile, '{"type":"session_meta"}\n');

    sessionsDb.createSession('main-session', 'claude', projectPath, 'Main', undefined, undefined, path.join(tempDir, 'main.jsonl'));
    sessionsDb.createForkedSession({
      sessionId: 'ephemeral-claude',
      provider: 'claude',
      projectPath,
      customName: 'Claude side',
      providerSessionId: 'native-ephemeral-claude',
      jsonlPath: claudeFile,
      forkedFromSessionId: 'main-session',
      model: null,
      effort: null,
      isEphemeral: true,
    });
    sessionsDb.createForkedSession({
      sessionId: 'ephemeral-codex',
      provider: 'codex',
      projectPath,
      customName: 'Codex side',
      providerSessionId: 'native-ephemeral-codex',
      jsonlPath: codexFile,
      forkedFromSessionId: 'main-session',
      model: null,
      effort: null,
      isEphemeral: true,
    });
    sessionDraftsDb.saveDraft(user.id, 'ephemeral-claude', { text: 'unsent note' });

    // Stub abort so unit tests never try to reach an external runtime.
    const claudeProvider = providerRegistry.resolveProvider('claude');
    const originalAbort = claudeProvider.runtime.abort;
    const abortedIds: string[] = [];
    claudeProvider.runtime.abort = async (id: string) => {
      abortedIds.push(id);
      return false;
    };

    try {
      const cleaned = await sessionsService.cleanupOrphanedEphemeralSessions();
      assert.equal(cleaned, 2);
      assert.equal(sessionsDb.getSessionById('ephemeral-claude'), null);
      assert.equal(sessionsDb.getSessionById('ephemeral-codex'), null);
      assert.ok(sessionsDb.getSessionById('main-session'));
      assert.equal(await pathExists(claudeFile), false);
      assert.equal(await pathExists(codexFile), false);
      assert.equal(sessionDraftsDb.getDrafts(user.id).some((d) => d.scope === 'ephemeral-claude'), false);
      assert.equal(sessionsDb.isProviderSessionSuperseded('native-ephemeral-codex', 'codex'), true);
      assert.ok(abortedIds.includes('native-ephemeral-claude'));
    } finally {
      claudeProvider.runtime.abort = originalAbort;
    }
  });
});

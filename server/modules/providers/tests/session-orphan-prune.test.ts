import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';

// Each provider synchronizer resolves `os.homedir()` when the registry module is
// first imported, so HOME has to point at an empty fixture home *before* that
// import runs. Otherwise the sync pass walks the developer's real ~/.claude.
const fixtureHome = await mkdtemp(path.join(os.tmpdir(), 'session-prune-home-'));
const previousHome = process.env.HOME;
const previousUserProfile = process.env.USERPROFILE;
const previousCopilotHome = process.env.COPILOT_HOME;
process.env.HOME = fixtureHome;
process.env.USERPROFILE = fixtureHome;
process.env.COPILOT_HOME = path.join(fixtureHome, '.copilot');

const { sessionSynchronizerService } = await import(
  '@/modules/providers/services/session-synchronizer.service.js'
);

process.on('exit', () => {
  if (previousHome === undefined) {
    delete process.env.HOME;
  } else {
    process.env.HOME = previousHome;
  }
  if (previousUserProfile === undefined) {
    delete process.env.USERPROFILE;
  } else {
    process.env.USERPROFILE = previousUserProfile;
  }
  if (previousCopilotHome === undefined) {
    delete process.env.COPILOT_HOME;
  } else {
    process.env.COPILOT_HOME = previousCopilotHome;
  }
});

async function withIsolatedDatabase(runTest: (workspace: string) => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'session-prune-db-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();

  try {
    await runTest(tempDirectory);
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

const PROJECT_PATH = '/tmp/session-prune-project';

test('synchronizeSessions drops indexed sessions whose transcript file was deleted', async () => {
  await withIsolatedDatabase(async (workspace) => {
    const transcriptDirectory = path.join(workspace, 'transcripts');
    await mkdir(transcriptDirectory, { recursive: true });

    const livePath = path.join(transcriptDirectory, 'live.jsonl');
    await writeFile(livePath, '{}\n');
    const deletedPath = path.join(transcriptDirectory, 'deleted.jsonl');

    sessionsDb.createSession('live-session', 'claude', PROJECT_PATH, 'Live', undefined, undefined, livePath);
    sessionsDb.createSession('orphan-session', 'claude', PROJECT_PATH, 'Untitled Claude Session', undefined, undefined, deletedPath);

    const result = await sessionSynchronizerService.synchronizeSessions();

    assert.deepEqual(result.failures, []);
    assert.equal(result.prunedOrphans, 1);
    assert.equal(sessionsDb.getSessionById('orphan-session'), null);
    assert.ok(sessionsDb.getSessionById('live-session'), 'a session whose transcript still exists must survive');
  });
});

test('synchronizeSessions keeps sessions whose whole transcript directory is missing', async () => {
  await withIsolatedDatabase(async (workspace) => {
    // Stands in for an unmounted or not-yet-created home: every transcript
    // "looks" deleted, so pruning here would wipe the entire index.
    const unmountedPath = path.join(workspace, 'not-mounted', 'session.jsonl');

    sessionsDb.createSession('unmounted-session', 'claude', PROJECT_PATH, 'Unmounted', undefined, undefined, unmountedPath);

    const result = await sessionSynchronizerService.synchronizeSessions();

    assert.equal(result.prunedOrphans, 0);
    assert.ok(sessionsDb.getSessionById('unmounted-session'));
  });
});

test('a Copilot session goes with its directory, but not when all of Copilot\'s home is gone', async () => {
  const sessionsRoot = path.join(fixtureHome, '.copilot', 'session-state');
  const transcriptOf = (id: string) => path.join(sessionsRoot, id, 'events.jsonl');
  const liveId = '11111111-1111-4111-8111-111111111111';
  const deletedId = '22222222-2222-4222-8222-222222222222';
  try {
    await withIsolatedDatabase(async () => {
      await mkdir(path.dirname(transcriptOf(liveId)), { recursive: true });
      await writeFile(path.join(sessionsRoot, liveId, 'workspace.yaml'), `id: ${liveId}\ncwd: ${PROJECT_PATH}\nname: Live\nuser_named: false\n`);
      await writeFile(transcriptOf(liveId), `${JSON.stringify({
        type: 'user.message', data: { content: 'hello' }, id: 'event-1', timestamp: '2026-12-24T09:00:00.000Z',
      })}\n`);
      sessionsDb.createSession(deletedId, 'copilot', PROJECT_PATH, 'Deleted in Copilot', undefined, undefined, transcriptOf(deletedId));

      const result = await sessionSynchronizerService.synchronizeSessions();

      assert.deepEqual(result.failures, []);
      assert.equal(result.processedByProvider.copilot, 1);
      assert.equal(result.prunedOrphans, 1);
      assert.equal(sessionsDb.getSessionById(deletedId), null);
      const live = sessionsDb.getSessionById(liveId);
      assert.deepEqual([live?.provider, live?.custom_name, live?.project_path, live?.jsonl_path], ['copilot', 'Live', PROJECT_PATH, transcriptOf(liveId)]);

      await rm(path.join(fixtureHome, '.copilot'), { recursive: true });
      assert.equal((await sessionSynchronizerService.synchronizeSessions()).prunedOrphans, 0);
      assert.ok(sessionsDb.getSessionById(liveId), 'an unmounted home must not wipe the index');
    });
  } finally {
    await rm(path.join(fixtureHome, '.copilot'), { recursive: true, force: true });
  }
});

test('native Codex archive moves retain the indexed conversation and repair only the transcript path',async()=>{
  await withIsolatedDatabase(async workspace=>{
    const active=path.join(workspace,'codex','sessions','2026','10','31');
    const archived=path.join(workspace,'codex','archived_sessions');
    await mkdir(active,{recursive:true});await mkdir(archived,{recursive:true});
    const oldFile=path.join(active,'rollout-test-retained.jsonl');
    const archivedFile=path.join(archived,'rollout-test-retained.jsonl');
    await writeFile(archivedFile,'{}\n');
    sessionsDb.createSession('retained','codex',PROJECT_PATH,'Retained',undefined,undefined,oldFile);
    sessionsDb.updateSessionIsArchived('retained',true);
    const before=sessionsDb.getSessionById('retained')!;
    const result=await sessionSynchronizerService.synchronizeSessions();
    const after=sessionsDb.getSessionById('retained')!;
    assert.equal(result.prunedOrphans,0);assert.equal(after.isArchived,1);
    assert.equal(after.jsonl_path,archivedFile);assert.equal(after.updated_at,before.updated_at);
    await rm(archivedFile);
    await sessionSynchronizerService.synchronizeSessions();
    assert.ok(sessionsDb.getSessionById('retained'),'missing archive material is a visible read failure, not a lost memory source');
  });
});

test('synchronizeSessions keeps sessions that have no transcript path yet', async () => {
  await withIsolatedDatabase(async () => {
    // App-created rows (jsonl_path NULL until the first provider write) and
    // OpenCode rows (one shared sqlite file, so jsonl_path stays NULL).
    sessionsDb.createAppSession('pending-app-session', 'claude', PROJECT_PATH, 'Pending');
    sessionsDb.createSession('opencode-session', 'opencode', PROJECT_PATH, 'OpenCode', undefined, undefined, null);

    const result = await sessionSynchronizerService.synchronizeSessions();

    assert.equal(result.prunedOrphans, 0);
    assert.ok(sessionsDb.getSessionById('pending-app-session'));
    assert.ok(sessionsDb.getSessionById('opencode-session'));
  });
});

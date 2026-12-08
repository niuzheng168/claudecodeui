import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { readDesktopTranscriptMessages } from '@/modules/providers/list/antigravity/antigravity-desktop-store.service.js';
import {
  AntigravityForkProvider,
  materializeAntigravityDesktopSessionForSdk,
} from '@/modules/providers/list/antigravity/antigravity-fork.provider.js';
import {
  AntigravitySessionsProvider,
  antigravitySessionStore,
} from '@/modules/providers/list/antigravity/antigravity-sessions.provider.js';
import { AppError } from '@/shared/index.js';

function encodeVarint(value: number): Buffer {
  const bytes: number[] = [];
  let remaining = value;
  while (remaining >= 0x80) {
    bytes.push((remaining % 0x80) | 0x80);
    remaining = Math.floor(remaining / 0x80);
  }
  bytes.push(remaining);
  return Buffer.from(bytes);
}

function encodeVarintField(fieldNumber: number, value: number): Buffer {
  return Buffer.concat([encodeVarint(fieldNumber * 8), encodeVarint(value)]);
}

function encodeBytesField(fieldNumber: number, payload: Buffer): Buffer {
  return Buffer.concat([encodeVarint(fieldNumber * 8 + 2), encodeVarint(payload.length), payload]);
}

function encodeStringField(fieldNumber: number, value: string): Buffer {
  return encodeBytesField(fieldNumber, Buffer.from(value, 'utf8'));
}

function encodeUserInputStepPayload(prompt: string, options: { status?: number; includeDesktopConfig?: boolean } = {}): Buffer {
  const item = encodeStringField(1, prompt);
  const innerParts: Buffer[] = [
    encodeStringField(2, prompt),
    encodeBytesField(3, item),
  ];
  if (options.includeDesktopConfig) {
    innerParts.push(encodeBytesField(12, encodeVarintField(1, 1468)));
    innerParts.push(encodeBytesField(13, encodeVarintField(1, 1468)));
  }
  return Buffer.concat([
    encodeVarintField(1, 14),
    encodeVarintField(4, options.status ?? 3),
    encodeBytesField(19, Buffer.concat(innerParts)),
  ]);
}

function encodePlannerResponseStepPayload(response: string, options: { status?: number } = {}): Buffer {
  const inner = Buffer.concat([
    encodeStringField(1, response),
    encodeStringField(8, response),
  ]);
  return Buffer.concat([
    encodeVarintField(1, 15),
    encodeVarintField(4, options.status ?? 3),
    encodeBytesField(20, inner),
  ]);
}

function encodeGenMetadataBlob(stepIndices: number[], executionId: string): Buffer {
  const packed = Buffer.concat(stepIndices.map((idx) => encodeVarint(idx)));
  return Buffer.concat([
    encodeBytesField(2, packed),
    encodeStringField(4, executionId),
  ]);
}

function encodeExecutorMetadataBlob(numGenerations: number, lastStepIndex: number, executionId: string): Buffer {
  return Buffer.concat([
    encodeVarintField(1, 4),
    encodeVarintField(2, numGenerations),
    encodeVarintField(3, lastStepIndex),
    encodeStringField(9, executionId),
  ]);
}

function decodeVarintFieldValues(buf: Buffer, targetField: number): number[] {
  const out: number[] = [];
  let i = 0;
  while (i < buf.length) {
    let tag = 0;
    let mult = 1;
    while (i < buf.length) {
      const b = buf[i++];
      tag += (b & 0x7f) * mult;
      if ((b & 0x80) === 0) break;
      mult *= 128;
    }
    const fn = Math.floor(tag / 8);
    const wt = tag % 8;
    if (wt === 0) {
      let val = 0;
      let m = 1;
      while (i < buf.length) {
        const b = buf[i++];
        val += (b & 0x7f) * m;
        if ((b & 0x80) === 0) break;
        m *= 128;
      }
      if (fn === targetField) out.push(val);
    } else if (wt === 1) {
      i += 8;
    } else if (wt === 2) {
      let len = 0;
      let m = 1;
      while (i < buf.length) {
        const b = buf[i++];
        len += (b & 0x7f) * m;
        if ((b & 0x80) === 0) break;
        m *= 128;
      }
      i += len;
    } else if (wt === 5) {
      i += 4;
    } else {
      break;
    }
  }
  return out;
}

async function withIsolatedAntigravityEnv(run: (tempDir: string) => Promise<void>): Promise<void> {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'ag-message-fork-'));
  const previousDb = process.env.DATABASE_PATH;
  const previousHome = process.env.CODEY_ANTIGRAVITY_HOME;
  const previousDesktopHome = process.env.CODEY_ANTIGRAVITY_DESKTOP_HOME;
  process.env.DATABASE_PATH = path.join(tempDir, 'auth.db');
  process.env.CODEY_ANTIGRAVITY_HOME = path.join(tempDir, 'ag-home');
  process.env.CODEY_ANTIGRAVITY_DESKTOP_HOME = path.join(tempDir, 'ag-desktop');

  try {
    closeConnection();
    await initializeDatabase();
    await run(tempDir);
  } finally {
    closeConnection();
    if (previousDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDb;
    if (previousHome === undefined) delete process.env.CODEY_ANTIGRAVITY_HOME;
    else process.env.CODEY_ANTIGRAVITY_HOME = previousHome;
    if (previousDesktopHome === undefined) delete process.env.CODEY_ANTIGRAVITY_DESKTOP_HOME;
    else process.env.CODEY_ANTIGRAVITY_DESKTOP_HOME = previousDesktopHome;
    await rm(tempDir, { recursive: true, force: true });
  }
}

function createTrajectorySchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE trajectory_meta (trajectory_id TEXT PRIMARY KEY, cascade_id TEXT, trajectory_type INTEGER, source INTEGER);
    CREATE TABLE steps (
      idx INTEGER PRIMARY KEY,
      step_type INTEGER NOT NULL DEFAULT 0,
      status INTEGER NOT NULL DEFAULT 0,
      has_subtrajectory NUMERIC NOT NULL DEFAULT 0,
      step_payload BLOB
    );
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE executor_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE parent_references (idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE battle_mode_infos (idx INTEGER PRIMARY KEY, data BLOB);
  `);
}

test('Antigravity SDK fetchHistory attaches forkAnchorId to legacy text rows and supports turn-bounded message forks', { concurrency: false }, async () => {
  await withIsolatedAntigravityEnv(async (tempDir) => {
    const workspacePath = path.join(tempDir, 'workspace');
    await mkdir(workspacePath, { recursive: true });

    const nativeId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const rootDir = antigravitySessionStore.directory(nativeId);
    const trajDir = path.join(rootDir, 'sdk', 'trajectories');
    const brainLogsDir = path.join(rootDir, 'sdk', 'app', 'brain', nativeId, '.system_generated', 'logs');
    await mkdir(trajDir, { recursive: true });
    await mkdir(brainLogsDir, { recursive: true });

    const dbPath = path.join(trajDir, `${nativeId}.db`);
    const db = new Database(dbPath);
    createTrajectorySchema(db);
    // Turn 0: idx 0 user, idx 1 planner(tool call), idx 2 tool, idx 3 planner("Done.")
    // Turn 1: idx 4 user, idx 5 planner("Done.")  <-- identical text across turns!
    // Turn 2: idx 6 user, idx 7 planner("Third reply")
    const insertStep = db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)');
    insertStep.run(0, 14, 3, encodeUserInputStepPayload('First question'));
    insertStep.run(1, 15, 3, encodePlannerResponseStepPayload(''));
    insertStep.run(2, 21, 3, Buffer.alloc(0));
    insertStep.run(3, 15, 3, encodePlannerResponseStepPayload('Done.'));
    insertStep.run(4, 14, 3, encodeUserInputStepPayload('Second question'));
    insertStep.run(5, 15, 3, encodePlannerResponseStepPayload('Done.'));
    insertStep.run(6, 14, 3, encodeUserInputStepPayload('Third question'));
    insertStep.run(7, 15, 3, encodePlannerResponseStepPayload('Third reply'));

    const insertGen = db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, 0)');
    insertGen.run(0, encodeGenMetadataBlob([1, 2], 'exec-0'));
    insertGen.run(1, encodeGenMetadataBlob([3], 'exec-0'));
    insertGen.run(2, encodeGenMetadataBlob([5], 'exec-1'));
    insertGen.run(3, encodeGenMetadataBlob([7], 'exec-2'));

    const insertExec = db.prepare('INSERT INTO executor_metadata (idx, data) VALUES (?, ?)');
    insertExec.run(0, encodeExecutorMetadataBlob(2, 3, 'exec-0'));
    insertExec.run(1, encodeExecutorMetadataBlob(1, 5, 'exec-1'));
    insertExec.run(2, encodeExecutorMetadataBlob(1, 7, 'exec-2'));
    db.close();

    // Native brain transcript with step_index 0..7
    const brainRows = [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'First question' },
      { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Done.', input_tokens: 100, output_tokens: 20 },
      { step_index: 4, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Second question' },
      { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Done.', input_tokens: 200, output_tokens: 20 },
      { step_index: 6, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Third question' },
      { step_index: 7, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Third reply', input_tokens: 300, output_tokens: 30 },
    ];
    await writeFile(
      path.join(brainLogsDir, 'transcript_full.jsonl'),
      `${brainRows.map((row) => JSON.stringify(row)).join('\n')}\n`,
    );

    // Legacy Codey messages.jsonl WITHOUT pre-stored forkAnchorId
    const journalRows = [
      { id: 't0:user', provider: 'antigravity', sessionId: nativeId, kind: 'text', role: 'user', content: 'First question', timestamp: '2026-12-08T00:00:00Z' },
      { id: 'call-1:call', provider: 'antigravity', sessionId: nativeId, kind: 'tool_use', toolId: 'call-1', toolName: 'run_command', toolInput: {}, timestamp: '2026-12-08T00:00:01Z' },
      { id: 'call-1:result', provider: 'antigravity', sessionId: nativeId, kind: 'tool_result', toolId: 'call-1', toolName: 'run_command', content: 'ok', isError: false, timestamp: '2026-12-08T00:00:02Z' },
      { id: `${nativeId}:1:thinking`, provider: 'antigravity', sessionId: nativeId, kind: 'thinking', content: 'thinking...', timestamp: '2026-12-08T00:00:03Z' },
      { id: `${nativeId}:2`, provider: 'antigravity', sessionId: nativeId, kind: 'text', role: 'assistant', content: 'Done.', timestamp: '2026-12-08T00:00:04Z' },
      { id: 't1:user', provider: 'antigravity', sessionId: nativeId, kind: 'text', role: 'user', content: 'Second question', timestamp: '2026-12-08T00:01:00Z' },
      { id: `${nativeId}:4`, provider: 'antigravity', sessionId: nativeId, kind: 'text', role: 'assistant', content: 'Done.', timestamp: '2026-12-08T00:01:05Z' },
      { id: 't2:user', provider: 'antigravity', sessionId: nativeId, kind: 'text', role: 'user', content: 'Third question', timestamp: '2026-12-08T00:02:00Z' },
      { id: `${nativeId}:6`, provider: 'antigravity', sessionId: nativeId, kind: 'text', role: 'assistant', content: 'Third reply', timestamp: '2026-12-08T00:02:05Z' },
    ];
    const transcriptPath = antigravitySessionStore.transcript(nativeId);
    await writeFile(transcriptPath, `${journalRows.map((row) => JSON.stringify(row)).join('\n')}\n`);
    await writeFile(
      path.join(rootDir, 'metadata.json'),
      JSON.stringify({
        id: nativeId,
        projectPath: workspacePath,
        title: 'Multi-turn AG',
        createdAt: '2026-12-08T00:00:00Z',
        model: 'gemini-4-carbon',
      }),
    );

    const appSessionId = sessionsDb.createSession(
      nativeId,
      'antigravity',
      workspacePath,
      'Multi-turn AG',
      '2026-12-08T00:00:00Z',
      '2026-12-08T00:02:05Z',
      transcriptPath,
    );

    // 1. Verify fetchHistory exposes forkAnchorId on user/assistant text messages only
    const sessionsProvider = new AntigravitySessionsProvider();
    const history = await sessionsProvider.fetchHistory(appSessionId, { limit: null });
    const byId = new Map(history.messages.map((m) => [m.id, m]));
    assert.equal(byId.get('t0:user')?.forkAnchorId, 't0:user');
    assert.equal(byId.get(`${nativeId}:2`)?.forkAnchorId, `${nativeId}:2`);
    assert.equal(byId.get(`${nativeId}:4`)?.forkAnchorId, `${nativeId}:4`);
    assert.equal(byId.get('call-1:call')?.forkAnchorId, undefined);
    assert.equal(byId.get(`${nativeId}:1:thinking`)?.forkAnchorId, undefined);

    const forkProvider = new AntigravityForkProvider();

    // 2. Fork at Turn 1's assistant reply (`Done.`) — must keep steps 0..5 (NOT stop at step 3!)
    const forkTurn1 = await forkProvider.forkSession({
      providerSessionId: nativeId,
      jsonlPath: transcriptPath,
      projectPath: workspacePath,
      upToAnchorId: `${nativeId}:4`,
      title: 'Fork at Turn 1',
    });
    const fork1Messages = await antigravitySessionStore.messages(forkTurn1.providerSessionId);
    assert.equal(fork1Messages.at(-1)?.id, `${nativeId}:4`);
    assert.equal(fork1Messages.some((m) => m.id === 't2:user'), false);

    const fork1DbPath = path.join(
      antigravitySessionStore.directory(forkTurn1.providerSessionId),
      'sdk',
      'trajectories',
      `${nativeId}.db`,
    );
    const fork1Db = new Database(fork1DbPath, { readonly: true });
    assert.deepEqual(
      (fork1Db.prepare('SELECT idx FROM steps ORDER BY idx').all() as Array<{ idx: number }>).map((r) => r.idx),
      [0, 1, 2, 3, 4, 5],
    );
    assert.equal((fork1Db.prepare('SELECT COUNT(*) as c FROM gen_metadata').get() as { c: number }).c, 3);
    assert.equal((fork1Db.prepare('SELECT COUNT(*) as c FROM executor_metadata').get() as { c: number }).c, 2);
    fork1Db.close();

    const fork1BrainLog = await readFile(
      path.join(
        antigravitySessionStore.directory(forkTurn1.providerSessionId),
        'sdk',
        'app',
        'brain',
        nativeId,
        '.system_generated',
        'logs',
        'transcript_full.jsonl',
      ),
      'utf8',
    );
    const fork1BrainSteps = fork1BrainLog.trim().split('\n').map((line) => JSON.parse(line).step_index);
    assert.deepEqual(fork1BrainSteps, [0, 3, 4, 5]);

    // 3. Chained fork: fork Turn 1's fork back to Turn 0's assistant reply (`Done.`)
    const forkTurn0 = await forkProvider.forkSession({
      providerSessionId: forkTurn1.providerSessionId,
      jsonlPath: forkTurn1.jsonlPath,
      projectPath: workspacePath,
      upToAnchorId: `${nativeId}:2`,
      title: 'Fork at Turn 0',
    });
    const fork0Meta = await antigravitySessionStore.read(forkTurn0.providerSessionId);
    assert.equal(fork0Meta?.sdkConversationId, nativeId);
    assert.equal(fork0Meta?.forkedFromNativeId, forkTurn1.providerSessionId);
    const fork0Db = new Database(
      path.join(antigravitySessionStore.directory(forkTurn0.providerSessionId), 'sdk', 'trajectories', `${nativeId}.db`),
      { readonly: true },
    );
    assert.deepEqual(
      (fork0Db.prepare('SELECT idx FROM steps ORDER BY idx').all() as Array<{ idx: number }>).map((r) => r.idx),
      [0, 1, 2, 3],
    );
    assert.equal((fork0Db.prepare('SELECT COUNT(*) as c FROM gen_metadata').get() as { c: number }).c, 2);
    assert.equal((fork0Db.prepare('SELECT COUNT(*) as c FROM executor_metadata').get() as { c: number }).c, 1);
    fork0Db.close();

    // 4. Fork at Turn 0's USER message (idx 0) — drops all gen_metadata and executor_metadata cleanly
    const forkUser0 = await forkProvider.forkSession({
      providerSessionId: nativeId,
      jsonlPath: transcriptPath,
      projectPath: workspacePath,
      upToAnchorId: 't0:user',
    });
    const forkUser0Messages = await antigravitySessionStore.messages(forkUser0.providerSessionId);
    assert.deepEqual(forkUser0Messages.map((m) => m.id), ['t0:user']);
    const forkUser0Db = new Database(
      path.join(antigravitySessionStore.directory(forkUser0.providerSessionId), 'sdk', 'trajectories', `${nativeId}.db`),
      { readonly: true },
    );
    assert.deepEqual(
      (forkUser0Db.prepare('SELECT idx FROM steps ORDER BY idx').all() as Array<{ idx: number }>).map((r) => r.idx),
      [0],
    );
    assert.equal((forkUser0Db.prepare('SELECT COUNT(*) as c FROM gen_metadata').get() as { c: number }).c, 0);
    assert.equal((forkUser0Db.prepare('SELECT COUNT(*) as c FROM executor_metadata').get() as { c: number }).c, 0);
    forkUser0Db.close();

    // 5. Verify parent trajectory DB is completely untouched
    const parentVerifyDb = new Database(dbPath, { readonly: true });
    assert.equal((parentVerifyDb.prepare('SELECT COUNT(*) as c FROM steps').get() as { c: number }).c, 8);
    parentVerifyDb.close();
  });
});

test('Antigravity fork restores CLEARED pre-compaction steps when forking before compaction and preserves post-compaction status', { concurrency: false }, async () => {
  await withIsolatedAntigravityEnv(async (tempDir) => {
    const workspacePath = path.join(tempDir, 'workspace');
    await mkdir(workspacePath, { recursive: true });

    const nativeId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const rootDir = antigravitySessionStore.directory(nativeId);
    const trajDir = path.join(rootDir, 'sdk', 'trajectories');
    await mkdir(trajDir, { recursive: true });

    const dbPath = path.join(trajDir, `${nativeId}.db`);
    const db = new Database(dbPath);
    createTrajectorySchema(db);
    const insertStep = db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)');
    // Pre-compaction steps marked CLEARED (5)
    insertStep.run(0, 14, 5, encodeUserInputStepPayload('Before compact', { status: 5 }));
    insertStep.run(1, 15, 5, encodePlannerResponseStepPayload('Pre-compact reply', { status: 5 }));
    // Compaction CHECKPOINT step (type 23, status 3)
    insertStep.run(2, 23, 3, Buffer.concat([encodeVarintField(1, 23), encodeVarintField(4, 3)]));
    // Post-compaction turns (status 3)
    insertStep.run(3, 14, 3, encodeUserInputStepPayload('After compact'));
    insertStep.run(4, 15, 3, encodePlannerResponseStepPayload('Post-compact reply'));
    insertStep.run(5, 14, 3, encodeUserInputStepPayload('Later turn'));
    insertStep.run(6, 15, 3, encodePlannerResponseStepPayload('Later reply'));
    db.close();

    const journalRows = [
      { id: 'u0', provider: 'antigravity', sessionId: nativeId, kind: 'text', role: 'user', content: 'Before compact' },
      { id: 'a0', provider: 'antigravity', sessionId: nativeId, kind: 'text', role: 'assistant', content: 'Pre-compact reply' },
      { id: 'c0', provider: 'antigravity', sessionId: nativeId, kind: 'text', role: 'assistant', content: 'Compacted summary', isCompactSummary: true },
      { id: 'u1', provider: 'antigravity', sessionId: nativeId, kind: 'text', role: 'user', content: 'After compact' },
      { id: 'a1', provider: 'antigravity', sessionId: nativeId, kind: 'text', role: 'assistant', content: 'Post-compact reply' },
      { id: 'u2', provider: 'antigravity', sessionId: nativeId, kind: 'text', role: 'user', content: 'Later turn' },
      { id: 'a2', provider: 'antigravity', sessionId: nativeId, kind: 'text', role: 'assistant', content: 'Later reply' },
    ];
    const transcriptPath = antigravitySessionStore.transcript(nativeId);
    await writeFile(transcriptPath, `${journalRows.map((row) => JSON.stringify(row)).join('\n')}\n`);
    await writeFile(
      path.join(rootDir, 'metadata.json'),
      JSON.stringify({
        id: nativeId,
        projectPath: workspacePath,
        title: 'Compacted AG',
        createdAt: '2026-12-08T00:00:00Z',
        model: 'gemini-4-carbon',
      }),
    );

    const forkProvider = new AntigravityForkProvider();

    // Fork AFTER compaction (at a1 -> idx 4): steps 0..1 stay status=5, 2..4 stay status=3
    const postFork = await forkProvider.forkSession({
      providerSessionId: nativeId,
      jsonlPath: transcriptPath,
      projectPath: workspacePath,
      upToAnchorId: 'a1',
    });
    const postDb = new Database(
      path.join(antigravitySessionStore.directory(postFork.providerSessionId), 'sdk', 'trajectories', `${nativeId}.db`),
      { readonly: true },
    );
    const postSteps = postDb.prepare('SELECT idx, status FROM steps ORDER BY idx').all() as Array<{ idx: number; status: number }>;
    assert.deepEqual(postSteps, [
      { idx: 0, status: 5 },
      { idx: 1, status: 5 },
      { idx: 2, status: 3 },
      { idx: 3, status: 3 },
      { idx: 4, status: 3 },
    ]);
    postDb.close();

    // Fork AT compaction boundary (c0 -> idx 2)
    const compactFork = await forkProvider.forkSession({
      providerSessionId: nativeId,
      jsonlPath: transcriptPath,
      projectPath: workspacePath,
      upToAnchorId: 'c0',
    });
    const compactDb = new Database(
      path.join(antigravitySessionStore.directory(compactFork.providerSessionId), 'sdk', 'trajectories', `${nativeId}.db`),
      { readonly: true },
    );
    assert.deepEqual(
      (compactDb.prepare('SELECT idx FROM steps ORDER BY idx').all() as Array<{ idx: number }>).map((r) => r.idx),
      [0, 1, 2],
    );
    compactDb.close();

    // Fork BEFORE compaction (a0 -> idx 1): restores CLEARED (5) -> DONE (3) in column and protobuf payload!
    const preFork = await forkProvider.forkSession({
      providerSessionId: nativeId,
      jsonlPath: transcriptPath,
      projectPath: workspacePath,
      upToAnchorId: 'a0',
    });
    const preDb = new Database(
      path.join(antigravitySessionStore.directory(preFork.providerSessionId), 'sdk', 'trajectories', `${nativeId}.db`),
      { readonly: true },
    );
    const preRows = preDb
      .prepare('SELECT idx, status, step_payload FROM steps ORDER BY idx')
      .all() as Array<{ idx: number; status: number; step_payload: Buffer }>;
    assert.deepEqual(preRows.map((r) => ({ idx: r.idx, status: r.status })), [
      { idx: 0, status: 3 },
      { idx: 1, status: 3 },
    ]);
    for (const row of preRows) {
      assert.deepEqual(decodeVarintFieldValues(row.step_payload, 4), [3]);
    }
    preDb.close();
  });
});

test('Antigravity Desktop sessions expose forkAnchorId and support message-level fork without touching Desktop files', { concurrency: false }, async () => {
  await withIsolatedAntigravityEnv(async (tempDir) => {
    const desktopHome = process.env.CODEY_ANTIGRAVITY_DESKTOP_HOME!;
    const workspacePath = path.join(tempDir, 'desktop-ws');
    const desktopId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const convDir = path.join(desktopHome, 'conversations');
    const brainLogsDir = path.join(desktopHome, 'brain', desktopId, '.system_generated', 'logs');
    await mkdir(workspacePath, { recursive: true });
    await mkdir(convDir, { recursive: true });
    await mkdir(brainLogsDir, { recursive: true });

    const desktopDbPath = path.join(convDir, `${desktopId}.db`);
    const db = new Database(desktopDbPath);
    createTrajectorySchema(db);
    const insertStep = db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)');
    insertStep.run(0, 14, 3, encodeUserInputStepPayload('Desktop Q1', { includeDesktopConfig: true }));
    insertStep.run(1, 15, 3, encodePlannerResponseStepPayload('Desktop A1'));
    insertStep.run(2, 14, 3, encodeUserInputStepPayload('Desktop Q2', { includeDesktopConfig: true }));
    insertStep.run(3, 15, 3, encodePlannerResponseStepPayload('Desktop A2'));
    db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, 0)').run(0, encodeGenMetadataBlob([1], 'd-exec-0'));
    db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, 0)').run(1, encodeGenMetadataBlob([3], 'd-exec-1'));
    db.close();

    const transcriptPath = path.join(brainLogsDir, 'transcript_full.jsonl');
    const transcriptRows = [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Desktop Q1', created_at: '2026-12-08T00:00:00Z' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Desktop A1', thinking: 'hmm', model: 'gemini-4-neon-xhigh', input_tokens: 50, output_tokens: 10, created_at: '2026-12-08T00:00:05Z' },
      { step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Desktop Q2', created_at: '2026-12-08T00:01:00Z' },
      { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Desktop A2', model: 'gemini-4-neon-xhigh', input_tokens: 90, output_tokens: 20, created_at: '2026-12-08T00:01:05Z' },
    ];
    await writeFile(transcriptPath, `${transcriptRows.map((row) => JSON.stringify(row)).join('\n')}\n`);

    // Verify Desktop parser attaches forkAnchorId only to user/assistant/compact rows
    const parsed = await readDesktopTranscriptMessages(transcriptPath, desktopId);
    const parsedById = new Map(parsed.messages.map((m) => [m.id, m]));
    assert.equal(parsedById.get('ag-step-0:user')?.forkAnchorId, 'ag-step-0:user');
    assert.equal(parsedById.get('ag-step-1:assistant')?.forkAnchorId, 'ag-step-1:assistant');
    assert.equal(parsedById.get('ag-step-1:thinking')?.forkAnchorId, undefined);

    // Fork from ag-step-1:assistant
    const forked = await materializeAntigravityDesktopSessionForSdk({
      desktopConversationId: desktopId,
      jsonlPath: transcriptPath,
      projectPath: workspacePath,
      title: 'Desktop Anchor Fork',
      upToAnchorId: 'ag-step-1:assistant',
      mode: 'fork',
      desktopHome,
    });

    const forkedMessages = await antigravitySessionStore.messages(forked.providerSessionId);
    assert.deepEqual(
      forkedMessages.map((m) => m.id),
      ['ag-step-0:user', 'ag-step-1:thinking', 'ag-step-1:assistant'],
    );

    const forkedDbPath = path.join(
      antigravitySessionStore.directory(forked.providerSessionId),
      'sdk',
      'trajectories',
      `${desktopId}.db`,
    );
    const forkedDb = new Database(forkedDbPath, { readonly: true });
    assert.deepEqual(
      (forkedDb.prepare('SELECT idx FROM steps ORDER BY idx').all() as Array<{ idx: number }>).map((r) => r.idx),
      [0, 1],
    );
    assert.equal((forkedDb.prepare('SELECT COUNT(*) as c FROM gen_metadata').get() as { c: number }).c, 1);
    forkedDb.close();

    // Cloned brain transcript_full.jsonl must also be truncated to step_index <= 1
    const clonedBrainLog = await readFile(
      path.join(
        antigravitySessionStore.directory(forked.providerSessionId),
        'sdk',
        'app',
        'brain',
        desktopId,
        '.system_generated',
        'logs',
        'transcript_full.jsonl',
      ),
      'utf8',
    );
    assert.deepEqual(
      clonedBrainLog.trim().split('\n').map((line) => JSON.parse(line).step_index),
      [0, 1],
    );

    // Original Desktop DB remains completely untouched (still 4 steps)
    const desktopVerifyDb = new Database(desktopDbPath, { readonly: true });
    assert.equal((desktopVerifyDb.prepare('SELECT COUNT(*) as c FROM steps').get() as { c: number }).c, 4);
    desktopVerifyDb.close();
  });
});

test('Antigravity anchor fork rejects unknown or non-anchorable anchors cleanly and leaves no partial fork directories', { concurrency: false }, async () => {
  await withIsolatedAntigravityEnv(async (tempDir) => {
    const workspacePath = path.join(tempDir, 'workspace');
    await mkdir(workspacePath, { recursive: true });

    const nativeId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const rootDir = antigravitySessionStore.directory(nativeId);
    const trajDir = path.join(rootDir, 'sdk', 'trajectories');
    await mkdir(trajDir, { recursive: true });

    const db = new Database(path.join(trajDir, `${nativeId}.db`));
    createTrajectorySchema(db);
    db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)')
      .run(0, 14, 3, encodeUserInputStepPayload('Hello'));
    db.close();

    const transcriptPath = antigravitySessionStore.transcript(nativeId);
    await writeFile(
      transcriptPath,
      `${[
        JSON.stringify({ id: 'u0', provider: 'antigravity', sessionId: nativeId, kind: 'text', role: 'user', content: 'Hello' }),
        JSON.stringify({ id: 'th0', provider: 'antigravity', sessionId: nativeId, kind: 'thinking', content: 'Secret thought' }),
      ].join('\n')}\n`,
    );
    await writeFile(
      path.join(rootDir, 'metadata.json'),
      JSON.stringify({
        id: nativeId,
        projectPath: workspacePath,
        title: 'Error Case AG',
        createdAt: '2026-12-08T00:00:00Z',
        model: 'gemini-4-carbon',
      }),
    );

    const forkProvider = new AntigravityForkProvider();

    await assert.rejects(
      () => forkProvider.forkSession({
        providerSessionId: nativeId,
        jsonlPath: transcriptPath,
        projectPath: workspacePath,
        upToAnchorId: 'does-not-exist',
      }),
      (error: unknown) => error instanceof AppError && error.code === 'FORK_ANCHOR_NOT_FOUND' && error.statusCode === 404,
    );

    await assert.rejects(
      () => forkProvider.forkSession({
        providerSessionId: nativeId,
        jsonlPath: transcriptPath,
        projectPath: workspacePath,
        upToAnchorId: 'th0',
      }),
      (error: unknown) => error instanceof AppError && error.code === 'FORK_ANCHOR_UNSUPPORTED' && error.statusCode === 409,
    );

    // Verify no leaked partial fork directories remain under sessions/
    const sessionDirs = await readdir(path.dirname(rootDir));
    assert.deepEqual(sessionDirs, [nativeId]);
  });
});

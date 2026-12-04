import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { createAntigravityGateway } from '@/modules/providers/list/antigravity/antigravity-gateway.service.js';
import { AntigravitySessionsProvider } from '@/modules/providers/list/antigravity/antigravity-sessions.provider.js';
import { readAntigravityTokenUsage } from '@/modules/providers/list/antigravity/antigravity-usage.service.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';

const MAX_TOOL_OUTPUT_CHARS = 40_000;

async function withIsolatedRuntime(
  runTest: (dirs: { antigravityHome: string; desktopHome: string; dbDir: string }) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ag-history-perf-'));
  const antigravityHome = path.join(root, 'ag-home');
  const desktopHome = path.join(root, 'ag-desktop');
  const dbDir = path.join(root, 'db');
  await mkdir(antigravityHome, { recursive: true });
  await mkdir(desktopHome, { recursive: true });
  await mkdir(dbDir, { recursive: true });

  const prevDb = process.env.DATABASE_PATH;
  const prevAgHome = process.env.CODEY_ANTIGRAVITY_HOME;
  const prevDesktopHome = process.env.CODEY_ANTIGRAVITY_DESKTOP_HOME;

  closeConnection();
  process.env.DATABASE_PATH = path.join(dbDir, 'auth.db');
  process.env.CODEY_ANTIGRAVITY_HOME = antigravityHome;
  process.env.CODEY_ANTIGRAVITY_DESKTOP_HOME = desktopHome;
  await initializeDatabase();

  try {
    await runTest({ antigravityHome, desktopHome, dbDir });
  } finally {
    closeConnection();
    if (prevDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDb;
    if (prevAgHome === undefined) delete process.env.CODEY_ANTIGRAVITY_HOME;
    else process.env.CODEY_ANTIGRAVITY_HOME = prevAgHome;
    if (prevDesktopHome === undefined) delete process.env.CODEY_ANTIGRAVITY_DESKTOP_HOME;
    else process.env.CODEY_ANTIGRAVITY_DESKTOP_HOME = prevDesktopHome;
    await rm(root, { recursive: true, force: true });
  }
}

test('Antigravity fetchHistory folds tool_result into tool_use, caps oversized tool output, and preserves final assistant output at tail', { concurrency: false }, async () => {
  await withIsolatedRuntime(async ({ antigravityHome }) => {
    const nativeId = '11111111-1111-4111-8111-111111111111';
    const sessionDir = path.join(antigravityHome, 'sessions', nativeId);
    await mkdir(sessionDir, { recursive: true });
    await writeFile(path.join(sessionDir, 'metadata.json'), JSON.stringify({
      id: nativeId,
      projectPath: '/tmp/ag-perf-project',
      title: 'Fold test',
      model: 'gemini-3-pro',
      createdAt: '2026-12-01T00:00:00.000Z',
    }));

    const hugeOutput = 'X'.repeat(MAX_TOOL_OUTPUT_CHARS + 5_000);
    const lines = [
      { id: 'u1', provider: 'antigravity', sessionId: nativeId, role: 'user', kind: 'text', content: 'Run check', timestamp: '2026-12-01T00:00:01.000Z' },
      { id: 'tu1', provider: 'antigravity', sessionId: nativeId, role: 'assistant', kind: 'tool_use', toolName: 'Bash', toolId: 'call-1', toolInput: '{"cmd":"ls"}', timestamp: '2026-12-01T00:00:02.000Z' },
      { id: 'tr1', provider: 'antigravity', sessionId: nativeId, role: 'assistant', kind: 'tool_result', toolId: 'call-1', toolName: 'Bash', content: hugeOutput, isError: false, timestamp: '2026-12-01T00:00:03.000Z' },
      { id: 'th1', provider: 'antigravity', sessionId: nativeId, role: 'assistant', kind: 'thinking', content: 'reasoning...', timestamp: '2026-12-01T00:00:04.000Z' },
      { id: 'a1', provider: 'antigravity', sessionId: nativeId, role: 'assistant', kind: 'text', content: 'Final Antigravity Output', timestamp: '2026-12-01T00:00:05.000Z' },
    ];
    await writeFile(
      path.join(sessionDir, 'messages.jsonl'),
      `${lines.map((row) => JSON.stringify(row)).join('\n')}\n`,
    );

    const provider = new AntigravitySessionsProvider();
    const full = await provider.fetchHistory(nativeId, { limit: null });
    // Standalone tool_result row is folded into tool_use and dropped (5 -> 4 rows)
    assert.equal(full.total, 4);
    assert.equal(full.messages.length, 4);
    assert.equal(full.messages.some((m) => m.kind === 'tool_result'), false);

    const toolUse = full.messages.find((m) => m.id === 'tu1');
    assert.ok(toolUse?.toolResult);
    assert.equal(typeof toolUse.toolResult.content, 'string');
    assert.ok(
      (toolUse.toolResult.content as string).length <= MAX_TOOL_OUTPUT_CHARS + 200,
      'oversized tool output should be truncated near MAX_TOOL_OUTPUT_CHARS',
    );
    assert.match(toolUse.toolResult.content as string, /5000 more characters/);

    // Tail page returns the newest messages (final assistant output) first
    const tail = await provider.fetchHistory(nativeId, { limit: 2, offset: 0 });
    assert.deepEqual(tail.messages.map((m) => m.id), ['th1', 'a1']);
    assert.equal(tail.hasMore, true);
    assert.equal(tail.total, 4);
  });
});

test('sessionsService caches Antigravity history in snapshots and serves reverse-order before pagination without re-reading unchanged transcript', { concurrency: false }, async () => {
  await withIsolatedRuntime(async ({ antigravityHome }) => {
    const nativeId = '22222222-2222-4222-8222-222222222222';
    const sessionDir = path.join(antigravityHome, 'sessions', nativeId);
    await mkdir(sessionDir, { recursive: true });
    await writeFile(path.join(sessionDir, 'metadata.json'), JSON.stringify({
      id: nativeId,
      projectPath: '/tmp/ag-cache-project',
      title: 'Snapshot cache test',
      createdAt: '2026-12-01T00:00:00.000Z',
    }));

    const transcriptPath = path.join(sessionDir, 'messages.jsonl');
    const initialRows = Array.from({ length: 10 }, (_, index) => ({
      id: `m-${index + 1}`,
      provider: 'antigravity',
      sessionId: nativeId,
      role: index % 2 === 0 ? 'user' : 'assistant',
      kind: 'text',
      content: `message ${index + 1}`,
      timestamp: `2026-12-01T00:00:${String(index + 1).padStart(2, '0')}.000Z`,
    }));
    await writeFile(transcriptPath, `${initialRows.map((row) => JSON.stringify(row)).join('\n')}\n`);

    const appSessionId = sessionsDb.createSession(
      nativeId,
      'antigravity',
      '/tmp/ag-cache-project',
      'Snapshot cache test',
      '2026-12-01T00:00:00.000Z',
      '2026-12-01T00:00:10.000Z',
      transcriptPath,
    );

    const page0 = await sessionsService.fetchHistory(appSessionId, { limit: 3, offset: 0 });
    assert.deepEqual(page0.messages.map((m) => m.id), ['m-8', 'm-9', 'm-10']);
    assert.equal(page0.total, 10);
    assert.equal(page0.hasMore, true);
    assert.ok(page0.snapshotId, 'Antigravity sessions should be backed by sessionHistorySnapshots');

    // Paginate backwards using snapshotId + before cursor (newest -> oldest)
    const page1 = await sessionsService.fetchHistory(appSessionId, {
      limit: 3,
      snapshotId: page0.snapshotId,
      before: page0.messages[0].id,
    });
    assert.deepEqual(page1.messages.map((m) => m.id), ['m-5', 'm-6', 'm-7']);
    assert.equal(page1.hasMore, true);

    // Append a new final assistant message -> cache invalidates automatically on fresh tail request
    await appendFile(
      transcriptPath,
      `${JSON.stringify({
        id: 'm-11',
        provider: 'antigravity',
        sessionId: nativeId,
        role: 'assistant',
        kind: 'text',
        content: 'newest output 11',
        timestamp: '2026-12-01T00:00:11.000Z',
      })}\n`,
    );

    const freshTail = await sessionsService.fetchHistory(appSessionId, { limit: 3, offset: 0 });
    assert.deepEqual(freshTail.messages.map((m) => m.id), ['m-9', 'm-10', 'm-11']);
    assert.equal(freshTail.total, 11);
  });
});

test('readAntigravityTokenUsage incremental ledger handles appends, trailing incomplete EOF lines, rewrites, and Desktop precomputedNativeUsage', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ag-usage-ledger-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const nativeId = '33333333-3333-4333-8333-333333333333';
  const transcript = path.join(root, 'messages.jsonl');
  const brainLogs = path.join(root, 'sdk', 'app', 'brain', nativeId, '.system_generated', 'logs');
  const brainFile = path.join(brainLogs, 'transcript_full.jsonl');
  await mkdir(brainLogs, { recursive: true });
  await writeFile(transcript, '');

  const step = (index: number, input: number, cached: number, output: number) =>
    JSON.stringify({
      step_index: index,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      input_tokens: input,
      cache_read_tokens: cached,
      output_tokens: output,
    });

  // 1. Initial write with a valid step WITHOUT trailing newline
  await writeFile(brainFile, step(1, 100, 50, 20));
  const first = await readAntigravityTokenUsage(nativeId, transcript, { contextWindow: 1_000_000 });
  assert.equal(first.used, 170);
  assert.equal(first.sessionTokens, 170);

  // 2. Append newline + step 2 (incremental byte-offset read must not double-count step 1)
  await appendFile(brainFile, `\n${step(2, 200, 100, 30)}\n`);
  const second = await readAntigravityTokenUsage(nativeId, transcript, { contextWindow: 1_000_000 });
  assert.equal(second.used, 330);
  assert.equal(second.sessionTokens, 500);

  // 3. In-place rewrite (same inode, larger size, different head bytes) must reset ledger instead of trusting stale prefix
  const rewritten = `${step(1, 900, 0, 10)}\n${step(2, 50, 0, 5)}\n${step(3, 60, 0, 15)}\n`;
  await writeFile(brainFile, rewritten);
  const third = await readAntigravityTokenUsage(nativeId, transcript, { contextWindow: 1_000_000 });
  assert.equal(third.used, 75);
  assert.equal(third.sessionTokens, 910 + 55 + 75);

  // 4. Desktop precomputedNativeUsage bypasses disk read completely
  const desktopHome = path.join(root, 'desktop-home');
  const prevDesktopHome = process.env.CODEY_ANTIGRAVITY_DESKTOP_HOME;
  process.env.CODEY_ANTIGRAVITY_DESKTOP_HOME = desktopHome;
  try {
    const missingDesktopTranscript = path.join(
      desktopHome,
      'brain',
      nativeId,
      '.system_generated',
      'logs',
      'transcript_full.jsonl',
    );
    const desktopUsage = await readAntigravityTokenUsage(nativeId, missingDesktopTranscript, {
      contextWindow: 1_000_000,
      precomputedNativeUsage: {
        steps: new Map([
          [1, { input: 500, cached: 200, output: 50 }],
          [2, { input: 800, cached: 300, output: 100 }],
        ]),
        latestModel: 'gemini-3-pro',
      },
    });
    assert.equal(desktopUsage.used, 900);
    assert.equal(desktopUsage.sessionTokens, 550 + 900);
    assert.equal(desktopUsage.cacheReadTokens, 300);
    assert.equal(desktopUsage.contextUsageAvailable, true);
  } finally {
    if (prevDesktopHome === undefined) delete process.env.CODEY_ANTIGRAVITY_DESKTOP_HOME;
    else process.env.CODEY_ANTIGRAVITY_DESKTOP_HOME = prevDesktopHome;
  }
});

test('antigravityGateway.getContextWindow serves cached value immediately while refreshing stale /models in background', async () => {
  let fetchCalls = 0;
  let releaseSecondFetch!: () => void;
  const secondFetchGate = new Promise<void>((resolve) => {
    releaseSecondFetch = resolve;
  });

  const gateway = createAntigravityGateway({
    environment: () => ({
      CODEY_MANAGED: 'true',
      CODEY_MODEL_API_KEY: 'test-key',
      CODEY_MODEL_BASE_URL: 'http://127.0.0.1:4144',
    }),
    fetch: async () => {
      fetchCalls += 1;
      const limit = fetchCalls === 1 ? 1_000_000 : 2_000_000;
      if (fetchCalls === 2) {
        await secondFetchGate;
      }
      return Response.json({
        data: [{
          id: 'gemini-4-carbon',
          name: 'gemini-4-carbon',
          supported_endpoints: ['/chat/completions'],
          capabilities: { limits: { max_context_window_tokens: limit } },
        }],
      });
    },
  });

  // Prime cache
  assert.equal(await gateway.getContextWindow('gemini-4-carbon'), 1_000_000);
  assert.equal(fetchCalls, 1);

  // Advance Date.now past the 60s TTL; getContextWindow must NOT block on the slow second fetch
  const realNow = Date.now;
  Date.now = () => realNow() + 120_000;
  try {
    const staleResult = await Promise.race([
      gateway.getContextWindow('gemini-4-carbon'),
      new Promise<'blocked'>((resolve) => setTimeout(() => resolve('blocked'), 80)),
    ]);
    assert.equal(staleResult, 1_000_000, 'should return cached context window without waiting for /models');
    assert.equal(fetchCalls, 2, 'should trigger background refresh');

    // Release the background fetch and verify the updated value becomes visible
    releaseSecondFetch();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(await gateway.getContextWindow('gemini-4-carbon'), 2_000_000);
  } finally {
    Date.now = realNow;
  }
});

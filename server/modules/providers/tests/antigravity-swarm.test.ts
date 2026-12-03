import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { createAntigravityRuntime } from '@/modules/providers/list/antigravity/antigravity-runtime.provider.js';
import { AntigravitySessionsProvider } from '@/modules/providers/list/antigravity/antigravity-sessions.provider.js';
import { antigravitySwarmSkillsDir } from '@/modules/providers/list/antigravity/antigravity-settings.service.js';
import {
  antigravitySwarmService,
  createAntigravitySwarmService,
  extractSwarmMentions,
} from '@/modules/providers/list/antigravity/antigravity-swarm.service.js';
import type { AnyRecord, NormalizedMessage, ProviderRuntimeContext } from '@/shared/index.js';

const loader = createRequire(import.meta.url).resolve('tsx');
const fixture = fileURLToPath(new URL('./fixtures/fake-antigravity-bridge.ts', import.meta.url));

test('extractSwarmMentions deduplicates @agent, @all, and @#channel tokens without matching emails', () => {
  assert.deepEqual(
    extractSwarmMentions('Ping @Auditor and @#backend-api and @auditor, ignore foo@example.com, notify @all!'),
    ['auditor', '#backend-api', 'all'],
  );
});

test('antigravitySwarmService reads observed Desktop swarm board, members, overview, and member transcripts', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ag-desktop-swarm-'));
  try {
    const desktopHome = path.join(root, 'desktop');
    const brainRoot = path.join(desktopHome, 'brain');
    const swarmDir = path.join(brainRoot, 'desktop-conv-1', '.system_generated', 'swarm');
    const workerLogs = path.join(brainRoot, 'worker-alpha-1', '.system_generated', 'logs');
    await mkdir(swarmDir, { recursive: true });
    await mkdir(workerLogs, { recursive: true });

    await writeFile(path.join(swarmDir, 'members.json'), JSON.stringify({
      title: 'Desktop Release Swarm',
      members: {
        coordinator: { role: 'coordinator', conversation_id: 'desktop-conv-1', wake_mode: 'mentions', last_read_seq: 2 },
        alpha: { role: 'worker', conversation_id: 'worker-alpha-1', model: 'gemini-4-carbon', wake_mode: 'mentions', last_read_seq: 1 },
        retired: { role: 'worker', conversation_id: 'worker-retired-1', killed: true },
      },
    }));
    await writeFile(path.join(swarmDir, 'board.jsonl'), [
      JSON.stringify({ seq: 1, agent: 'coordinator', channel: 'main', kind: 'brief', text: 'Check tests @alpha', time: '10:00:00' }),
      JSON.stringify({ seq: 2, agent: 'alpha', channel: 'qa', text: '[done] @coordinator All green', time: '10:01:00' }),
    ].join('\n') + '\n');
    await writeFile(path.join(swarmDir, 'view.json'), JSON.stringify({
      headline: 'Release verification in progress',
      phase: { label: 'QA', tone: 'good' },
      attention: [{ id: 'a1', title: 'Review changelog', why: 'Pending signoff' }],
      workstreams: [{ id: 'w1', title: 'Tests', state: 'done', note: 'All suites passed' }],
    }));
    await writeFile(path.join(workerLogs, 'transcript.jsonl'), [
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'ACTIVE', content: 'Running vitest…', tool_calls: [{ name: 'run_command' }] }),
    ].join('\n') + '\n');

    const service = createAntigravitySwarmService({
      getSession: () => ({ provider: 'antigravity', provider_session_id: 'desktop-conv-1' }),
      readSdkMeta: async () => null,
      sdkSessionDir: () => path.join(root, 'missing-sdk'),
      desktopHome: () => desktopHome,
    });

    const result = await service.query('app-desktop-1', 'alpha');
    assert.ok(result.swarm);
    assert.equal(result.swarm.source, 'desktop');
    assert.equal(result.swarm.title, 'Desktop Release Swarm');
    assert.equal(result.swarm.boardHead, 2);
    assert.deepEqual(result.swarm.channels, ['main', 'qa']);
    assert.equal(result.swarm.posts.length, 2);
    assert.deepEqual(result.swarm.posts[0].mentions, ['alpha']);
    assert.equal(result.swarm.members.map(m => m.name).join(','), 'coordinator,alpha,retired');
    const alpha = result.swarm.members.find(m => m.name === 'alpha')!;
    assert.equal(alpha.status, 'working');
    assert.equal(alpha.unreadCount, 1);
    assert.equal(alpha.stepCount, 1);
    assert.equal(result.swarm.overview?.headline, 'Release verification in progress');
    assert.equal(result.memberMessages?.length, 1);
    assert.equal(result.memberMessages?.[0].content, 'Running vitest…');
    assert.deepEqual(result.memberMessages?.[0].toolNames, ['run_command']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Antigravity /swarm runs native swarm mode, isolates worker steps, completes swarm tool calls, and persists swarm across follow-up turns', async () => {
  const previous = { ...process.env };
  const root = await mkdtemp(path.join(os.tmpdir(), 'ag-swarm-runtime-'));
  const cwd = path.join(root, 'project');
  await mkdir(cwd);
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  await writeFile(process.env.DATABASE_PATH, '');
  process.env.CODEY_ANTIGRAVITY_HOME = path.join(root, 'google');
  process.env.CODEY_ANTIGRAVITY_DESKTOP_HOME = path.join(root, 'google-desktop');
  process.env.CODEY_ANTIGRAVITY_CONFIG = path.join(root, 'config.json');
  process.env.CODEY_ANTIGRAVITY_HOOKS = path.join(root, 'hooks.json');
  await writeFile(process.env.CODEY_ANTIGRAVITY_CONFIG, '{"apiKey":"test-credential"}');

  closeConnection();
  await initializeDatabase();
  sessionsDb.createAppSession('app-ag-swarm', 'antigravity', cwd, 'Swarm test');

  const capture = path.join(root, 'request.json');
  const runtime = createAntigravityRuntime({
    createBridge: (workspace, environment) => spawn(process.execPath, ['--import', loader, fixture], {
      cwd: workspace,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      env: {
        ...environment,
        TSX_TSCONFIG_PATH: fileURLToPath(new URL('../../../tsconfig.json', import.meta.url)),
        FAKE_ANTIGRAVITY_MODE: 'swarm',
        FAKE_ANTIGRAVITY_CAPTURE: capture,
      },
    }),
    startupTimeoutMs: 5_000,
    approvalTimeoutMs: 2_000,
  });

  let nativeId: string | null = null;
  const events: NormalizedMessage[] = [];
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => nativeId,
    resolveResumeModel: async (_id, requested) => requested ?? undefined,
    getProviderModels: async () => ({
      DEFAULT: 'gemini-4-carbon',
      OPTIONS: [{ value: 'gemini-4-carbon', label: 'Carbon', contextWindow: 1_000_000 }],
    }),
    isProviderInstalled: async () => true,
    normalizeMessage: () => [],
  };
  const writer = {
    send: (event: unknown) => { events.push(event as NormalizedMessage); },
    setSessionId: (id: string) => {
      nativeId = id;
      sessionsDb.assignProviderSessionId('app-ag-swarm', id);
    },
  };

  try {
    // 1. Explicit /swarm <task> turn
    await runtime.run('/swarm Audit auth module', { sessionId: 'app-ag-swarm', cwd }, writer, context);
    const firstReq = JSON.parse(await readFile(capture, 'utf8')) as AnyRecord;
    assert.equal(firstReq.swarm, true);
    assert.equal(firstReq.prompt, 'Audit auth module');
    assert.ok(Array.isArray(firstReq.skillsPaths) && firstReq.skillsPaths.includes(antigravitySwarmSkillsDir()));
    assert.match(String(firstReq.context), /You are the swarm coordinator/);

    // Worker step output must NOT leak into coordinator stream or history
    const streamedText = events
      .filter(event => event.kind === 'stream_delta' || event.kind === 'text')
      .map(event => event.content ?? '')
      .join('');
    assert.doesNotMatch(streamedText, /PRIVATE_WORKER_REPLY_MUST_NOT_LEAK/);

    // Pending `swarm` tool_start must receive a completed synthetic tool_result
    const swarmToolResult = events.find(event => event.kind === 'tool_result' && event.toolId === 'swarm-call-1');
    assert.ok(swarmToolResult, 'expected synthetic completion for native swarm tool call');
    assert.equal(swarmToolResult.isError, false);

    // Live swarm_update status notification emitted
    assert.ok(events.some(event => event.kind === 'status' && event.text === 'swarm_update'));

    // Persisted coordinator history stays clean (no leaked worker text)
    const history = await new AntigravitySessionsProvider().fetchHistory('app-ag-swarm', { limit: null });
    assert.equal(history.messages.some(m => String(m.content ?? '').includes('PRIVATE_WORKER_REPLY_MUST_NOT_LEAK')), false);

    // Swarm service reads the live SDK swarm created by the bridge
    const swarmQuery = await antigravitySwarmService.query('app-ag-swarm', 'auditor');
    assert.ok(swarmQuery.swarm);
    assert.equal(swarmQuery.swarm.source, 'sdk');
    assert.equal(swarmQuery.swarm.title, 'Parallel Audit');
    assert.equal(swarmQuery.swarm.posts.length, 2);
    assert.equal(swarmQuery.memberMessages?.[0]?.content, 'Audited auth middleware cleanly.');

    // 2. Follow-up turn without /swarm prefix automatically stays in native swarm mode
    events.length = 0;
    await runtime.run('Summarize what @auditor found', { sessionId: 'app-ag-swarm', cwd }, writer, context);
    const secondReq = JSON.parse(await readFile(capture, 'utf8')) as AnyRecord;
    assert.equal(secondReq.resume, true);
    assert.equal(secondReq.swarm, true);
    assert.ok(Array.isArray(secondReq.skillsPaths) && secondReq.skillsPaths.includes(antigravitySwarmSkillsDir()));
  } finally {
    await runtime.abort('app-ag-swarm');
    closeConnection();
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
    await rm(root, { recursive: true, force: true });
  }
});

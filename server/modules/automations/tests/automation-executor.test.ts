import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { executeAutomationRun } from '@/modules/automations/index.js';
import type { AutomationExecuteRequest, AutomationExecutorDependencies } from '@/modules/automations/index.js';
import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { readTaskInput } from '@/modules/project-home/index.js';
import { continueSession, startSession } from '@/modules/session-messages/index.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';
import type { ProviderRuntimeGateway } from '@/modules/websocket/index.js';
import { AppError } from '@/shared/index.js';

function createMemoryInboundDb() {
  const rows = new Map<string, { state: 'in_progress' | 'done' | 'unconfirmed'; result?: unknown }>();
  return {
    rows,
    claim(key: string, _sessionId: string) {
      const existing = rows.get(key);
      if (existing) {
        if (existing.state === 'done') return { state: 'done' as const, result: existing.result };
        return { state: existing.state };
      }
      rows.set(key, { state: 'in_progress' });
      return { state: 'new' as const };
    },
    complete(key: string, result: unknown) {
      rows.set(key, { state: 'done', result });
    },
    release(key: string) {
      const existing = rows.get(key);
      if (existing && existing.state !== 'done') {
        rows.delete(key);
      }
    },
  };
}

function createFakeRuntime(availableProviders: string[] = ['claude', 'codex', 'antigravity', 'opencode', 'cursor', 'gemini', 'acp-custom']): ProviderRuntimeGateway {
  const set = new Set(availableProviders);
  return {
    hasRuntime: (provider: string) => set.has(provider),
    run: async () => {},
    abort: async () => true,
    hasBackgroundWork: () => false,
    askSideQuestion: async () => ({ status: 'error', error: 'unused', answer: '' }),
    resolveToolApproval: () => {},
    getPendingApprovalsForSession: () => [],
  };
}

test('reuse_session continues an idle session, refuses busy sessions with 409, and recreates deleted/archived/mismatched sessions', async () => {
  const runtime = createFakeRuntime();
  const sessions = new Map<string, { session_id: string; provider: string; project_path: string | null; isArchived?: number; is_ephemeral?: number }>([
    ['sess-idle', { session_id: 'sess-idle', provider: 'claude', project_path: '/ws/proj', isArchived: 0 }],
    ['sess-archived', { session_id: 'sess-archived', provider: 'claude', project_path: '/ws/proj', isArchived: 1 }],
    ['sess-codex', { session_id: 'sess-codex', provider: 'codex', project_path: '/ws/proj', isArchived: 0 }],
  ]);

  const startedCalls: unknown[] = [];
  const continuedCalls: unknown[] = [];
  let busyId: string | null = null;

  const baseDeps = (): AutomationExecutorDependencies => ({
    inboundDb: createMemoryInboundDb(),
    getSessionById: (id) => sessions.get(id),
    isSessionBusy: (id) => id === busyId,
    startSession: async (input) => {
      startedCalls.push(input);
      return {
        sessionId: `new-${startedCalls.length}`,
        provider: input.provider,
        path: input.path,
        branch: input.branch,
        model: input.model ?? null,
        effort: input.effort ?? null,
      };
    },
    continueSession: async (input) => {
      continuedCalls.push(input);
      return {
        sessionId: input.sessionId,
        provider: sessions.get(input.sessionId)?.provider ?? 'claude',
        model: input.model ?? 'claude-sonnet-4-5',
        effort: input.effort ?? null,
      };
    },
  });

  // 1. Idle existing session -> continues it without starting a new session.
  const reused = await executeAutomationRun(
    {
      startId: 'arun-0000000000000001',
      mode: 'reuse_session',
      path: '/ws/proj',
      reuseSessionId: 'sess-idle',
      provider: 'claude',
      model: 'claude-sonnet-4-5',
      text: 'Check status',
    },
    { userId: 1, runtime },
    baseDeps(),
  );
  assert.equal(reused.reusedSession, true);
  assert.equal(reused.sessionId, 'sess-idle');
  assert.equal(reused.path, '/ws/proj');
  assert.equal(reused.worktreePath, null);
  assert.equal(reused.taskFolderPath, null);
  assert.equal(continuedCalls.length, 1);
  assert.equal(startedCalls.length, 0);

  // 2. Busy session -> 409 AUTOMATION_SESSION_BUSY, never interrupts active turn.
  busyId = 'sess-idle';
  await assert.rejects(
    executeAutomationRun(
      {
        startId: 'arun-0000000000000002',
        mode: 'reuse_session',
        path: '/ws/proj',
        reuseSessionId: 'sess-idle',
        provider: 'claude',
        text: 'Do not interrupt',
      },
      { userId: 1, runtime },
      baseDeps(),
    ),
    { code: 'AUTOMATION_SESSION_BUSY', statusCode: 409 },
  );
  busyId = null;

  // 3. Missing, archived, or provider-changed session -> automatically starts a new rolling session.
  for (const [index, reuseSessionId] of ['sess-missing', 'sess-archived', 'sess-codex', null].entries()) {
    const fresh = await executeAutomationRun(
      {
        startId: `arun-000000000000001${index}`,
        mode: 'reuse_session',
        path: '/ws/proj',
        reuseSessionId,
        provider: 'claude',
        workbenchProjectId: 'p-0123456789abcdef',
        text: 'Start rolling session',
      },
      { userId: 1, runtime },
      baseDeps(),
    );
    assert.equal(fresh.reusedSession, false);
    assert.equal(fresh.sessionId, `new-${index + 1}`);
  }
  assert.equal(startedCalls.length, 4);
});

test('new_worktree and new_task_folder modes pass branch/task to startSession and return dedicated paths', async () => {
  const runtime = createFakeRuntime();

  // new_worktree mode
  const worktreeResult = await executeAutomationRun(
    {
      startId: 'arun-0000000000000020',
      mode: 'new_worktree',
      path: '/ws/repo',
      branch: 'codey/auto-triage-20261217-ab12',
      workbenchProjectId: 'p-0123456789abcdef',
      provider: 'gemini',
      text: 'Triage new issues',
    },
    { userId: 1, runtime },
    {
      inboundDb: createMemoryInboundDb(),
      startSession: async (input) => {
        assert.equal(input.path, '/ws/repo');
        assert.equal(input.branch, 'codey/auto-triage-20261217-ab12');
        assert.equal(input.provider, 'gemini');
        return {
          sessionId: 'sess-wt-1',
          provider: input.provider,
          path: '/ws/repo-worktrees/codey-auto-triage-20261217-ab12',
          branch: input.branch,
          model: 'gemini-2.5-pro',
          effort: null,
        };
      },
    },
  );
  assert.deepEqual(worktreeResult, {
    sessionId: 'sess-wt-1',
    reusedSession: false,
    provider: 'gemini',
    path: '/ws/repo-worktrees/codey-auto-triage-20261217-ab12',
    branch: 'codey/auto-triage-20261217-ab12',
    worktreePath: '/ws/repo-worktrees/codey-auto-triage-20261217-ab12',
    taskFolderPath: null,
    model: 'gemini-2.5-pro',
    effort: null,
  });

  // new_task_folder mode with codey-auto-<n> and home resolution
  const task = readTaskInput({
    name: 'codey-auto-0042',
    branch: 'codey/auto-0042',
    title: 'Nightly dependency check',
    project: 'Voice Agent',
  });
  const taskResult = await executeAutomationRun(
    {
      startId: 'arun-0000000000000021',
      mode: 'new_task_folder',
      home: 'voice-agent',
      task,
      workbenchProjectId: 'p-0123456789abcdef',
      provider: 'acp-custom',
      text: 'Check dependencies',
    },
    { userId: 1, runtime },
    {
      inboundDb: createMemoryInboundDb(),
      resolveHome: async (segments) => path.join('/ws/home', ...segments),
      startSession: async (input) => {
        assert.equal(input.path, '/ws/home/voice-agent');
        assert.equal(input.task?.name, 'codey-auto-0042');
        assert.equal(input.branch, null);
        return {
          sessionId: 'sess-task-42',
          provider: input.provider,
          path: '/ws/home/voice-agent/tasks/codey-auto-0042',
          branch: 'codey/auto-0042',
          model: null,
          effort: null,
        };
      },
    },
  );
  assert.deepEqual(taskResult, {
    sessionId: 'sess-task-42',
    reusedSession: false,
    provider: 'acp-custom',
    path: '/ws/home/voice-agent/tasks/codey-auto-0042',
    branch: 'codey/auto-0042',
    worktreePath: null,
    taskFolderPath: '/ws/home/voice-agent/tasks/codey-auto-0042',
    model: null,
    effort: null,
  });
});

test('startId idempotency returns the cached result without re-executing, and releases failed claims for retry', async () => {
  const runtime = createFakeRuntime();
  const inboundDb = createMemoryInboundDb();
  let calls = 0;

  const request: AutomationExecuteRequest = {
    startId: 'arun-idempotent-0001',
    mode: 'new_worktree',
    path: '/ws/repo',
    branch: 'codey/auto-1',
    provider: 'claude',
    text: 'Run once',
  };

  const deps: AutomationExecutorDependencies = {
    inboundDb,
    startSession: async (input) => {
      calls += 1;
      return {
        sessionId: `sess-${calls}`,
        provider: input.provider,
        path: '/ws/repo-worktrees/codey-auto-1',
        branch: input.branch,
        model: null,
        effort: null,
      };
    },
  };

  const first = await executeAutomationRun(request, { userId: 1, runtime }, deps);
  const second = await executeAutomationRun(request, { userId: 1, runtime }, deps);
  assert.equal(calls, 1, 'duplicate startId must hit idempotency cache');
  assert.deepEqual(second, first);

  // Failed claim is released so retry can succeed.
  let shouldFail = true;
  const retryRequest: AutomationExecuteRequest = { ...request, startId: 'arun-retry-0002' };
  const retryDeps: AutomationExecutorDependencies = {
    inboundDb,
    startSession: async (input) => {
      if (shouldFail) {
        shouldFail = false;
        throw new AppError('Temporary failure', { code: 'SESSION_START_FAILED', statusCode: 409 });
      }
      return {
        sessionId: 'sess-recovered',
        provider: input.provider,
        path: '/ws/repo-worktrees/codey-auto-1',
        branch: input.branch,
        model: null,
        effort: null,
      };
    },
  };
  await assert.rejects(executeAutomationRun(retryRequest, { userId: 1, runtime }, retryDeps), { code: 'SESSION_START_FAILED' });
  const recovered = await executeAutomationRun(retryRequest, { userId: 1, runtime }, retryDeps);
  assert.equal(recovered.sessionId, 'sess-recovered');

  // In-progress claim rejects with 409.
  inboundDb.rows.set('auto:arun-busy-claim', { state: 'in_progress' });
  await assert.rejects(
    executeAutomationRun({ ...request, startId: 'arun-busy-claim' }, { userId: 1, runtime }, deps),
    { code: 'AUTOMATION_EXECUTE_IN_PROGRESS', statusCode: 409 },
  );
});

test('provider validation accepts any valid PROVIDER_ID backed by runtime.hasRuntime and unlocks startSession/continueSession for ACP providers', async (t) => {
  const runtime = createFakeRuntime(['claude', 'opencode', 'gemini', 'acp-local']);

  await assert.rejects(
    executeAutomationRun(
      { startId: 'arun-bad-prov-1', mode: 'reuse_session', path: '/ws', provider: 'BAD!', text: 'hi' },
      { userId: 1, runtime },
      { inboundDb: createMemoryInboundDb() },
    ),
    { code: 'AUTOMATION_EXECUTE_INVALID', statusCode: 400 },
  );

  await assert.rejects(
    executeAutomationRun(
      { startId: 'arun-missing-prov-1', mode: 'reuse_session', path: '/ws', provider: 'kiro', text: 'hi' },
      { userId: 1, runtime },
      { inboundDb: createMemoryInboundDb() },
    ),
    { code: 'AUTOMATION_PROVIDER_UNAVAILABLE', statusCode: 409 },
  );

  // Real DB + session-start integration verifying startSession & continueSession work for ACP providers.
  const dir = await mkdtemp(path.join(os.tmpdir(), 'codey-auto-acp-'));
  const previousDb = process.env.DATABASE_PATH;
  process.env.DATABASE_PATH = path.join(dir, 'auth.db');
  closeConnection();
  chatRunRegistry.clearAll();
  await initializeDatabase();
  t.after(async () => {
    chatRunRegistry.clearAll();
    closeConnection();
    if (previousDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDb;
    await rm(dir, { recursive: true, force: true });
  });

  const projectRoot = path.join(dir, 'workspace');
  await mkdir(projectRoot);
  const runs: Array<{ provider: string; command: string }> = [];
  const acpRuntime: ProviderRuntimeGateway = {
    hasRuntime: (provider: string) => provider === 'gemini' || provider === 'acp-local',
    run: async (provider, command) => {
      runs.push({ provider, command });
    },
    abort: async () => true,
    hasBackgroundWork: () => false,
    askSideQuestion: async () => ({ status: 'error', error: 'unused', answer: '' }),
    resolveToolApproval: () => {},
    getPendingApprovalsForSession: () => [],
  };

  const started = await startSession(
    { path: projectRoot, provider: 'acp-local', text: 'First ACP turn', branch: null, workbenchProjectId: null },
    { userId: 1, runtime: acpRuntime },
    {
      directory: async (value) => value,
      register: async () => {},
      createWorktree: async () => { throw new Error('unused'); },
      runTurn: async (turn) => {
        runs.push({ provider: sessionsDb.getSessionById(turn.sessionId)?.provider ?? '', command: turn.content });
        return { started: true, error: null };
      },
    },
  );
  assert.equal(started.provider, 'acp-local');
  assert.equal(runs.length, 1);

  const continued = await continueSession(
    { sessionId: started.sessionId, text: 'Second ACP turn' },
    { userId: 1, runtime: acpRuntime },
    {
      runTurn: async (turn) => {
        runs.push({ provider: sessionsDb.getSessionById(turn.sessionId)?.provider ?? '', command: turn.content });
        return { started: true, error: null };
      },
    },
  );
  assert.equal(continued.provider, 'acp-local');
  assert.equal(continued.sessionId, started.sessionId);
  assert.equal(runs.length, 2);
});

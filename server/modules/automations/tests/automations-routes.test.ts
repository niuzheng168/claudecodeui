import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';

import express from 'express';
import type { NextFunction, Request, Response } from 'express';

import { createAutomationsRoutes } from '@/modules/automations/index.js';
import type {
  AutomationExecuteRequest,
  AutomationPrecheckRequest,
} from '@/modules/automations/index.js';
import { createCodeyV1Routes } from '@/modules/session-messages/index.js';
import type { ProviderRuntimeGateway } from '@/modules/websocket/index.js';
import { AppError } from '@/shared/index.js';

type TestServerOptions = {
  authenticated?: boolean;
  userId?: number | null;
  onPrecheck?: (req: AutomationPrecheckRequest) => void;
  onExecute?: (req: AutomationExecuteRequest) => void;
};

async function withAutomationsServer(
  options: TestServerOptions,
  fn: (client: {
    post: (route: string, body: unknown) => Promise<{ status: number; body: any }>;
    get: (route: string) => Promise<{ status: number; body: any }>;
  }) => Promise<void>,
) {
  const runtime: ProviderRuntimeGateway = {
    hasRuntime: (provider: string) => ['claude', 'codex', 'gemini', 'acp-custom'].includes(provider),
    run: async () => {},
    abort: async () => true,
    hasBackgroundWork: () => false,
    askSideQuestion: async () => ({ status: 'error', error: 'unused', answer: '' }),
    resolveToolApproval: () => {},
    getPendingApprovalsForSession: () => [],
  };

  const app = express();
  const fakeAuth = (req: Request, res: Response, next: NextFunction) => {
    if (options.authenticated === false) {
      res.status(401).json({ error: 'Access denied. No token provided.' });
      return;
    }
    if (options.userId !== null) {
      (req as Request & { user?: { id: number } }).user = { id: options.userId ?? 1 };
    }
    next();
  };

  app.use(
    '/api/automations',
    fakeAuth,
    express.json(),
    createAutomationsRoutes({
      runtime,
      precheckRunner: async (req) => {
        options.onPrecheck?.(req);
        return {
          passed: true,
          exitCode: 0,
          timedOut: false,
          durationMs: 12,
          stdout: 'ok\n',
          stderr: '',
          output: 'ok\n',
          stdoutTruncated: false,
          stderrTruncated: false,
          truncated: false,
          error: null,
          resolvedCwd: req.cwd ?? '/ws/home/voice-agent',
        };
      },
      executor: async (req) => {
        options.onExecute?.(req);
        return {
          sessionId: 'sess-auto-1',
          reusedSession: req.mode === 'reuse_session' && Boolean(req.reuseSessionId),
          provider: req.provider,
          path: req.path ?? '/ws/home/voice-agent/tasks/codey-auto-0007',
          branch: req.branch ?? req.task?.branch ?? null,
          worktreePath: req.mode === 'new_worktree' ? '/ws/repo-worktrees/auto' : null,
          taskFolderPath: req.mode === 'new_task_folder' ? '/ws/home/voice-agent/tasks/codey-auto-0007' : null,
          model: req.model ?? null,
          effort: req.effort ?? null,
        };
      },
    }),
  );

  app.use('/api/codey/v1', fakeAuth, express.json(), createCodeyV1Routes({ runtime }));

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) {
      res.status(err.statusCode).json({
        success: false,
        error: { code: err.code, message: err.message, details: err.details },
      });
      return;
    }
    res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR', message: String(err) } });
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const base = `http://127.0.0.1:${address.port}`;

  const parse = async (response: globalThis.Response) => ({
    status: response.status,
    body: await response.json(),
  });

  try {
    await fn({
      post: async (route, body) =>
        parse(await fetch(`${base}${route}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })),
      get: async (route) => parse(await fetch(`${base}${route}`)),
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('automations routes enforce authentication and reject unauthenticated requests', async () => {
  await withAutomationsServer({ authenticated: false }, async ({ post }) => {
    const precheck = await post('/api/automations/precheck', { cwd: '/ws', command: 'echo hi' });
    assert.equal(precheck.status, 401);

    const execute = await post('/api/automations/execute', {
      startId: 'arun-0123456789abcdef',
      mode: 'reuse_session',
      path: '/ws',
      provider: 'claude',
      text: 'Hello',
    });
    assert.equal(execute.status, 401);
  });

  await withAutomationsServer({ authenticated: true, userId: null }, async ({ post }) => {
    const res = await post('/api/automations/precheck', { cwd: '/ws', command: 'echo hi' });
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'AUTOMATION_UNAVAILABLE');
  });
});

test('POST /api/automations/precheck validates request fields and forwards clean inputs', async () => {
  const seen: AutomationPrecheckRequest[] = [];
  await withAutomationsServer({ onPrecheck: (req) => seen.push(req) }, async ({ post }) => {
    const ok = await post('/api/automations/precheck', {
      cwd: '/ws/proj',
      command: 'git status --short',
      timeoutSeconds: 30,
      envMeta: { runId: 'arun-1234', automationId: 'auto-1234', triggerSource: 'scheduled' },
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.success, true);
    assert.equal(ok.body.data.passed, true);
    assert.equal(seen[0].runId, 'arun-1234');
    assert.equal(seen[0].automationId, 'auto-1234');
    assert.equal(seen[0].triggerSource, 'scheduled');
    assert.equal(seen[0].timeoutSeconds, 30);

    const badPayloads = [
      { command: 'echo hi' }, // missing cwd and home
      { cwd: '/ws/proj', command: '' },
      { cwd: '/ws/proj', command: 'echo hi', timeoutSeconds: 4 },
      { cwd: '/ws/proj', command: 'echo hi', timeoutSeconds: 121 },
      { cwd: '/ws/proj', command: 'echo hi', triggerSource: 'cron' },
      { cwd: '/ws/proj', command: 'echo hi', unsupported: true },
      { cwd: '/ws/proj', command: 'echo hi', envMeta: { PATH: '/evil' } },
    ];
    for (const payload of badPayloads) {
      const res = await post('/api/automations/precheck', payload);
      assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(payload)}`);
      assert.equal(res.body.error.code, 'AUTOMATION_PRECHECK_INVALID');
    }
  });
});

test('POST /api/automations/execute validates all three modes, ACP provider IDs, and 64KB prompt cap', async () => {
  const seen: AutomationExecuteRequest[] = [];
  await withAutomationsServer({ onExecute: (req) => seen.push(req) }, async ({ post }) => {
    const wt = await post('/api/automations/execute', {
      startId: 'arun-0123456789abcdef',
      mode: 'new_worktree',
      path: '/ws/repo',
      branch: 'codey/auto-daily-20261217-ab12',
      workbenchProjectId: 'p-0123456789abcdef',
      provider: 'gemini',
      text: 'Summarize open PRs',
    });
    assert.equal(wt.status, 200);
    assert.equal(wt.body.data.provider, 'gemini');
    assert.equal(wt.body.data.worktreePath, '/ws/repo-worktrees/auto');

    const taskRun = await post('/api/automations/execute', {
      startId: 'arun-1123456789abcdef',
      mode: 'new_task_folder',
      home: 'voice-agent',
      task: { name: 'codey-auto-0007', branch: 'codey/auto-0007', title: 'Audit logs' },
      provider: 'acp-custom',
      text: 'Run nightly audit',
    });
    assert.equal(taskRun.status, 200);
    assert.equal(taskRun.body.data.taskFolderPath, '/ws/home/voice-agent/tasks/codey-auto-0007');
    assert.equal(seen[1].task?.name, 'codey-auto-0007');

    const reuse = await post('/api/automations/execute', {
      startId: 'arun-2123456789abcdef',
      mode: 'reuse_session',
      reuseSessionId: 'sess-rolling-1',
      provider: 'claude',
      text: 'Follow up',
    });
    assert.equal(reuse.status, 200);
    assert.equal(reuse.body.data.reusedSession, true);

    const validBase = {
      startId: 'arun-3123456789abcdef',
      mode: 'reuse_session',
      path: '/ws/repo',
      provider: 'claude',
      text: 'Run',
    };
    const badPayloads = [
      { ...validBase, startId: 'short' },
      { ...validBase, mode: 'unknown_mode' },
      { ...validBase, provider: 'INVALID!' },
      { ...validBase, text: '' },
      { ...validBase, text: 'a'.repeat(64 * 1024 + 1) },
      { ...validBase, workbenchProjectId: 'not-a-project' },
      { ...validBase, branch: 'codey/nope' }, // forbidden in reuse_session
      { ...validBase, mode: 'new_worktree', path: '/ws/repo' }, // missing branch
      { ...validBase, mode: 'new_task_folder', path: '/ws/home' }, // missing task
      { ...validBase, mode: 'new_task_folder', path: '/ws/home', task: { name: 'bad-task', branch: 'codey/auto-1' } },
      { ...validBase, extraField: 123 },
    ];
    for (const payload of badPayloads) {
      const res = await post('/api/automations/execute', payload);
      assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(payload).slice(0, 100)}`);
      assert.equal(res.body.error.code, 'AUTOMATION_EXECUTE_INVALID');
    }
  });
});

test('GET /api/codey/v1/info advertises the automations feature and /sessions/start validates provider via PROVIDER_ID', async () => {
  await withAutomationsServer({}, async ({ get, post }) => {
    const info = await get('/api/codey/v1/info');
    assert.equal(info.status, 200);
    assert.ok(Array.isArray(info.body.data.features));
    assert.ok(info.body.data.features.includes('automations'), 'must advertise automations feature');

    const badProvider = await post('/api/codey/v1/sessions/start', {
      startId: 'start-0123456789',
      path: '/etc/codey',
      provider: 'NOT_VALID!',
      text: 'Hello',
    });
    assert.equal(badProvider.status, 400);
    assert.equal(badProvider.body.error.code, 'SESSION_START_INVALID');
  });
});

import { describe, expect, it, vi } from 'vitest';

import type { PortalAutomationsHost } from '@/modules/automations';
import { createPortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import type {
  AutomationCreatePayload,
  AutomationPrecheckTestResult,
  PortalApiClient,
  ProjectAutomation,
  ProjectAutomationRun,
} from '@/modules/workbench-shell/api/portalApi';
import { ApiRequestError } from '@/shared/api';

type RecordedCall = {
  url: string;
  init: RequestInit;
};

function createMockFetch(
  responder: (url: string, init: RequestInit) => Response | Promise<Response>,
) {
  const calls: RecordedCall[] = [];
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, init });
    return responder(url, init);
  });
  return { calls, fetchFn: fetchFn as unknown as typeof fetch };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const sampleRun: ProjectAutomationRun = {
  id: 'arun-1',
  automationId: 'auto-1',
  projectId: 'p-0123456789abcdef',
  triggerSource: 'manual',
  status: 'queued',
  nodeId: 'linux-gpu',
  createdAt: '2026-12-18T10:00:00.000Z',
};

const sampleAutomation: ProjectAutomation = {
  id: 'auto-1',
  projectId: 'p-0123456789abcdef',
  name: 'Nightly PR audit',
  description: 'Check open PRs',
  enabled: true,
  triggerType: 'cron',
  triggerConfig: { cronExpr: '0 9 * * 1-5', timezone: 'Asia/Shanghai' },
  targetNodeId: 'linux-gpu',
  executionMode: 'new_task_folder',
  provider: 'claude',
  promptTemplate: 'Audit all open PRs',
  activeRunId: null,
  lastRun: sampleRun,
};

describe('createPortalApiClient — Automation routes & Track 4 contract parity', () => {
  it('is structurally assignable to Track 4 PortalAutomationsHost', () => {
    const client: PortalApiClient = createPortalApiClient();
    const host: PortalAutomationsHost = client;
    expect(typeof host.automations.list).toBe('function');
    expect(typeof host.automations.rotateWebhookSecret).toBe('function');
  });

  it('covers all 10 /api/workbench/projects/:projectId/automations* routes with exact URLs, HTTP methods, headers, and payloads', async () => {
    const precheckResult: AutomationPrecheckTestResult = {
      passed: true,
      exitCode: 0,
      timedOut: false,
      durationMs: 42,
      stdout: 'ok\n',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      error: null,
      resolvedCwd: '/home/dev/proj',
    };

    const { calls, fetchFn } = createMockFetch((url, init) => {
      const method = init.method ?? 'GET';
      if (method === 'GET' && url.endsWith('/automations')) {
        return jsonResponse({ automations: [sampleAutomation] });
      }
      if (method === 'POST' && url.endsWith('/automations')) {
        return jsonResponse({ automation: sampleAutomation, webhookSecret: 'whsec_test_123' }, 201);
      }
      if (method === 'GET' && url.endsWith('/automations/auto-1')) {
        return jsonResponse({ automation: sampleAutomation });
      }
      if (method === 'PATCH' && url.endsWith('/automations/auto-1')) {
        return jsonResponse({ automation: { ...sampleAutomation, enabled: false } });
      }
      if (method === 'DELETE' && url.endsWith('/automations/auto-1')) {
        return jsonResponse({ deleted: true });
      }
      if (method === 'POST' && url.endsWith('/automations/auto-1/run')) {
        return jsonResponse({ run: sampleRun }, 202);
      }
      if (method === 'POST' && url.includes('/precheck-test')) {
        return jsonResponse(precheckResult);
      }
      if (method === 'GET' && url.includes('/automations/auto-1/runs/arun-1')) {
        return jsonResponse({ run: sampleRun });
      }
      if (method === 'GET' && url.includes('/automations/auto-1/runs')) {
        return jsonResponse({ runs: [sampleRun], nextBefore: '2026-12-18T09:00:00.000Z' });
      }
      if (method === 'POST' && url.endsWith('/automations/auto-1/webhook-secret/rotate')) {
        return jsonResponse({
          webhookSecret: 'whsec_rotated',
          webhookSecretPrefix: 'whsec_ro',
          previousExpiresAt: '2026-12-19T10:00:00.000Z',
        });
      }
      return jsonResponse({ error: 'unexpected route' }, 404);
    });

    const api = createPortalApiClient({ baseUrl: '/portal///', fetchFn });
    const pid = 'p-0123456789abcdef';
    const base = `/portal/api/workbench/projects/${pid}/automations`;

    // 1. GET list
    const listed = await api.automations.list(pid);
    expect(listed.automations).toHaveLength(1);
    expect(calls[0].url).toBe(base);
    expect(calls[0].init.method).toBe('GET');
    expect(calls[0].init.credentials).toBe('same-origin');
    expect(calls[0].init.cache).toBe('no-store');
    expect((calls[0].init.headers as Record<string, string>)['Content-Type']).toBeUndefined();

    // 2. GET single
    const single = await api.automations.get(pid, 'auto-1');
    expect(single.automation.id).toBe('auto-1');
    expect(calls[1].url).toBe(`${base}/auto-1`);
    expect(calls[1].init.method).toBe('GET');

    // 3. POST create (201)
    const createPayload: AutomationCreatePayload = {
      name: 'Webhook CI',
      triggerType: 'webhook',
      triggerConfig: {},
      targetNodeId: 'linux-gpu',
      executionMode: 'new_task_folder',
      provider: 'claude',
      promptTemplate: 'Handle {{webhook.payload}}',
    };
    const created = await api.automations.create(pid, createPayload);
    expect(created.webhookSecret).toBe('whsec_test_123');
    expect(calls[2].url).toBe(base);
    expect(calls[2].init.method).toBe('POST');
    expect((calls[2].init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
    expect(JSON.parse(String(calls[2].init.body))).toEqual(createPayload);

    // 4. PATCH update
    const updated = await api.automations.update(pid, 'auto-1', { enabled: false });
    expect(updated.automation.enabled).toBe(false);
    expect(calls[3].url).toBe(`${base}/auto-1`);
    expect(calls[3].init.method).toBe('PATCH');
    expect(JSON.parse(String(calls[3].init.body))).toEqual({ enabled: false });

    // 5. DELETE delete + remove alias
    const deleted = await api.automations.delete(pid, 'auto-1');
    expect(deleted).toEqual({ deleted: true });
    expect(calls[4].url).toBe(`${base}/auto-1`);
    expect(calls[4].init.method).toBe('DELETE');

    const removed = await api.automations.remove(pid, 'auto-1');
    expect(removed).toEqual({ deleted: true });
    expect(calls[5].url).toBe(`${base}/auto-1`);
    expect(calls[5].init.method).toBe('DELETE');

    // 6. POST runNow (202) with default and skipPrecheck
    const run1 = await api.automations.runNow(pid, 'auto-1');
    expect(run1.run.id).toBe('arun-1');
    expect(calls[6].url).toBe(`${base}/auto-1/run`);
    expect(calls[6].init.method).toBe('POST');
    expect(JSON.parse(String(calls[6].init.body))).toEqual({});

    await api.automations.runNow(pid, 'auto-1', { skipPrecheck: true });
    expect(JSON.parse(String(calls[7].init.body))).toEqual({ skipPrecheck: true });

    // 7. POST precheckTest + testPrecheck alias (including _draft and repoSubdir)
    const test1 = await api.automations.precheckTest(pid, '_draft', {
      command: 'git status --porcelain',
      timeoutSeconds: 30,
      targetNodeId: 'linux-gpu',
      executionMode: 'new_task_folder',
      repoSubdir: 'cloudcli',
    });
    expect(test1.passed).toBe(true);
    expect(calls[8].url).toBe(`${base}/_draft/precheck-test`);
    expect(calls[8].init.method).toBe('POST');
    expect(JSON.parse(String(calls[8].init.body))).toMatchObject({ repoSubdir: 'cloudcli' });

    const test2 = await api.automations.testPrecheck(pid, 'auto-1', {
      command: 'echo ok',
      targetNodeId: 'linux-gpu',
    });
    expect(test2.exitCode).toBe(0);
    expect(calls[9].url).toBe(`${base}/auto-1/precheck-test`);

    // 8. GET listRuns with and without pagination query params
    const runsDefault = await api.automations.listRuns(pid, 'auto-1');
    expect(runsDefault.runs).toHaveLength(1);
    expect(calls[10].url).toBe(`${base}/auto-1/runs`);

    const runsPaged = await api.automations.listRuns(pid, 'auto-1', {
      limit: 50,
      before: '2026-12-18T10:00:00.000Z',
    });
    expect(runsPaged.nextBefore).toBe('2026-12-18T09:00:00.000Z');
    expect(calls[11].url).toBe(
      `${base}/auto-1/runs?limit=50&before=${encodeURIComponent('2026-12-18T10:00:00.000Z')}`,
    );

    // 9. GET getRun
    const runDetail = await api.automations.getRun(pid, 'auto-1', 'arun-1');
    expect(runDetail.run.nodeId).toBe('linux-gpu');
    expect(calls[12].url).toBe(`${base}/auto-1/runs/arun-1`);
    expect(calls[12].init.method).toBe('GET');

    // 10. POST rotateWebhookSecret
    const rotated = await api.automations.rotateWebhookSecret(pid, 'auto-1', { graceHours: 0 });
    expect(rotated.webhookSecret).toBe('whsec_rotated');
    expect(calls[13].url).toBe(`${base}/auto-1/webhook-secret/rotate`);
    expect(calls[13].init.method).toBe('POST');
    expect(JSON.parse(String(calls[13].init.body))).toEqual({ graceHours: 0 });
  });
});

describe('createPortalApiClient — Core Portal endpoints & error handling', () => {
  it('builds URLs, query parameters, and headers for workbench, messages, settings, nodeData, and admin', async () => {
    const { calls, fetchFn } = createMockFetch(() => jsonResponse({ ok: true }));
    const api = createPortalApiClient({ fetchFn });

    const session = { nodeId: 'node-a', sessionId: 'sess-1' };
    await api.auth.session();
    await api.nodes.list();
    await api.projects.pullRequests('p/1', { active: true, refresh: true });
    await api.projects.pullRequests('p/1', { refresh: false });
    await api.projects.plans('p1', { refresh: true });
    await api.projects.data.create('p1', 'memory', { title: 'Note' });
    await api.projects.memory.rollbackMaintenance('p1', 'mrun-1');
    await api.ado.runLink('p1', 'link-1', { force: true });
    await api.sessions.place([{ ...session, projectId: null }]);
    await api.pins.update({ sessions: [session], pinned: true });
    await api.unwatched.update([session], true);
    await api.mainNode.set('node-a');
    await api.activity.summaries('node-a', 'sess-1');
    await api.activity.markReads([{ ...session, at: 1234 }], { keepalive: true });
    await api.messages.send({ to: 'alice', text: 'hi' }, 'idem-123');
    await api.messages.decide('msg-1', 'accept');
    await api.grants.list({ role: 'user' });
    await api.grants.revoke('grant-1');
    await api.grants.session('grant-1');
    await api.settings.security.changePassword('old', 'new');
    await api.nodeData.get('node-a', 'usage/summary');
    await api.admin.request('audit-log', { method: 'GET' });

    expect(calls.map((c) => `${c.init.method} ${c.url}`)).toEqual([
      'GET /portal-auth/session',
      'GET /api/cloudcli/nodes',
      'GET /api/workbench/projects/p%2F1/pull-requests?active=1&refresh=1',
      'GET /api/workbench/projects/p%2F1/pull-requests',
      'GET /api/workbench/projects/p1/plans?drawn=1&refresh=1',
      'POST /api/workbench/projects/p1/memory',
      'POST /api/workbench/projects/p1/memory/maintenance/runs/mrun-1/rollback',
      'POST /api/workbench/projects/p1/ado/links/link-1/run',
      'PUT /api/workbench/sessions',
      'PUT /api/workbench/pins',
      'PUT /api/workbench/unwatched',
      'PUT /api/workbench/main-node',
      'GET /api/workbench/activity/summaries?node=node-a&session=sess-1',
      'PUT /api/workbench/reads',
      'POST /api/v1/messages',
      'POST /api/v1/messages/msg-1/accept',
      'GET /api/v1/grants?role=user',
      'DELETE /api/v1/grants/grant-1',
      'GET /api/v1/shared/grant-1',
      'POST /api/settings/password',
      'GET /api/node-data/node-a/usage/summary',
      'GET /api/admin/audit-log',
    ]);
    const body = (path: string) => JSON.parse(String(calls.find((call) => call.url.endsWith(path))?.init.body)) as unknown;
    expect(body('/api/workbench/sessions')).toEqual({ sessions: [{ ...session, projectId: null }] });
    expect(body('/api/workbench/pins')).toEqual({ sessions: [session], pinned: true });
    expect(body('/api/workbench/unwatched')).toEqual({ sessions: [session], unwatched: true });
    expect(body('/api/workbench/main-node')).toEqual({ nodeId: 'node-a' });
    // Marks go out while the page closes.
    expect(calls.find((call) => call.url === '/api/workbench/reads')?.init.keepalive).toBe(true);

    // Idempotency-Key forwarded on messages.send
    expect(calls.find((call) => call.url === '/api/v1/messages')?.init.headers).toMatchObject({ 'Idempotency-Key': 'idem-123' });
  });

  it('invokes onUnauthorized on 401 and parses both workbench string errors and structured Portal error envelopes', async () => {
    const onUnauthorized = vi.fn();
    let scenario = 0;

    const { fetchFn } = createMockFetch(() => {
      scenario += 1;
      if (scenario === 1) {
        return jsonResponse({ error: '需要登录' }, 401);
      }
      if (scenario === 2) {
        return jsonResponse(
          { error: '该自动化已有进行中的运行', code: 'AUTOMATION_RUN_ACTIVE', activeRunId: 'arun-99' },
          409,
        );
      }
      if (scenario === 3) {
        return jsonResponse({ error: { code: 'NOT_FOUND', message: 'Grant missing' } }, 404);
      }
      if (scenario === 4) {
        return new Response(null, { status: 204 });
      }
      return new Response('Bad Gateway', { status: 502 });
    });

    const api = createPortalApiClient({ fetchFn, onUnauthorized });

    // 1. 401 calls onUnauthorized and throws ApiRequestError
    await expect(api.auth.session()).rejects.toMatchObject({
      name: 'ApiRequestError',
      status: 401,
      message: '需要登录',
    });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);

    // 2. Workbench string error envelope preserves message, code, and activeRunId details
    let conflictErr: unknown;
    try {
      await api.automations.runNow('p1', 'auto-1');
    } catch (err) {
      conflictErr = err;
    }
    expect(conflictErr).toBeInstanceOf(ApiRequestError);
    expect((conflictErr as ApiRequestError).status).toBe(409);
    expect((conflictErr as ApiRequestError).code).toBe('AUTOMATION_RUN_ACTIVE');
    expect((conflictErr as ApiRequestError).message).toBe('该自动化已有进行中的运行');
    expect((conflictErr as ApiRequestError).details).toMatchObject({ activeRunId: 'arun-99' });

    // 3. Structured Portal error envelope
    await expect(api.grants.revoke('missing')).rejects.toMatchObject({
      status: 404,
      code: 'NOT_FOUND',
      message: 'Grant missing',
    });

    // 4. 204 No Content resolves to null
    expect(await api.request('/api/noop')).toBeNull();

    // 5. Non-JSON 502 falls back cleanly
    await expect(api.request('/api/broken')).rejects.toMatchObject({
      status: 502,
      message: 'Request failed (502)',
    });
  });

  it('gives up on a request that is never answered', async () => {
    vi.useFakeTimers();
    try {
      const fetchFn = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      })) as unknown as typeof fetch;
      const answer = createPortalApiClient({ fetchFn }).nodes.list();
      const failed = expect(answer).rejects.toMatchObject({ code: 'TIMEOUT', message: '请求超时，请稍后再试' });
      await vi.advanceTimersByTimeAsync(60_000);
      await failed;
    } finally {
      vi.useRealTimers();
    }
  });
});

import assert from 'node:assert/strict';
import test from 'node:test';

import { createAntigravityGateway } from '@/modules/providers/list/antigravity/antigravity-gateway.service.js';
import { AntigravityProviderAuth } from '@/modules/providers/list/antigravity/antigravity-auth.provider.js';
import { AntigravityProviderModels } from '@/modules/providers/list/antigravity/antigravity-models.provider.js';

const row = (id = 'gemini-4-carbon') => ({
  id, name: id, supported_endpoints: ['/chat/completions'],
  capabilities: { supports: { reasoning_effort: ['low', 'medium', 'high'] },
    limits: { max_context_window_tokens: 1_000_000 } },
});
const environment = () => ({
  CODEY_MANAGED: 'true', CODEY_MODEL_API_KEY: 'private-proxy-key', CODEY_MODEL_BASE_URL: 'http://127.0.0.1:4144',
  GEMINI_API_KEY: 'must-not-use', CODEY_ANTIGRAVITY_CONFIG: '/broken/direct-google.json',
});

test('managed Google models and auth come from the proxy, not hardcoded IDs or Google credentials', async () => {
  const gateway = createAntigravityGateway({ environment, fetch: async (url, init) => {
    assert.equal(url, 'http://127.0.0.1:4144/models');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer private-proxy-key');
    assert.equal(init?.redirect, 'error');
    return Response.json({ data: [row('gemini-3.8-flash'), row(), row(),
      row('gpt-not-google'), { ...row('gemini-disabled'), policy: { state: 'disabled' } },
      { ...row('gemini-responses'), supported_endpoints: ['/responses'] },
      { ...row('gemini-hidden'), model_picker_enabled: false }] });
  } });
  const models = await new AntigravityProviderModels(gateway).getSupportedModels();
  assert.deepEqual(models.OPTIONS.map(model => model.value), ['gemini-4-carbon', 'gemini-3.8-flash']);
  assert.equal(models.modelApiManaged, true);
  assert.equal(models.OPTIONS[0].contextWindow, 1_000_000);
  assert.equal(await gateway.getContextWindow('gemini-4-carbon'), 1_000_000);
  assert.equal(await gateway.getContextWindow('gemini-unknown'), undefined);
  const auth = new AntigravityProviderAuth(gateway);
  auth.checkInstalled = () => ({ installed: true, version: '0.1.23', exitCode: 0 });
  const status = await auth.getStatus();
  assert.equal(status.authenticated, true);
  assert.equal(status.method, 'codey_model_api');
  assert.equal(JSON.stringify(status).includes('private-proxy-key'), false);
  await assert.rejects(() => gateway.open('gemini-4-carbon', 'extra_high'), /thinking level/);
  await assert.rejects(() => gateway.open('gemini-absent'), /proxy does not offer/);
});

test('empty, denied and unavailable proxy catalogs never fall back to Google login or static models', async () => {
  for (const response of [Response.json({ data: [] }), new Response('', { status: 401 }),
    Response.json({ unexpected: true }), new Response('private-proxy-key is not JSON')]) {
    const gateway = createAntigravityGateway({ environment, fetch: async () => response.clone() });
    const auth = new AntigravityProviderAuth(gateway);
    auth.checkInstalled = () => ({ installed: true, version: '0.1.23', exitCode: 0 });
    const status = await auth.getStatus();
    assert.equal(status.authenticated, false);
    assert.doesNotMatch(status.error!, /Run codey antigravity login/);
    assert.doesNotMatch(JSON.stringify(status), /private-proxy-key/);
    await assert.rejects(() => gateway.open('gemini-4-carbon'));
  }
});

test('unsafe gateway URLs or missing credentials cannot forward model requests', async () => {
  for (const env of [{ CODEY_MANAGED: 'true' }, ...[
    'http://remote.invalid', 'https://user:pass@example.com', 'https://example.com?token=secret', 'file:///private',
  ].map(url => ({ ...environment(), CODEY_MODEL_BASE_URL: url }))]) {
    const gateway = createAntigravityGateway({ environment: () => env, fetch: async () => {
      throw new Error('Must not fetch an invalid target');
    } });
    await assert.rejects(() => gateway.getModels(), /Codey/);
  }
});

test('Copilot xhigh reasoning_effort is exposed as extra_high and forwarded as xhigh upstream', async t => {
  const requests: Record<string, unknown>[] = [];
  const gateway = createAntigravityGateway({ environment, fetch: async (url, init) => {
    if (String(url).endsWith('/models')) {
      return Response.json({
        data: [{
          ...row('gemini-4-neon'),
          capabilities: {
            supports: { reasoning_effort: ['low', 'medium', 'high', 'xhigh'] },
            limits: { max_context_window_tokens: 1_048_576 },
          },
        }],
      });
    }
    requests.push(JSON.parse(String(init?.body)));
    assert.equal(new Headers(init?.headers).get('x-session-affinity'), 'native-google');
    const sse = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`;
    return new Response(sse, { headers: { 'Content-Type': 'text/event-stream' } });
  } });
  const models = await gateway.getModels();
  assert.deepEqual(models.OPTIONS[0].effort?.values.map(v => v.value), ['low', 'medium', 'high', 'extra_high']);
  const bridge = await gateway.open('gemini-4-neon', 'extra_high', 'native-google');
  t.after(() => bridge.close());
  const response = await fetch(`${bridge.credentials.baseUrl}/v1beta/models/gemini-4-neon:generateContent`, {
    method: 'POST', headers: { 'x-goog-api-key': bridge.credentials.apiKey },
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
  });
  assert.equal(response.status, 200);
  await response.text();
  assert.equal(requests[0].reasoning_effort, 'xhigh');
});

test('open() reuses cached catalog and serves stale catalog without blocking on a slow /models refresh', async t => {
  let modelCalls = 0;
  let releaseStaleRefresh: ((value: Response) => void) | undefined;
  const gateway = createAntigravityGateway({
    environment,
    fetch: async url => {
      if (String(url).endsWith('/models')) {
        modelCalls += 1;
        if (modelCalls === 1) {
          return Response.json({
            data: [{
              ...row('gemini-4-neon'),
              capabilities: {
                supports: { reasoning_effort: ['low', 'medium', 'high', 'xhigh'] },
                limits: { max_context_window_tokens: 1_048_576 },
              },
            }],
          });
        }
        return new Promise<Response>(resolve => {
          releaseStaleRefresh = resolve;
        });
      }
      throw new Error(`Unexpected fetch: ${String(url)}`);
    },
  });

  const originalNow = Date.now;
  let now = 2_000_000;
  Date.now = () => now;
  t.after(() => { Date.now = originalNow; });

  const first = await gateway.open('gemini-4-neon', 'extra_high');
  t.after(() => first.close());
  assert.equal(modelCalls, 1);

  // Within 60s TTL: open() must not hit /models again.
  const second = await gateway.open('gemini-4-neon', 'extra_high');
  t.after(() => second.close());
  assert.equal(modelCalls, 1);

  // Past 60s TTL: open() still succeeds immediately while /models refreshes in background.
  now += 61_000;
  const third = await gateway.open('gemini-4-neon', 'extra_high');
  t.after(() => third.close());
  assert.equal(modelCalls, 2);
  assert.ok(releaseStaleRefresh, 'stale open() should trigger a background /models refresh');
  releaseStaleRefresh!(Response.json({ data: [row('gemini-4-neon')] }));
});

test('getModels() reports timeout distinctly on cold cache and falls back to previous catalog on timeout', async () => {
  const timeoutError = () => {
    const err = new Error('The operation was aborted due to timeout');
    err.name = 'TimeoutError';
    return err;
  };

  const coldGateway = createAntigravityGateway({
    environment,
    fetch: async () => { throw timeoutError(); },
  });
  await assert.rejects(() => coldGateway.getModels(), /timed out while listing models/i);

  let calls = 0;
  const warmGateway = createAntigravityGateway({
    environment,
    fetch: async () => {
      calls += 1;
      if (calls === 1) return Response.json({ data: [row('gemini-4-neon')] });
      throw timeoutError();
    },
  });
  const initial = await warmGateway.getModels();
  assert.deepEqual(initial.OPTIONS.map(m => m.value), ['gemini-4-neon']);
  const fallback = await warmGateway.getModels();
  assert.deepEqual(fallback.OPTIONS.map(m => m.value), ['gemini-4-neon']);
});


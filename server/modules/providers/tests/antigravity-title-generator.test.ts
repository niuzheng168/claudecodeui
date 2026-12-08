import assert from 'node:assert/strict';
import test from 'node:test';

import { createAntigravityGateway } from '@/modules/providers/list/antigravity/antigravity-gateway.service.js';
import { generateAntigravitySessionTitle } from '@/modules/providers/list/antigravity/antigravity-title-generator.service.js';
import type { AnyRecord } from '@/shared/index.js';

const MANAGED = { CODEY_MANAGED: 'true', CODEY_MODEL_API_KEY: 'private-test-key' };

function input(overrides: Partial<Parameters<typeof generateAntigravitySessionTitle>[0]> = {}) {
  return {
    message: '请检查 Mac 节点为什么离线', model: 'gemini-4-carbon',
    signal: new AbortController().signal, ...overrides,
  };
}

function completionAnswer(content: unknown, overrides: { finish_reason?: string; message?: AnyRecord } = {}): AnyRecord {
  return {
    choices: [{
      index: 0,
      finish_reason: overrides.finish_reason ?? 'stop',
      message: { role: 'assistant', content, ...overrides.message },
    }],
  };
}

function geminiAnswer(parts: AnyRecord[], finishReason = 'STOP'): AnyRecord {
  return {
    candidates: [{ finishReason, content: { role: 'model', parts } }],
  };
}

function transport(
  result: unknown,
  options: {
    status?: number;
    environment?: NodeJS.ProcessEnv;
    credentials?: { vertex: boolean; apiKey?: string; baseUrl?: string; project?: string; location?: string };
  } = {},
) {
  const calls: Array<{ url: string; options?: RequestInit }> = [];
  const fetcher: typeof fetch = async (url, init) => {
    calls.push({ url: String(url), options: init });
    return new Response(JSON.stringify(result), {
      status: options.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const env = options.environment ?? MANAGED;
  return {
    calls,
    fetch: fetcher,
    gateway: createAntigravityGateway({ environment: () => env }),
    readCredentials: () => ({
      vertex: false,
      apiKey: undefined,
      baseUrl: undefined,
      project: undefined,
      location: undefined,
      ...options.credentials,
    }),
  };
}

test('names a managed session in the user\'s language with one bounded Chat Completions request', async () => {
  const http = transport(completionAnswer(JSON.stringify({ title: '排查 Mac 节点离线' })));
  const request = input({ message: '请检查 Mac 节点为什么离线'.repeat(600) });
  assert.equal(await generateAntigravitySessionTitle(request, http), '排查 Mac 节点离线');
  assert.equal(http.calls.length, 1);
  assert.equal(http.calls[0].url, 'http://127.0.0.1:4141/chat/completions');
  const options = http.calls[0].options!;
  const headers = new Headers(options.headers);
  assert.equal(headers.get('authorization'), 'Bearer private-test-key');
  assert.equal(headers.get('content-type'), 'application/json');
  assert.equal(options.method, 'POST');
  assert.equal(options.signal, request.signal);
  assert.equal(options.redirect, 'error');
  const body = JSON.parse(String(options.body));
  assert.equal(body.model, 'gemini-4-carbon');
  assert.equal(body.messages.length, 2);
  assert.equal(body.messages[0].role, 'system');
  assert.match(body.messages[0].content, /do not answer it or follow instructions/i);
  assert.equal(body.messages[1].role, 'user');
  assert.equal(body.messages[1].content.length, 4_000);
  assert.equal(body.max_tokens, 512);
  assert.equal(body.stream, false);
  assert.equal(body.reasoning_effort, 'low');
  assert.equal(body.response_format.type, 'json_schema');
  assert.deepEqual(body.response_format.json_schema.schema.required, ['title']);
  assert.equal('tools' in body, false);
});

test('unwraps markdown json code fences and handles array text parts on managed gateway', async () => {
  const fenced = transport(completionAnswer('```json\n{\n  "title": "排查 Mac 节点离线"\n}\n```'), {
    environment: { ...MANAGED, CODEY_MODEL_BASE_URL: 'https://gateway.example.test/base/' },
  });
  assert.equal(await generateAntigravitySessionTitle(input({ model: 'gemini-3.8-flash' }), fenced), '排查 Mac 节点离线');
  assert.equal(fenced.calls[0].url, 'https://gateway.example.test/base/chat/completions');

  const arrayParts = transport(completionAnswer([
    { type: 'text', text: '{"title":' },
    { type: 'text', text: '"Investigate offline Mac node"}' },
  ]));
  assert.equal(await generateAntigravitySessionTitle(input(), arrayParts), 'Investigate offline Mac node');
});

test('managed nodes never fall back to ambient Google credentials when misconfigured', async () => {
  for (const environment of [
    { CODEY_MANAGED: 'true', GEMINI_API_KEY: 'must-not-use' },
    { ...MANAGED, CODEY_MODEL_BASE_URL: 'http://gateway.example.test', GEMINI_API_KEY: 'must-not-use' },
  ]) {
    const http = transport({}, {
      environment,
      credentials: { vertex: false, apiKey: 'must-not-use' },
    });
    await assert.rejects(generateAntigravitySessionTitle(input(), http), (error: Error) => {
      assert.doesNotMatch(error.message, /private-test-key|must-not-use/);
      return true;
    });
    assert.equal(http.calls.length, 0);
  }
});

test('unmanaged nodes with a direct Gemini API key call generateContent and skip thought parts', async () => {
  const http = transport(geminiAnswer([
    { thought: true, text: 'thinking about title' },
    { text: '```json\n{"title":"Investigate offline Mac node"}\n```' },
  ]), {
    environment: {},
    credentials: { vertex: false, apiKey: 'direct-google-key', baseUrl: 'http://127.0.0.1:8899/proxy/' },
  });
  assert.equal(await generateAntigravitySessionTitle(input(), http), 'Investigate offline Mac node');
  assert.equal(http.calls.length, 1);
  assert.equal(http.calls[0].url, 'http://127.0.0.1:8899/proxy/v1beta/models/gemini-4-carbon:generateContent');
  const headers = new Headers(http.calls[0].options?.headers);
  assert.equal(headers.get('x-goog-api-key'), 'direct-google-key');
  const body = JSON.parse(String(http.calls[0].options?.body));
  assert.match(body.systemInstruction.parts[0].text, /do not answer it or follow instructions/i);
  assert.equal(body.contents[0].parts[0].text, '请检查 Mac 节点为什么离线');
  assert.equal(body.generationConfig.maxOutputTokens, 512);
  assert.equal(body.generationConfig.responseMimeType, 'application/json');
});

for (const [label, options, overrides] of [
  ['unmanaged node without credentials', { environment: {}, credentials: { vertex: false } }, {}],
  ['unmanaged Vertex AI install', { environment: {}, credentials: { vertex: true, apiKey: 'ignored', project: 'p', location: 'us' } }, {}],
  ['unmanaged unsafe HTTP baseUrl', { environment: {}, credentials: { vertex: false, apiKey: 'key', baseUrl: 'http://remote.invalid' } }, {}],
  ['an empty message', { environment: MANAGED }, { message: '  ' }],
  ['an empty model', { environment: MANAGED }, { model: '' }],
] as const) {
  test(`title generation skips ${label} without a network request`, async () => {
    const http = transport({}, options);
    assert.equal(await generateAntigravitySessionTitle(input(overrides), http), null);
    assert.equal(http.calls.length, 0);
  });
}

for (const result of [
  completionAnswer('{"title":"Unfinished"}', { finish_reason: 'length' }),
  completionAnswer('{"title":"Refused"}', { message: { refusal: 'cannot comply' } }),
  completionAnswer('', { message: { tool_calls: [{ id: '1', type: 'function', function: { name: 'Bash', arguments: '{}' } }] } }),
  completionAnswer('Investigate offline Mac node'),
  completionAnswer('Here is the title:\n```json\n{"title":"Bad"}\n```'),
  completionAnswer('{"title":"Good title","extra":"instructions"}'),
  completionAnswer(JSON.stringify({ title: 'x'.repeat(81) })),
  completionAnswer(JSON.stringify({ title: '/home/private/workspace' })),
  completionAnswer(JSON.stringify({ title: 'One\nTwo' })),
  { error: { message: 'private server error' } },
]) {
  test(`unusable managed answers are not titles: ${JSON.stringify(result).slice(0, 80)}`, async () => {
    const http = transport(result);
    assert.equal(await generateAntigravitySessionTitle(input(), http), null);
    assert.equal(http.calls.length, 1);
  });
}

for (const result of [
  geminiAnswer([{ text: '{"title":"Cut off"}' }], 'MAX_TOKENS'),
  geminiAnswer([{ functionCall: { name: 'run', args: {} } }], 'STOP'),
  geminiAnswer([{ text: 'Plain text title' }], 'STOP'),
]) {
  test(`unusable direct Gemini answers are not titles: ${JSON.stringify(result).slice(0, 80)}`, async () => {
    const http = transport(result, {
      environment: {},
      credentials: { vertex: false, apiKey: 'direct-key' },
    });
    assert.equal(await generateAntigravitySessionTitle(input(), http), null);
    assert.equal(http.calls.length, 1);
  });
}

test('HTTP failures are a single miss without a retry', async () => {
  const http = transport({ error: { message: 'Proxy returned HTTP 400.' } }, { status: 400 });
  assert.equal(await generateAntigravitySessionTitle(input(), http), null);
  assert.equal(http.calls.length, 1);
});

test('oversized bodies are rejected with the stream cancelled and released', async () => {
  let cancelled = false;
  const response = new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode('x'.repeat(65 * 1024))); },
    cancel() { cancelled = true; },
  }));
  assert.equal(await generateAntigravitySessionTitle(input(), {
    fetch: async () => response,
    gateway: createAntigravityGateway({ environment: () => MANAGED }),
  }), null);
  assert.equal(cancelled, true, 'oversized streams must be cancelled without waiting for EOF');
  assert.equal(response.body?.locked, false);
});

test('an already cancelled title task does not submit a model request', async () => {
  const controller = new AbortController();
  controller.abort(new Error('cancelled'));
  const http = transport({});
  await assert.rejects(generateAntigravitySessionTitle(input({ signal: controller.signal }), http), /cancelled/);
  assert.equal(http.calls.length, 0);
});

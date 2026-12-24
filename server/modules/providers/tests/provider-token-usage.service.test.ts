import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import {
  createProviderTokenUsageService,
  readClaudeSessionTokens,
  readCodexTokenUsage,
  summarizeClaudeTokenUsage,
} from '@/modules/providers/services/provider-token-usage.service.js';
import { AppError } from '@/shared/index.js';

function createSessionRow(overrides: Record<string, unknown> = {}) {
  return {
    session_id: 'app-session',
    provider: 'claude',
    provider_session_id: 'provider-session',
    project_path: null,
    jsonl_path: null,
    custom_name: null,
    custom_name_source: 'auto' as const,
    legacy_custom_name: null,
    model: null,
    effort: null,
    permission_mode: null,
    forked_from_session_id: null,
    parent_session_id: null,
    parent_detached: 0,
    isArchived: 0,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

test('Google SDK usage reports cumulative spend without inventing current context occupancy', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'provider-token-usage-google-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'messages.jsonl');
  await writeFile(file, JSON.stringify({
    kind: 'status', text: 'antigravity_usage',
    googleUsage: { prompt_token_count: 200, candidates_token_count: 40, thoughts_token_count: 10,
      cached_content_token_count: 100, total_token_count: 250 },
  }));
  const service = createProviderTokenUsageService({
    getSessionById: () => createSessionRow({ provider: 'antigravity', jsonl_path: file }),
  });
  const usage = await service.getSessionTokenUsage('app-session');
  assert.equal(usage.sessionTokens, 250);
  assert.equal(usage.contextUsageAvailable, false);
  assert.equal(usage.cacheReadTokens, 100);
});

test('Copilot usage reports the current context and everything the session and its agents spent', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'provider-token-usage-copilot-'));
  const previousHome = process.env.COPILOT_HOME;
  process.env.COPILOT_HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.COPILOT_HOME;
    else process.env.COPILOT_HOME = previousHome;
    return rm(home, { recursive: true, force: true });
  });
  const nativeId = '26f4e54c-14d8-4cb0-a8fc-73e1747fb626';
  const record = (id: string, usage: Record<string, number>, agentId?: string) => JSON.stringify({
    type: 'session.usage_record', data: { usage }, id, timestamp: '2026-12-24T09:00:00.000Z', ...(agentId ? { agentId } : {}),
  });
  const directory = path.join(home, 'session-state', nativeId);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'events.jsonl'), [
    record('1', { inputTokens: 1000, outputTokens: 50, cacheReadTokens: 400, cacheWriteTokens: 0, maxPromptTokens: 272_000 }),
    record('2', { inputTokens: 300, outputTokens: 20, maxPromptTokens: 128_000 }, 'agent-1'),
    record('3', { inputTokens: 2000, outputTokens: 100, cacheReadTokens: 1500, cacheWriteTokens: 100, maxPromptTokens: 272_000 }),
    '{"type":"session.usage_rec',
  ].join('\n'));

  // The transcript is found by the session's native ID before the indexer has seen it.
  const service = createProviderTokenUsageService({
    getSessionById: () => createSessionRow({ provider: 'copilot', provider_session_id: nativeId }),
  });
  assert.deepEqual(await service.getSessionTokenUsage('app-session'), {
    used: 2100,
    total: 272_000,
    sessionTokens: 3470,
    inputTokens: 2000,
    outputTokens: 100,
    cacheReadTokens: 1500,
    cacheCreationTokens: 100,
    cacheTokens: 1600,
    breakdown: { input: 2000, output: 100 },
  });

  const missing = createProviderTokenUsageService({
    getSessionById: () => createSessionRow({ provider: 'copilot', provider_session_id: '11111111-1111-4111-8111-111111111111' }),
  });
  const nothing = await missing.getSessionTokenUsage('app-session');
  assert.deepEqual([nothing.used, nothing.sessionTokens, nothing.contextUsageAvailable], [0, 0, false]);
});

test('token usage lookup requires only the app-facing session id for Claude', async () => {
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'provider-token-usage-claude-'));
  const sessionFilePath = path.join(tempDirectory, 'provider-session.jsonl');

  try {
    await writeFile(sessionFilePath, [
      JSON.stringify({
        type: 'assistant',
        message: { id: 'msg_1', usage: { input_tokens: 40, output_tokens: 8 } },
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'msg_2',
          usage: {
            input_tokens: 100,
            cache_read_input_tokens: 20,
            cache_creation_input_tokens: 5,
            output_tokens: 30,
          },
        },
      }),
      '{incomplete',
    ].join('\n'));

    const service = createProviderTokenUsageService({
      getSessionById: () => createSessionRow({ jsonl_path: sessionFilePath, model: 'claude-opus-5.5' }),
      // A managed catalog reports the session model's own window.
      getClaudeContextWindow: async (model) => (model === 'claude-opus-5.5' ? 1_000_000 : undefined),
    });

    assert.deepEqual(await service.getSessionTokenUsage('app-session'), {
      used: 155,
      total: 1_000_000,
      sessionTokens: 203,
      inputTokens: 125,
      outputTokens: 30,
      cacheReadTokens: 20,
      cacheCreationTokens: 5,
      cacheTokens: 25,
      breakdown: { input: 125, output: 30 },
    });
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

test('Codex token usage uses the latest token_count snapshot', async () => {
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'provider-token-usage-codex-'));
  const sessionFilePath = path.join(tempDirectory, 'rollout-provider-session.jsonl');

  try {
    await writeFile(sessionFilePath, [
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
            model_context_window: 100_000,
          },
        },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 40, output_tokens: 9, total_tokens: 49 },
            model_context_window: 250_000,
          },
        },
      }),
    ].join('\n'));

    const service = createProviderTokenUsageService({
      getSessionById: () => createSessionRow({
        provider: 'codex',
        jsonl_path: sessionFilePath,
      }),
    });

    // A rollout with no `last_token_usage` has only the thread total to offer.
    assert.deepEqual(await service.getSessionTokenUsage('app-session'), {
      used: 49,
      total: 250_000,
      sessionTokens: 49,
      inputTokens: 40,
      outputTokens: 9,
      breakdown: { input: 40, output: 9 },
    });
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

test('Codex token usage measures the context by the newest request and the session by the thread total', async () => {
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'provider-token-usage-codex-last-'));
  const sessionFilePath = path.join(tempDirectory, 'rollout-provider-session.jsonl');

  try {
    // Shape captured from a Codex 0.156 rollout.
    await writeFile(sessionFilePath, JSON.stringify({
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: 3_167_589, cached_input_tokens: 2_817_407, output_tokens: 32_286, total_tokens: 3_199_875,
          },
          last_token_usage: {
            input_tokens: 117_635, cached_input_tokens: 117_403, output_tokens: 92, total_tokens: 117_727,
          },
          model_context_window: 922_000,
        },
      },
    }));

    const service = createProviderTokenUsageService({
      getSessionById: () => createSessionRow({ provider: 'codex', jsonl_path: sessionFilePath }),
    });

    assert.deepEqual(await service.getSessionTokenUsage('app-session'), {
      used: 117_727,
      total: 922_000,
      sessionTokens: 3_199_875,
      inputTokens: 117_635,
      outputTokens: 92,
      breakdown: { input: 117_635, output: 92 },
    });
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

test('the app-server token report reads like a rollout token_count', () => {
  assert.deepEqual(readCodexTokenUsage({
    total: { totalTokens: 3_199_875, inputTokens: 3_167_589, cachedInputTokens: 2_817_407, outputTokens: 32_286 },
    last: { totalTokens: 117_727, inputTokens: 117_635, cachedInputTokens: 117_403, outputTokens: 92 },
    modelContextWindow: 922_000,
  }), {
    used: 117_727,
    total: 922_000,
    sessionTokens: 3_199_875,
    inputTokens: 117_635,
    outputTokens: 92,
    breakdown: { input: 117_635, output: 92 },
  });
});

test('the Claude session total counts every main-thread request once, across reads', async () => {
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'provider-token-usage-claude-ledger-'));
  const sessionFilePath = path.join(tempDirectory, 'provider-session.jsonl');
  const row = (id: string, usage: Record<string, number>, extra: Record<string, unknown> = {}) => JSON.stringify({
    type: 'assistant', uuid: `row-${id}-${Math.random()}`, message: { id, usage }, ...extra,
  });

  try {
    await writeFile(sessionFilePath, [
      // One request, written as one row per content block.
      row('msg_1', { input_tokens: 10, cache_read_input_tokens: 1000, output_tokens: 5 }),
      row('msg_1', { input_tokens: 10, cache_read_input_tokens: 1000, output_tokens: 5 }),
      row('msg_2', { input_tokens: 3, cache_creation_input_tokens: 200, output_tokens: 7 }),
      // A subagent's request and a synthetic row made nothing this session paid for.
      row('msg_sub', { input_tokens: 500, output_tokens: 50 }, { isSidechain: true }),
      row('msg_synthetic', { input_tokens: 0, output_tokens: 0 }),
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'usage' } }),
      '',
    ].join('\n'));

    const first = await readClaudeSessionTokens(sessionFilePath);
    assert.equal(first.total, 1015 + 210);

    // Claude Code appends; a half-written row waits for its newline.
    const appended = row('msg_3', { input_tokens: 1, cache_read_input_tokens: 1200, output_tokens: 9 });
    await appendFile(sessionFilePath, `${row('msg_2', { input_tokens: 3, cache_creation_input_tokens: 200, output_tokens: 7 })}\n`);
    await appendFile(sessionFilePath, appended.slice(0, 20));
    assert.equal((await readClaudeSessionTokens(sessionFilePath)).total, 1225);

    await appendFile(sessionFilePath, `${appended.slice(20)}\n`);
    const latest = await readClaudeSessionTokens(sessionFilePath);
    assert.equal(latest.total, 1225 + 1210);
    assert.ok(latest.requestIds.has('msg_3'));
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

test('the Claude summarizer passes the counted session total through', () => {
  const entries = [{ type: 'assistant', message: { usage: { input_tokens: 5, output_tokens: 5 } } }];

  assert.equal(summarizeClaudeTokenUsage(entries, '200000', 12_345).sessionTokens, 12_345);
  assert.equal('sessionTokens' in summarizeClaudeTokenUsage(entries, '200000'), false);
});

test('OpenCode token usage resolves its provider-native id from the session row', async () => {
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'provider-token-usage-opencode-'));
  const databasePath = path.join(tempDirectory, 'opencode.db');
  const database = new Database(databasePath);

  try {
    database.exec(`
      CREATE TABLE session (
        id TEXT PRIMARY KEY,
        tokens_input INTEGER,
        tokens_output INTEGER,
        tokens_reasoning INTEGER,
        tokens_cache_read INTEGER,
        tokens_cache_write INTEGER
      )
    `);
    database.prepare(`
      INSERT INTO session (
        id,
        tokens_input,
        tokens_output,
        tokens_reasoning,
        tokens_cache_read,
        tokens_cache_write
      ) VALUES (?, ?, ?, ?, ?, ?)
    `).run('provider-session', 12, 7, 3, 5, 2);
  } finally {
    database.close();
  }

  try {
    const service = createProviderTokenUsageService({
      getSessionById: () => createSessionRow({ provider: 'opencode' }),
      getOpenCodeDatabasePath: () => databasePath,
    });

    assert.deepEqual(await service.getSessionTokenUsage('app-session'), {
      used: 29,
      inputTokens: 17,
      outputTokens: 7,
      breakdown: { input: 17, output: 7 },
    });
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

test('Cursor returns an explicit unsupported token usage result', async () => {
  const service = createProviderTokenUsageService({
    getSessionById: () => createSessionRow({ provider: 'cursor' }),
  });

  const result = await service.getSessionTokenUsage('app-session');

  assert.equal(result.unsupported, true);
  assert.equal(result.used, 0);
  assert.equal(result.total, 0);
});

test('token usage reports SESSION_NOT_FOUND for an unknown app session id', async () => {
  const service = createProviderTokenUsageService({ getSessionById: () => null });

  await assert.rejects(
    () => service.getSessionTokenUsage('missing-session'),
    (error: unknown) => (
      error instanceof AppError
      && error.code === 'SESSION_NOT_FOUND'
      && error.statusCode === 404
    ),
  );
});

test('the Claude summarizer reads the newest assistant turn, not the whole conversation', () => {
  const entries = [
    { type: 'assistant', message: { usage: { input_tokens: 5, cache_read_input_tokens: 1000, output_tokens: 50 } } },
    { type: 'user', message: { role: 'user', content: 'next' } },
    // The newest turn's prompt is the whole context, so its cache_read already
    // includes everything before it. Summing turns would double-count.
    { type: 'assistant', message: { usage: { input_tokens: 3, cache_read_input_tokens: 4000, cache_creation_input_tokens: 100, output_tokens: 80 } } },
  ];

  assert.deepEqual(summarizeClaudeTokenUsage(entries, '200000'), {
    used: 4183,
    total: 200_000,
    inputTokens: 4103,
    outputTokens: 80,
    cacheReadTokens: 4000,
    cacheCreationTokens: 100,
    cacheTokens: 4100,
    breakdown: { input: 4103, output: 80 },
  });
});

test('the Claude summarizer skips synthetic rows that carry an all-zero usage block', () => {
  // Interrupts, API errors and "No response requested." are written as
  // assistant rows with a fully zeroed usage block. Reading one as the newest
  // turn dropped the composer counter to 0 until the next turn pushed it back.
  const entries = [
    { type: 'assistant', message: { usage: { input_tokens: 3, cache_read_input_tokens: 4000, output_tokens: 80 } } },
    {
      type: 'assistant',
      message: {
        model: '<synthetic>',
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
    },
  ];

  assert.equal(summarizeClaudeTokenUsage(entries, '200000').used, 4083);
});

test('the Claude summarizer skips a subagent sidechain turn', () => {
  // A sidechain turn reports the subagent's own context window. Reading it
  // made the counter drop to the subagent's number mid-run.
  const entries = [
    { type: 'assistant', message: { usage: { input_tokens: 3, cache_read_input_tokens: 4000, output_tokens: 80 } } },
    {
      type: 'assistant',
      isSidechain: true,
      message: { usage: { input_tokens: 10, cache_read_input_tokens: 900, output_tokens: 5 } },
    },
  ];

  assert.equal(summarizeClaudeTokenUsage(entries, '200000').used, 4083);
});

test('the Claude summarizer reports zero for a transcript with no assistant turn yet', () => {
  const usage = summarizeClaudeTokenUsage([{ type: 'user', message: { role: 'user', content: 'hi' } }], '200000');

  assert.equal(usage.used, 0);
  assert.equal(usage.total, 200_000);
});

/** Padding rows large enough to push earlier rows out of the 4MB tail window. */
function paddingLines(totalBytes: number): string {
  const line = JSON.stringify({ type: 'attachment', filler: 'x'.repeat(4096) });
  return Array.from({ length: Math.ceil(totalBytes / line.length) }, () => line).join('\n');
}

test('Claude token usage reads only the tail of a large transcript', async () => {
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'provider-token-usage-claude-tail-'));
  const sessionFilePath = path.join(tempDirectory, 'provider-session.jsonl');

  try {
    await writeFile(sessionFilePath, [
      paddingLines(5 * 1024 * 1024),
      JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 7, output_tokens: 2 } } }),
    ].join('\n'));

    const service = createProviderTokenUsageService({
      getSessionById: () => createSessionRow({ jsonl_path: sessionFilePath }),
      getClaudeContextWindow: async () => '180000',
      // Reading the whole file here would defeat the tail read; fail loudly.
      readTextFile: () => { throw new Error('full read must not happen when the tail has usage'); },
    });

    const usage = await service.getSessionTokenUsage('app-session');
    assert.equal(usage.inputTokens, 7);
    assert.equal(usage.outputTokens, 2);
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

test('Claude token usage falls back to the whole file when the tail has no usage row', async () => {
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'provider-token-usage-claude-fallback-'));
  const sessionFilePath = path.join(tempDirectory, 'provider-session.jsonl');

  try {
    await writeFile(sessionFilePath, [
      JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 11, output_tokens: 3 } } }),
      paddingLines(5 * 1024 * 1024),
    ].join('\n'));

    const service = createProviderTokenUsageService({
      getSessionById: () => createSessionRow({ jsonl_path: sessionFilePath }),
      getClaudeContextWindow: async () => '180000',
    });

    const usage = await service.getSessionTokenUsage('app-session');
    assert.equal(usage.inputTokens, 11);
    assert.equal(usage.outputTokens, 3);
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

test('Codex token usage reads only the tail of a large rollout', async () => {
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'provider-token-usage-codex-tail-'));
  const sessionFilePath = path.join(tempDirectory, 'rollout-provider-session.jsonl');

  try {
    await writeFile(sessionFilePath, [
      paddingLines(5 * 1024 * 1024),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 21, output_tokens: 8, total_tokens: 29 },
            model_context_window: 150_000,
          },
        },
      }),
    ].join('\n'));

    const service = createProviderTokenUsageService({
      getSessionById: () => createSessionRow({ provider: 'codex', jsonl_path: sessionFilePath }),
      readTextFile: () => { throw new Error('full read must not happen when the tail has usage'); },
    });

    assert.deepEqual(await service.getSessionTokenUsage('app-session'), {
      used: 29,
      total: 150_000,
      sessionTokens: 29,
      inputTokens: 21,
      outputTokens: 8,
      breakdown: { input: 21, output: 8 },
    });
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

test('Codex token usage falls back to the whole file when the tail has no token_count row', async () => {
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'provider-token-usage-codex-fallback-'));
  const sessionFilePath = path.join(tempDirectory, 'rollout-provider-session.jsonl');

  try {
    await writeFile(sessionFilePath, [
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { total_token_usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 } },
        },
      }),
      paddingLines(5 * 1024 * 1024),
    ].join('\n'));

    const service = createProviderTokenUsageService({
      getSessionById: () => createSessionRow({ provider: 'codex', jsonl_path: sessionFilePath }),
    });

    const usage = await service.getSessionTokenUsage('app-session');
    assert.equal(usage.used, 6);
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

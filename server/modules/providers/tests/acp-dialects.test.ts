import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express, { type NextFunction, type Request, type Response } from 'express';

import { closeConnection, initializeDatabase } from '@/modules/database/index.js';
import {
  AcpDialectRegistry,
  AcpTranscriptStore,
  AcpUsageStore,
  BUILTIN_ACP_DIALECTS,
  CURSOR_ACP_CAPABILITIES,
  CURSOR_ACP_DIALECT,
  CURSOR_LEGACY_CAPABILITIES,
  GEMINI_ACP_DIALECT,
  KIRO_ACP_DIALECT,
  MAX_ACP_AGENTS_CONFIG_BYTES,
  OPENCODE_ACP_DIALECT,
  acpDialectRegistry,
  isCursorAcpTransportEnabledSync,
  isOpenCodeAcpTransportEnabledSync,
  parseCustomAcpAgentsConfig,
  resetCursorAcpProbeCache,
  resetOpenCodeAcpProbeCache,
} from '@/modules/providers/acp/index.js';
import { buildAcpLaunchSpec } from '@/modules/providers/acp/pool/acp-server-key.js';
import { AcpAgentError } from '@/modules/providers/acp/transport/acp-errors.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import providerRouter from '@/modules/providers/provider.routes.js';
import { providerMcpService } from '@/modules/providers/services/mcp.service.js';
import { providerCapabilitiesService } from '@/modules/providers/services/provider-capabilities.service.js';
import { createProviderTokenUsageService } from '@/modules/providers/services/provider-token-usage.service.js';
import { AppError } from '@/shared/index.js';

test('BUILTIN_ACP_DIALECTS registers all four built-in ACP dialects with expected pool and history policies', () => {
  const ids = BUILTIN_ACP_DIALECTS.map((dialect) => dialect.id);
  assert.deepEqual(ids, ['opencode', 'cursor', 'gemini', 'kiro']);

  const registry = new AcpDialectRegistry(BUILTIN_ACP_DIALECTS, { loadCustom: false });
  const summaries = new Map(registry.listSummaries().map((entry) => [entry.id, entry]));

  assert.equal(summaries.get('opencode')?.cwdScope, 'shared-multi-cwd');
  assert.equal(summaries.get('opencode')?.historyMode, 'native');
  assert.equal(summaries.get('opencode')?.hasLegacyFallback, true);

  assert.equal(summaries.get('cursor')?.cwdScope, 'shared-multi-cwd');
  assert.equal(summaries.get('cursor')?.historyMode, 'native');
  assert.equal(summaries.get('cursor')?.hasLegacyFallback, true);

  assert.equal(summaries.get('gemini')?.cwdScope, 'per-cwd');
  assert.equal(summaries.get('gemini')?.historyMode, 'codey-jsonl');
  assert.equal(summaries.get('gemini')?.hasLegacyFallback, false);

  assert.equal(summaries.get('kiro')?.cwdScope, 'shared-multi-cwd');
  assert.equal(summaries.get('kiro')?.historyMode, 'codey-jsonl');
});

test('OpenCode dialect normalizes metadata tool output, compaction/retry notifications, errors, variants, and config fingerprints', async () => {
  const normalized = OPENCODE_ACP_DIALECT.normalizeToolUpdate?.({
    toolCallId: 'tc-1',
    rawOutput: { metadata: { output: 'ok\n', exit: 0 } },
  });
  assert.equal(normalized?.diffNullOldTextIsNewFile, true);
  assert.deepEqual(normalized?.rawOutput, {
    metadata: { output: 'ok\n', exit: 0 },
    stdout: 'ok\n',
    exitCode: 0,
  });

  const compactionResult = OPENCODE_ACP_DIALECT.handleNotification?.(
    'session/update',
    {
      sessionId: 'oc-1',
      update: {
        sessionUpdate: 'session_info_update',
        _meta: {
          'opencode/compaction': {
            status: 'compacted',
            tokensBefore: 120_000,
            tokensAfter: 24_000,
          },
          'opencode/retry': {
            attempt: 2,
            maxAttempts: 4,
            delayMs: 1500,
            reason: 'upstream 429',
          },
        },
      },
    },
    Date.now(),
  );
  assert.equal(compactionResult?.messages?.length, 2);
  assert.equal(compactionResult?.messages?.[0]?.status, 'compaction');
  assert.equal(compactionResult?.messages?.[1]?.status, 'retrying');
  assert.match(String(compactionResult?.messages?.[1]?.summary), /2\/4/);

  assert.equal(
    OPENCODE_ACP_DIALECT.classifyError?.(new AcpAgentError(-32001, 'quota exceeded', { type: 'provider.quota' }))?.kind,
    'quota',
  );
  const rateLimit = OPENCODE_ACP_DIALECT.classifyError?.(
    new AcpAgentError(429, 'Too many requests', {
      type: 'provider.rate-limit',
      retryAfter: 12,
      resetsAt: '2026-12-18T18:00:00Z',
    }),
  );
  assert.equal(rateLimit?.kind, 'rate_limit');
  assert.equal(rateLimit?.retryAfterMs, 12_000);
  assert.equal(rateLimit?.resetsAt, '2026-12-18T18:00:00Z');

  assert.equal(
    OPENCODE_ACP_DIALECT.classifyError?.(
      new AcpAgentError(-32602, 'Session belongs to a different workspace directory'),
    )?.kind,
    'session_in_other_folder',
  );
  assert.equal(
    OPENCODE_ACP_DIALECT.classifyError?.(new AcpAgentError(401, 'Invalid API key'))?.kind,
    'auth_required',
  );

  // Suffix model variant codec (# and :)
  const rawModels = [
    { modelId: 'anthropic/claude-sonnet-4#low', name: 'Claude Sonnet 4 (Low)' },
    { modelId: 'anthropic/claude-sonnet-4#high', name: 'Claude Sonnet 4 (High)' },
  ];
  const collapsed = OPENCODE_ACP_DIALECT.modelVariantCodec?.collapseOptions(rawModels) ?? [];
  assert.equal(collapsed.length, 1);
  assert.equal(collapsed[0]?.value, 'anthropic/claude-sonnet-4');
  assert.deepEqual(
    collapsed[0]?.effort?.values.map((entry) => entry.value),
    ['low', 'high'],
  );
  assert.deepEqual(
    OPENCODE_ACP_DIALECT.modelVariantCodec?.splitWireModel('anthropic/claude-sonnet-4#high', rawModels),
    { model: 'anthropic/claude-sonnet-4', effort: 'high' },
  );
  assert.equal(
    OPENCODE_ACP_DIALECT.modelVariantCodec?.toWireModelId('anthropic/claude-sonnet-4', 'low', rawModels),
    'anthropic/claude-sonnet-4#low',
  );

  // Config fingerprint paths + OPENCODE_CONFIG_CONTENT hash token
  const paths = OPENCODE_ACP_DIALECT.poolPolicy.getConfigFingerprintPaths?.({
    homeDir: '/home/tester',
    env: {
      XDG_CONFIG_HOME: '/tmp/xdg-cfg',
      XDG_DATA_HOME: '/tmp/xdg-data',
      OPENCODE_CONFIG_DIR: '/tmp/oc-dir',
      OPENCODE_CONFIG: '/tmp/custom-oc.json',
    },
    cwd: '/workspace/app',
  }) ?? [];
  assert.ok(paths.includes('/tmp/xdg-cfg/opencode/opencode.json'));
  assert.ok(paths.includes('/tmp/oc-dir/opencode.json'));
  assert.ok(paths.includes('/tmp/custom-oc.json'));
  assert.ok(paths.includes('/tmp/xdg-data/opencode/auth.json'));
  assert.ok(paths.includes('/workspace/app/opencode.json'));

  const extraTokens = OPENCODE_ACP_DIALECT.poolPolicy.getExtraFingerprintTokens?.({
    homeDir: '/home/tester',
    env: { OPENCODE_CONFIG_CONTENT: '{"apiKey":"super-secret"}' },
    cwd: '/workspace/app',
  }) ?? [];
  assert.equal(extraTokens.length, 1);
  assert.match(extraTokens[0]!, /^opencode-config-content:[a-f0-9]{64}$/);
  assert.ok(!extraTokens[0]!.includes('super-secret'));

  // Legacy version probe rejects versions below 1.1.8
  const supportsOld = await OPENCODE_ACP_DIALECT.fallback?.probeAcpSupport({
    binaryPath: '/nonexistent/opencode',
    version: '1.0.9',
  });
  assert.equal(supportsOld, false);
});

test('Cursor dialect cleans diffs, handles custom requests/questions, and degrades capabilities on legacy transport', async () => {
  const normalized = CURSOR_ACP_DIALECT.normalizeToolUpdate?.({
    toolCallId: 'cur-1',
    diff: {
      path: 'src/new.ts',
      oldText: '-- /dev/null',
      newText: '++ b/src/new.ts\nexport const x = 1;\n',
    },
    content: [
      {
        type: 'diff',
        path: 'src/second.ts',
        oldText: '--- /dev/null',
        newText: '+++ b/src/second.ts\nexport const y = 2;\n',
      },
    ],
  });
  assert.equal(normalized?.diff?.oldText, null);
  assert.equal(normalized?.diff?.newText, 'export const x = 1;\n');
  assert.equal((normalized?.content?.[0] as Record<string, unknown>)?.oldText, null);
  assert.equal((normalized?.content?.[0] as Record<string, unknown>)?.newText, 'export const y = 2;\n');
  assert.equal(CURSOR_ACP_DIALECT.modelIdAliases?.auto, 'default');

  // cursor/ask_question
  const askAction = CURSOR_ACP_DIALECT.handleCustomRequest?.('cursor/ask_question', {
    questions: [
      {
        id: 'q1',
        question: 'Pick a framework',
        options: [
          { id: 'opt_react', label: 'React' },
          { id: 'opt_vue', label: 'Vue' },
        ],
      },
    ],
  });
  assert.equal(askAction?.kind, 'ask_user_question');
  if (askAction?.kind === 'ask_user_question') {
    assert.deepEqual(
      askAction.mapAnswer({ allow: true, updatedInput: { answers: { 'Pick a framework': 'React' } } }),
      {
        outcome: {
          outcome: 'answered',
          answers: [{ questionId: 'q1', selectedOptionIds: ['opt_react'] }],
        },
      },
    );
    assert.deepEqual(
      askAction.mapAnswer({ allow: false }),
      { outcome: { outcome: 'cancelled' } },
    );
  }

  // session/request_permission carrying __ask_question_skip__ sentinel
  const skipQuestionAction = CURSOR_ACP_DIALECT.handleCustomRequest?.('session/request_permission', {
    prompt: 'Continue migration?',
    options: [
      { optionId: 'yes_opt', name: 'Yes' },
      { optionId: '__ask_question_skip__', name: 'Skip' },
    ],
  });
  assert.equal(skipQuestionAction?.kind, 'ask_user_question');
  if (skipQuestionAction?.kind === 'ask_user_question') {
    assert.deepEqual(
      skipQuestionAction.mapAnswer({ allow: true, updatedInput: { answers: { 'Continue migration?': 'Yes' } } }),
      { outcome: { outcome: 'selected', optionId: 'yes_opt' } },
    );
    assert.deepEqual(
      skipQuestionAction.mapAnswer({ allow: false }),
      { outcome: { outcome: 'selected', optionId: '__ask_question_skip__' } },
    );
  }

  // cursor/create_plan & status-and-reply helpers
  const planAction = CURSOR_ACP_DIALECT.handleCustomRequest?.('cursor/create_plan', {
    steps: ['Read files', 'Apply patch'],
  });
  assert.equal(planAction?.kind, 'assistant_message_and_reply');
  if (planAction?.kind === 'assistant_message_and_reply') {
    assert.equal(planAction.text, '1. Read files\n2. Apply patch');
    assert.deepEqual(planAction.reply, { outcome: { outcome: 'accepted' } });
  }

  const todoAction = CURSOR_ACP_DIALECT.handleCustomRequest?.('cursor/update_todos', {
    todos: [{ status: 'completed' }, { status: 'pending' }],
  });
  assert.equal(todoAction?.kind, 'status_and_reply');
  if (todoAction?.kind === 'status_and_reply') {
    assert.match(todoAction.status, /1\/2/);
    assert.deepEqual(todoAction.reply, {});
  }

  // Dynamic capabilities switch cleanly between ACP and legacy Cursor modes
  const prevCursorTransport = process.env.CODEY_CURSOR_TRANSPORT;
  try {
    resetCursorAcpProbeCache();
    process.env.CODEY_CURSOR_TRANSPORT = 'acp';
    assert.equal(isCursorAcpTransportEnabledSync(), true);
    const acpCaps = providerCapabilitiesService.getProviderCapabilities('cursor');
    assert.equal(acpCaps.supportsPermissionRequests, CURSOR_ACP_CAPABILITIES.supportsPermissionRequests);
    assert.equal(acpCaps.supportsEffort, true);
    assert.equal(acpCaps.supportsTokenUsage, true);

    process.env.CODEY_CURSOR_TRANSPORT = 'legacy';
    assert.equal(isCursorAcpTransportEnabledSync(), false);
    const legacyCaps = providerCapabilitiesService.getProviderCapabilities('cursor');
    assert.equal(legacyCaps.supportsPermissionRequests, CURSOR_LEGACY_CAPABILITIES.supportsPermissionRequests);
    assert.equal(legacyCaps.supportsEffort, false);
    assert.equal(legacyCaps.supportsTokenUsage, false);
  } finally {
    if (prevCursorTransport === undefined) {
      delete process.env.CODEY_CURSOR_TRANSPORT;
    } else {
      process.env.CODEY_CURSOR_TRANSPORT = prevCursorTransport;
    }
    resetCursorAcpProbeCache();
  }
});

test('OpenCode and Cursor auto transport probes detect ACP-capable vs legacy binaries and cache by binary mtime', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'acp-probe-test-'));
  t.after(() => {
    resetOpenCodeAcpProbeCache();
    resetCursorAcpProbeCache();
    return rm(root, { recursive: true, force: true });
  });

  const legacyBinDir = path.join(root, 'legacy-bin');
  const acpBinDir = path.join(root, 'acp-bin');
  await Promise.all([mkdir(legacyBinDir), mkdir(acpBinDir)]);

  const legacyOpenCode = path.join(legacyBinDir, 'opencode');
  const acpOpenCode = path.join(acpBinDir, 'opencode');
  const legacyCursor = path.join(legacyBinDir, 'cursor-agent');
  const acpCursor = path.join(acpBinDir, 'cursor-agent');

  await writeFile(legacyOpenCode, '#!/bin/sh\nexit 1\n', 'utf8');
  await writeFile(acpOpenCode, '#!/bin/sh\nif [ "$1" = "acp" ] && [ "$2" = "--help" ]; then exit 0; fi\nexit 1\n', 'utf8');
  await writeFile(legacyCursor, '#!/bin/sh\nexit 1\n', 'utf8');
  await writeFile(acpCursor, '#!/bin/sh\nif [ "$1" = "acp" ] && [ "$2" = "--help" ]; then exit 0; fi\nexit 1\n', 'utf8');
  await Promise.all([
    chmod(legacyOpenCode, 0o755),
    chmod(acpOpenCode, 0o755),
    chmod(legacyCursor, 0o755),
    chmod(acpCursor, 0o755),
  ]);

  resetOpenCodeAcpProbeCache();
  assert.equal(isOpenCodeAcpTransportEnabledSync({ HOME: root, PATH: legacyBinDir }), false);
  assert.equal(isOpenCodeAcpTransportEnabledSync({ HOME: root, PATH: acpBinDir }), true);
  assert.equal(isOpenCodeAcpTransportEnabledSync({ HOME: root, PATH: acpBinDir, CODEY_OPENCODE_TRANSPORT: 'legacy' }), false);

  resetCursorAcpProbeCache();
  assert.equal(isCursorAcpTransportEnabledSync({ HOME: root, PATH: legacyBinDir }), false);
  assert.equal(isCursorAcpTransportEnabledSync({ HOME: root, PATH: acpBinDir }), true);
  assert.equal(isCursorAcpTransportEnabledSync({ HOME: root, PATH: legacyBinDir, CODEY_CURSOR_TRANSPORT: 'acp' }), true);
});

test('Gemini and Kiro dialects implement error classification, sign-in banners, URI normalization, and context usage', () => {
  // Gemini
  assert.equal(GEMINI_ACP_DIALECT.env?.NO_BROWSER, 'true');
  assert.equal(
    GEMINI_ACP_DIALECT.classifyError?.(new AcpAgentError(401, 'Unauthorized'))?.kind,
    'auth_required',
  );
  assert.equal(
    GEMINI_ACP_DIALECT.classifyError?.(new AcpAgentError(429, 'RESOURCE_EXHAUSTED'))?.kind,
    'rate_limit',
  );
  assert.deepEqual(
    GEMINI_ACP_DIALECT.parseBannerLine?.('Please sign in at https://accounts.google.com/o/oauth2/auth?client=1.'),
    { authUrl: 'https://accounts.google.com/o/oauth2/auth?client=1' },
  );

  // Kiro
  const kiroTool = KIRO_ACP_DIALECT.normalizeToolUpdate?.({
    toolCallId: 'kiro-1',
    diff: { path: 'file:///workspace/src/app.ts', oldText: 'a', newText: 'b' },
    content: [{ type: 'diff', path: 'file:///workspace/src/other.ts', oldText: 'c', newText: 'd' }],
    locations: [{ path: 'file:///workspace/src/app.ts', line: 10 }],
  });
  assert.equal(kiroTool?.diff?.path, '/workspace/src/app.ts');
  assert.equal((kiroTool?.content?.[0] as Record<string, unknown>)?.path, '/workspace/src/other.ts');
  assert.equal(kiroTool?.locations?.[0]?.path, '/workspace/src/app.ts');

  const kiroUsagePct = KIRO_ACP_DIALECT.handleNotification?.(
    'session/update',
    {
      update: {
        sessionUpdate: 'session_info_update',
        _meta: { kiro: { contextUsage: 42, contextWindow: 200_000 } },
      },
    },
    Date.now(),
  );
  assert.deepEqual(kiroUsagePct?.usage, {
    used: 84_000,
    total: 200_000,
    contextUsageAvailable: true,
  });

  const kiroUsageObj = KIRO_ACP_DIALECT.handleNotification?.(
    'session/update',
    {
      update: {
        sessionUpdate: 'session_info_update',
        _meta: { kiro: { contextUsage: { used: 15_000, total: 100_000 } } },
      },
    },
    Date.now(),
  );
  assert.deepEqual(kiroUsageObj?.usage, {
    used: 15_000,
    total: 100_000,
    contextUsageAvailable: true,
  });
});

test('a dialect scrubs inherited variables before its server is launched and fingerprinted', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'acp-launch-spec-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  // No built-in dialect scrubs anything of its own, so Kiro is given a rule.
  const dialect = {
    ...KIRO_ACP_DIALECT,
    scrubEnvironment: (env: Record<string, string | undefined>) => {
      delete env.KIRO_TRUST_ALL;
      return ['KIRO_TRUST_ALL'];
    },
  };
  const launch = (env: NodeJS.ProcessEnv) => buildAcpLaunchSpec({ dialect, cwd: root, homeDir: root, env: { PATH: root, ...env } });

  const inherited = await launch({ KIRO_TRUST_ALL: '1', KEEP_ME: 'ok' });
  assert.equal('KIRO_TRUST_ALL' in inherited.env, false);
  assert.equal(inherited.env.KEEP_ME, 'ok');
  assert.equal(inherited.env.PATH, root);
  // What never reaches the server cannot tell two servers apart either.
  assert.equal((await launch({ KEEP_ME: 'ok' })).launchFingerprint, inherited.launchFingerprint);
  assert.notEqual((await launch({ KEEP_ME: 'changed' })).launchFingerprint, inherited.launchFingerprint);
});

test('custom ACP agents config loads valid entries, rejects reserved/invalid/malicious entries, and supports incremental hot reload', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'acp-custom-agents-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  // Malicious / malformed entries produce warnings and never throw
  const parsed = parseCustomAcpAgentsConfig(JSON.stringify({
    version: 1,
    agents: [
      {
        id: 'goose',
        displayName: 'Goose Agent',
        command: 'goose',
        args: ['acp'],
        cwdScope: 'shared-multi-cwd',
        idleTtlMs: 45_000,
        env: { GOOSE_MODE: 'approve' },
        enableHostFs: true,
        enableHostTerminal: false,
        modelVariantSeparators: [':'],
        defaultModel: 'goose-default',
      },
      { id: 'disabled-one', command: 'disabled-cli', enabled: false },
      { id: 'claude', command: 'evil-claude' },
      { id: 'copilot', command: 'evil-copilot' },
      { id: 'Bad ID!', command: 'bad' },
      { id: 'shell-inject', command: 'goose; rm -rf /' },
      { id: 'bad-scope', command: 'goose', cwdScope: 'global' },
      { id: 'bad-ttl', command: 'goose', idleTtlMs: 100 },
    ],
  }));

  assert.equal(parsed.dialects.length, 1);
  assert.equal(parsed.dialects[0]?.dialect.id, 'acp-goose');
  assert.equal(parsed.dialects[0]?.dialect.displayName, 'Goose Agent');
  assert.equal(parsed.dialects[0]?.dialect.clientCapabilities?.enableHostFs, true);
  assert.equal(parsed.dialects[0]?.dialect.clientCapabilities?.enableHostTerminal, false);
  assert.equal(parsed.dialects[0]?.dialect.predefinedModels?.DEFAULT, 'goose-default');
  assert.equal(parsed.warnings.length, 6);

  // Oversized config is rejected cleanly
  const oversized = parseCustomAcpAgentsConfig(' '.repeat(MAX_ACP_AGENTS_CONFIG_BYTES + 16));
  assert.equal(oversized.dialects.length, 0);
  assert.match(oversized.warnings[0] ?? '', /exceeds maximum allowed size/);

  // Incremental hot-reload diff on disk
  const configPath = path.join(root, 'acp-agents.json');
  await writeFile(configPath, JSON.stringify({
    version: 1,
    agents: [{ id: 'goose', displayName: 'Goose v1', command: 'goose', args: ['acp'] }],
  }), 'utf8');

  const registry = new AcpDialectRegistry(BUILTIN_ACP_DIALECTS, { loadCustom: false });
  const first = registry.reloadCustom({ configPath });
  assert.deepEqual(first.added, ['acp-goose']);
  assert.deepEqual(first.updated, []);
  assert.deepEqual(first.removed, []);

  await writeFile(configPath, JSON.stringify({
    version: 1,
    agents: [
      { id: 'goose', displayName: 'Goose v2', command: 'goose', args: ['acp', '--fast'] },
      { id: 'cline', command: 'cline', args: ['acp'], cwdScope: 'per-turn' },
    ],
  }), 'utf8');
  const second = registry.reloadCustom({ configPath });
  assert.deepEqual(second.added, ['acp-cline']);
  assert.deepEqual(second.updated, ['acp-goose']);
  assert.deepEqual(second.removed, []);
  assert.equal(registry.get('acp-goose')?.displayName, 'Goose v2');

  await writeFile(configPath, JSON.stringify({ version: 1, agents: [] }), 'utf8');
  const third = registry.reloadCustom({ configPath });
  assert.deepEqual(third.added, []);
  assert.deepEqual(third.updated, []);
  assert.deepEqual(third.removed.sort(), ['acp-cline', 'acp-goose']);
});

test('provider ACP management routes (/acp/agents, /acp/pool, /acp/reload) and ACP token usage work end-to-end', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'acp-routes-test-'));
  const previousDatabasePath = process.env.DATABASE_PATH;
  const previousAcpConfig = process.env.CODEY_ACP_AGENTS_CONFIG;

  const configPath = path.join(root, 'acp-agents.json');
  await writeFile(configPath, JSON.stringify({
    version: 1,
    agents: [{ id: 'demo', displayName: 'Demo ACP', command: 'demo-acp', args: ['acp'] }],
  }), 'utf8');

  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  process.env.CODEY_ACP_AGENTS_CONFIG = configPath;
  await writeFile(process.env.DATABASE_PATH, '');
  await initializeDatabase();

  const app = express().use(express.json()).use('/api/providers', providerRouter);
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof AppError) {
      res.status(error.statusCode).json({ success: false, error: { code: error.code, message: error.message } });
      return;
    }
    res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR' } });
  });
  const server = createServer(app).listen(0, '127.0.0.1');
  await once(server, 'listening');

  t.after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    if (previousAcpConfig === undefined) {
      delete process.env.CODEY_ACP_AGENTS_CONFIG;
    } else {
      process.env.CODEY_ACP_AGENTS_CONFIG = previousAcpConfig;
    }
    await providerRegistry.reloadAcpDialects();
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(root, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // Hot-reload custom ACP dialect via POST /api/providers/acp/reload
  const reloadRes = await fetch(`${baseUrl}/api/providers/acp/reload`, { method: 'POST' });
  assert.equal(reloadRes.status, 200);
  const reloadPayload = await reloadRes.json() as {
    data: { added: string[]; agents: Array<{ id: string; displayName: string }> };
  };
  assert.ok(reloadPayload.data.added.includes('acp-demo'));
  assert.equal(providerRegistry.hasProvider('acp-demo'), true);
  assert.equal(providerRegistry.getDisplayName('acp-demo'), 'Demo ACP');

  // Dynamic capabilities endpoint accepts the hot-reloaded custom ACP provider
  const capRes = await fetch(`${baseUrl}/api/providers/acp-demo/capabilities`);
  assert.equal(capRes.status, 200);
  const capPayload = await capRes.json() as { data: { provider: string; supportsPermissionRequests: boolean } };
  assert.equal(capPayload.data.provider, 'acp-demo');
  assert.equal(capPayload.data.supportsPermissionRequests, true);

  // Inspect /api/providers/acp/agents and /api/providers/acp/pool
  const agentsRes = await fetch(`${baseUrl}/api/providers/acp/agents`);
  assert.equal(agentsRes.status, 200);
  const agentsPayload = await agentsRes.json() as {
    data: { agents: Array<{ id: string }>; configPath: string; pool: unknown[] };
  };
  assert.equal(agentsPayload.data.configPath, configPath);
  assert.ok(agentsPayload.data.agents.some((entry) => entry.id === 'gemini'));
  assert.ok(agentsPayload.data.agents.some((entry) => entry.id === 'acp-demo'));
  assert.ok(Array.isArray(agentsPayload.data.pool));

  const poolRes = await fetch(`${baseUrl}/api/providers/acp/pool`);
  assert.equal(poolRes.status, 200);
  const poolPayload = await poolRes.json() as { data: { activeServers: number; servers: unknown[] } };
  assert.equal(typeof poolPayload.data.activeServers, 'number');
  assert.ok(Array.isArray(poolPayload.data.servers));

  // ACP token usage routes through AcpUsageStore instead of falling through to Claude JSONL
  const transcriptStore = new AcpTranscriptStore({ baseDir: path.join(root, 'acp-sessions') });
  const usageStore = new AcpUsageStore(transcriptStore);
  await usageStore.recordUsage('gemini', 'app-gem-1', 'native-gem-1', {
    used: 4_200,
    total: 1_000_000,
    inputTokens: 3_000,
    outputTokens: 1_200,
    breakdown: { input: 3_000, output: 1_200 },
    contextUsageAvailable: true,
  });

  const usageService = createProviderTokenUsageService({
    getSessionById: () => ({
      session_id: 'app-gem-1',
      provider: 'gemini',
      provider_session_id: 'native-gem-1',
      project_path: null,
      jsonl_path: null,
      custom_name: null,
      custom_name_source: 'auto',
      legacy_custom_name: null,
      model: null,
      effort: null,
      permission_mode: null,
      forked_from_session_id: null,
      parent_session_id: null,
      parent_detached: 0,
      isArchived: 0,
      created_at: '2026-12-18T00:00:00.000Z',
      updated_at: '2026-12-18T00:00:00.000Z',
    }) as never,
    isAcpDialect: (provider) => acpDialectRegistry.has(provider),
    readAcpSessionUsage: (provider, sessionId, providerSessionId, transcriptPath) =>
      usageStore.readSessionUsage(provider, sessionId, providerSessionId, transcriptPath),
  });

  const geminiUsage = await usageService.getSessionTokenUsage('app-gem-1');
  assert.equal(geminiUsage.used, 4_200);
  assert.equal(geminiUsage.total, 1_000_000);
  assert.equal(geminiUsage.inputTokens, 3_000);
  assert.equal(geminiUsage.outputTokens, 1_200);
});

test('generic ACP providers mark noop MCP adapters as unmanaged so all-provider fanout skips them', async (t) => {
  // Copilot has an MCP config of its own now, and the fanout reads it.
  const copilotHome = await mkdtemp(path.join(os.tmpdir(), 'acp-fanout-copilot-'));
  const previousCopilotHome = process.env.COPILOT_HOME;
  process.env.COPILOT_HOME = copilotHome;
  t.after(async () => {
    if (previousCopilotHome === undefined) {
      delete process.env.COPILOT_HOME;
    } else {
      process.env.COPILOT_HOME = previousCopilotHome;
    }
    await rm(copilotHome, { recursive: true, force: true });
  });

  assert.equal(providerRegistry.resolveProvider('gemini').mcp.supportsManagedConfig, false);
  assert.equal(providerRegistry.resolveProvider('kiro').mcp.supportsManagedConfig, false);
  assert.notEqual(providerRegistry.resolveProvider('opencode').mcp.supportsManagedConfig, false);
  assert.notEqual(providerRegistry.resolveProvider('cursor').mcp.supportsManagedConfig, false);
  assert.notEqual(providerRegistry.resolveProvider('copilot').mcp.supportsManagedConfig, false);

  const listings = await providerMcpService.listMcpServersFromAllProviders({ scope: 'user' });
  const listedProviders = listings.map((entry) => entry.provider);
  assert.equal(listedProviders.includes('gemini'), false);
  assert.equal(listedProviders.includes('kiro'), false);
  assert.equal(listedProviders.includes('opencode'), true);
  assert.equal(listedProviders.includes('cursor'), true);
  assert.equal(listedProviders.includes('copilot'), true);

  const geminiServers = await providerMcpService.listProviderMcpServers('gemini');
  assert.deepEqual(geminiServers, { user: [], local: [], project: [] });

  await assert.rejects(
    providerMcpService.upsertProviderMcpServer('gemini', {
      name: 'demo',
      scope: 'user',
      transport: 'http',
      url: 'https://example.com/mcp',
    }),
    /does not support managed MCP editing via CloudCLI/,
  );
});


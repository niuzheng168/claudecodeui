import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { createAntigravityRuntime } from '@/modules/providers/list/antigravity/antigravity-runtime.provider.js';
import { AntigravitySessionsProvider, antigravitySessionStore } from '@/modules/providers/list/antigravity/antigravity-sessions.provider.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import { providerTokenUsageService } from '@/modules/providers/services/provider-token-usage.service.js';
import type { AnyRecord, NormalizedMessage, ProviderRuntimeContext } from '@/shared/index.js';

const loader = createRequire(import.meta.url).resolve('tsx');
const fixture = fileURLToPath(new URL('./fixtures/fake-antigravity-bridge.ts', import.meta.url));

async function setup(mode: string, run: (fixture: {
  runtime: ReturnType<typeof createAntigravityRuntime>;
  context: ProviderRuntimeContext;
  root: string;
  cwd: string;
  capture: string;
  events: NormalizedMessage[];
  bridgeEnvs: NodeJS.ProcessEnv[];
  openedFor: Array<string | undefined>;
  writer: { send(event: unknown): void; setSessionId(id: string): void };
}) => Promise<void>) {
  const previous = { ...process.env };
  const root = await mkdtemp(path.join(os.tmpdir(), 'antigravity-runtime-'));
  const cwd = path.join(root, 'project');
  await mkdir(cwd);
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  await writeFile(process.env.DATABASE_PATH, '');
  process.env.CODEY_ANTIGRAVITY_HOME = path.join(root, 'google');
  process.env.CODEY_ANTIGRAVITY_DESKTOP_HOME = path.join(root, 'google-desktop');
  process.env.CODEY_ANTIGRAVITY_CONFIG = path.join(root, 'config.json');
  process.env.CODEY_ANTIGRAVITY_HOOKS = path.join(root, 'hooks.json');
  delete process.env.CODEY_MANAGED;
  delete process.env.GOOGLE_GENAI_USE_VERTEXAI;
  delete process.env.GEMINI_API_KEY;
  await writeFile(process.env.CODEY_ANTIGRAVITY_CONFIG, '{"apiKey":"test-credential"}');
  if (mode === 'managed') {
    process.env.CODEY_MANAGED = 'true';
    process.env.CODEY_MODEL_API_KEY = 'private-managed-proxy-key';
    process.env.GEMINI_API_KEY = 'unused-private-google-key';
    process.env.CODEY_PORTAL_SSO_KEY = 'private-portal-sso-key';
    process.env.COPILOT_API_CODEY_SIGNING_KEY_FILE = '/etc/codey/signing.key';
    process.env.SERVER_PORT = '18443';
    process.env.JWT_SECRET = 'private-jwt-secret';
    await writeFile(process.env.CODEY_ANTIGRAVITY_CONFIG, 'invalid direct Google config');
  }
  closeConnection();
  await initializeDatabase();
  sessionsDb.createAppSession('app-google', 'antigravity', cwd, 'Test');
  const capture = path.join(root, 'request.json');
  const bridgeEnvs: NodeJS.ProcessEnv[] = [];
  const openedFor: Array<string | undefined> = [];
  const runtime = createAntigravityRuntime({
    ...(mode === 'managed' ? { gateway: {
      isManaged: () => true,
      getModels: async () => ({ OPTIONS: [], DEFAULT: '' }),
      getContextWindow: async () => 1_000_000,
      chatCompletionsRequest: () => null,
      open: async (_model: string, _effort?: string, sessionId?: string) => {
        openedFor.push(sessionId);
        return { credentials: { apiKey: 'per-turn-token', baseUrl: 'http://127.0.0.1:12345', vertex: false }, close: async () => {} };
      },
    } } : {}),
    createBridge: (workspace, environment) => {
      bridgeEnvs.push({ ...environment });
      return spawn(process.execPath, ['--import', loader, fixture], {
        cwd: workspace, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32',
        env: { ...environment, TSX_TSCONFIG_PATH: fileURLToPath(new URL('../../../tsconfig.json', import.meta.url)),
          FAKE_ANTIGRAVITY_MODE: mode, FAKE_ANTIGRAVITY_CAPTURE: capture },
      });
    },
    startupTimeoutMs: mode === 'startup-hang' ? 100 : 5_000,
    approvalTimeoutMs: mode === 'timeout' ? 20 : 2_000,
  });
  let nativeId: string | null = null;
  const events: NormalizedMessage[] = [];
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => nativeId,
    resolveResumeModel: async (_id, requested) => requested ?? undefined,
    getProviderModels: async () => ({ DEFAULT: 'gemini-4-carbon',
      OPTIONS: [{ value: 'gemini-4-carbon', label: 'Carbon', contextWindow: 1_000_000 }] }),
    isProviderInstalled: async () => true,
    normalizeMessage: () => [],
  };
  try {
    await run({ runtime, root, cwd, capture, events, bridgeEnvs, openedFor, context, writer: {
      send: event => { events.push(event as NormalizedMessage); },
      setSessionId: id => {
        nativeId = id;
        sessionsDb.assignProviderSessionId('app-google', id);
      },
    } });
  } finally {
    await runtime.abort('app-google');
    closeConnection();
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
    await rm(root, { recursive: true, force: true });
  }
}

test('managed SDK receives only its per-turn credential, not Google or node proxy secrets', async () => {
  await setup('managed', async ({ runtime, context, cwd, capture, bridgeEnvs, openedFor, writer }) => {
    await runtime.run('Through Copilot', { sessionId: 'app-google', cwd, model: 'gemini-4-carbon' }, writer, context);
    assert.deepEqual(openedFor, [sessionsDb.getSessionById('app-google')?.provider_session_id], 'its usage is recorded under its session');
    const body = await readFile(capture, 'utf8');
    assert.equal(JSON.parse(body).credentials.apiKey, 'per-turn-token');
    assert.equal(JSON.parse(body).managed, true);
    assert.doesNotMatch(body, /private-managed-proxy-key|unused-private-google-key/);
    assert.equal(bridgeEnvs.length, 1);
    assert.equal('DATABASE_PATH' in bridgeEnvs[0], false);
    assert.equal('CODEY_MANAGED' in bridgeEnvs[0], false);
    assert.equal('CODEY_PORTAL_SSO_KEY' in bridgeEnvs[0], false);
    assert.equal('COPILOT_API_CODEY_SIGNING_KEY_FILE' in bridgeEnvs[0], false);
    assert.equal('SERVER_PORT' in bridgeEnvs[0], false);
    assert.equal('JWT_SECRET' in bridgeEnvs[0], false);
  });
});

test('Google live usage equals reloaded history and the usage endpoint across resumed turns', async () => {
  await setup('usage', async ({ runtime, context, cwd, events, writer }) => {
    for (const [used, sessionTokens] of [[125, 125], [170, 295]]) {
      events.length = 0;
      await runtime.run('Usage test', { sessionId: 'app-google', cwd }, writer, context);
      const budgets = events.filter(event => event.text === 'token_budget');
      assert.equal(budgets.length, 1, 'repeated cumulative notifications are not additive');
      const snapshot = budgets[0].tokenBudget;
      assert.equal((snapshot as AnyRecord).used, used);
      assert.equal((snapshot as AnyRecord).sessionTokens, sessionTokens);
      assert.equal((snapshot as AnyRecord).total, 1_000_000);
      assert.ok(events.indexOf(budgets[0]) < events.findIndex(event => event.kind === 'complete'));
      const history = await new AntigravitySessionsProvider().fetchHistory('app-google', { limit: 1 });
      assert.deepEqual(history.tokenUsage, snapshot);
      assert.deepEqual(await providerTokenUsageService.getSessionTokenUsage('app-google'), snapshot);
    }
  });
});

test('Google usage survives a failed turn, before any result event', async () => {
  await setup('usage-error', async ({ runtime, context, cwd, events, writer }) => {
    await assert.rejects(() => runtime.run('Fail after usage', { sessionId: 'app-google', cwd }, writer, context));
    const snapshot = events.find(event => event.text === 'token_budget')?.tokenBudget;
    assert.equal((snapshot as AnyRecord).sessionTokens, 125);
    assert.deepEqual(await providerTokenUsageService.getSessionTokenUsage('app-google'), snapshot);
  });
});

test('Google reads the native context flushed only at harness exit', async () => {
  await setup('usage-late', async ({ runtime, context, cwd, events, writer }) => {
    await runtime.run('Late usage', { sessionId: 'app-google', cwd }, writer, context);
    const budgets = events.filter(event => event.text === 'token_budget');
    assert.equal((budgets[0].tokenBudget as AnyRecord).contextUsageAvailable, false);
    assert.equal((budgets.at(-1)!.tokenBudget as AnyRecord).used, 125);
    assert.equal((budgets.at(-1)!.tokenBudget as AnyRecord).sessionTokens, 125);
    assert.deepEqual(await providerTokenUsageService.getSessionTokenUsage('app-google'), budgets.at(-1)!.tokenBudget);
  });
});

test('unreadable optional native usage does not fail a Google turn or hide its history', async () => {
  await setup('usage-unreadable', async ({ runtime, context, cwd, events, writer }) => {
    await runtime.run('Optional metrics', { sessionId: 'app-google', cwd }, writer, context);
    assert.equal(events.find(event => event.kind === 'complete')?.success, true);
    const history = await new AntigravitySessionsProvider().fetchHistory('app-google');
    assert.equal(history.tokenUsage, undefined);
    assert.equal(history.messages.at(-1)?.content, 'Google response');
  });
});

test('Google cancellation retains already consumed usage without inventing a completion', async () => {
  await setup('usage-hold', async ({ runtime, context, cwd, events, writer }) => {
    await runtime.run('Cancel after usage', { sessionId: 'app-google', cwd }, {
      ...writer,
      send(event) {
        writer.send(event);
        if ((event as NormalizedMessage).kind === 'stream_delta') void runtime.abort('app-google');
      },
    }, context);
    assert.equal(events.filter(event => event.kind === 'complete').length, 0);
    const saved = await providerTokenUsageService.getSessionTokenUsage('app-google');
    assert.equal(saved.sessionTokens, 125);
    assert.equal(saved.used, 125);
  });
});

test('Google runtime passes the selected model/effort to SDK and persists resumable history', async () => {
  await setup('text', async ({ runtime, context, cwd, capture, events, writer }) => {
    await runtime.run('First prompt', { sessionId: 'app-google', cwd, model: 'gemini-4-argon', effort: 'medium' }, writer, context);
    const request = JSON.parse(await readFile(capture, 'utf8'));
    assert.equal(request.model, 'gemini-4-argon');
    assert.equal(request.effort, 'medium');
    assert.equal(request.resume, false);
    assert.equal(sessionsDb.getSessionByProviderSessionId(request.conversationId)?.session_id, 'app-google');
    assert.equal(events.filter(event => event.kind === 'complete').length, 1);
    assert.equal(events.find(event => event.kind === 'complete')?.success, true);
    assert.equal(events.filter(event => event.kind === 'stream_delta').map(event => event.content).join(''), 'Google response');
    const history = await new AntigravitySessionsProvider().fetchHistory(request.conversationId, { limit: null });
    assert.deepEqual(history.messages.map(message => message.content), ['First prompt', 'Google response']);
    await runtime.run('Second prompt', { sessionId: 'app-google', cwd, model: 'gemini-4-carbon', effort: 'default' }, writer, context);
    const resumed = JSON.parse(await readFile(capture, 'utf8'));
    assert.equal(resumed.conversationId, request.conversationId);
    assert.equal(resumed.resume, true);
    assert.equal(resumed.model, 'gemini-4-carbon');
    assert.equal(resumed.effort, undefined);
    const page = await new AntigravitySessionsProvider().fetchHistory(request.conversationId, { limit: 2 });
    assert.deepEqual(page.messages.map(message => message.content), ['Second prompt', 'Google response']);
    assert.equal(page.hasMore, true);
    const nativeState = path.join(antigravitySessionStore.directory(request.conversationId), 'sdk');
    await mkdir(nativeState, { recursive: true });
    await writeFile(path.join(nativeState, 'trajectory.bin'), 'private native history');
    const deleted = await sessionsService.deleteOrArchiveSessionById('app-google', { force: true, deletedFromDisk: true });
    assert.equal(deleted.deletedFromDisk, true);
    await assert.rejects(() => readFile(path.join(nativeState, 'trajectory.bin')), { code: 'ENOENT' });
    assert.equal(await new AntigravitySessionsProvider().deletePersistedSession(request.conversationId), false);
  });
});

for (const allow of [false, true]) {
  test(`Google SDK tool permission ${allow ? 'approval' : 'denial'} reaches the child`, async () => {
    await setup('permission', async ({ runtime, context, cwd, events, writer }) => {
      const sending = runtime.run('Run tool', { sessionId: 'app-google', cwd }, {
        ...writer,
        send(event) {
          writer.send(event);
          const value = event as NormalizedMessage;
          if (value.kind === 'permission_request') {
            assert.equal(runtime.permissions?.listPending('app-google').length, 1);
            assert.deepEqual(value.context, { canRemember: false });
            runtime.permissions?.resolve(value.requestId!, { allow });
          }
        },
      }, context);
      await sending;
      assert.equal(runtime.permissions?.listPending('app-google').length, 0);
      assert.equal(events.find(event => event.kind === 'tool_result')?.isError, !allow);
      assert.equal(typeof events.find(event => event.kind === 'tool_result')?.content, 'string');
      assert.equal(events.filter(event => event.kind === 'tool_use').length, 1);
      assert.equal(events.find(event => event.kind === 'tool_use')?.toolId, 'copilot-call-id');
      assert.equal(events.find(event => event.kind === 'tool_result')?.toolId, 'copilot-call-id');
    });
  });
}

test('Google SDK questions reuse the existing AskUserQuestion payload', async () => {
  await setup('question', async ({ runtime, context, cwd, writer }) => {
    await runtime.run('Ask', { sessionId: 'app-google', cwd }, {
      ...writer,
      send(event) {
        writer.send(event);
        const value = event as NormalizedMessage;
        if (value.kind === 'permission_request') {
          const input = value.input as AnyRecord;
          assert.equal(input.questions[0].options[0].label, 'First');
          runtime.permissions?.resolve(value.requestId!, { allow: true, updatedInput: { answers: { 'Choose a name': 'First' } } });
        }
      },
    }, context);
  });
});

test('Google stop closes its owned SDK process and preserves partial output without duplicate completion', async () => {
  await setup('hold', async ({ runtime, context, cwd, events, writer }) => {
    let stopping: Promise<boolean> | undefined;
    await runtime.run('Wait', { sessionId: 'app-google', cwd }, {
      ...writer,
      send(event) {
        writer.send(event);
        if ((event as NormalizedMessage).kind === 'stream_delta') {
          stopping = Promise.resolve(runtime.abort('app-google'));
        }
      },
    }, context);
    assert.equal(await stopping, true);
    assert.equal(events.filter(event => event.kind === 'complete').length, 0);
    const nativeId = context.resolveProviderSessionId('app-google')!;
    const messages = await antigravitySessionStore.messages(nativeId);
    assert.equal(messages.at(-1)?.content, 'Google response');
    assert.equal(runtime.canInterrupt?.('app-google'), false);
  });
});

for (const mode of ['error', 'malformed', 'startup-hang', 'cancelled']) {
  test(`Google ${mode} settles with exactly one failed completion`, async () => {
    await setup(mode, async ({ runtime, context, cwd, events, writer }) => {
      await assert.rejects(() => runtime.run('Fail', { sessionId: 'app-google', cwd }, writer, context));
      const completions = events.filter(event => event.kind === 'complete');
      assert.equal(completions.length, 1);
      assert.equal(completions[0].success, false);
    });
  });
}

test('missing Google credentials fail before launching an SDK process', async () => {
  await setup('text', async ({ runtime, context, cwd, events, writer }) => {
    await writeFile(process.env.CODEY_ANTIGRAVITY_CONFIG!, '{}');
    await assert.rejects(() => runtime.run('Do not run', { sessionId: 'app-google', cwd }, writer, context), /credentials/);
    assert.equal(events.some(event => event.kind === 'session_created'), false);
  });
});

test('Google attachments cannot expose files outside the workspace/upload roots', async () => {
  await setup('text', async ({ runtime, context, cwd, root, events, writer }) => {
    const secret = path.join(root, 'outside.txt');
    await writeFile(secret, 'must not reach the model');
    await assert.rejects(() => runtime.run('Read attachment', {
      sessionId: 'app-google', cwd, files: [{ path: secret }],
    }, writer, context), /attachments must be/);
    assert.equal(events.some(event => event.kind === 'session_created'), false);
  });
});

test('Google runtime wires hooks, MCP tool filters, CODEY_ANTIGRAVITY_SESSION_ID, and xhigh effort', async () => {
  await setup('hooks', async ({ runtime, context, cwd, root, capture, events, writer }) => {
    const sessionEndLog = path.join(root, 'session-end.json');
    const hookScript = path.join(root, 'hook.mjs');
    await writeFile(hookScript, [
      'import { readFileSync, writeFileSync } from "node:fs";',
      'const payload = JSON.parse(readFileSync(0, "utf8"));',
      'if (payload.hook_event_name === "SessionStart") {',
      '  console.log(JSON.stringify({ hookSpecificOutput: { additionalContext: `brief:${process.env.CODEY_MEMORY_LAUNCH_ID || ""}` } }));',
      '} else if (payload.hook_event_name === "PreToolUse") {',
      '  console.log(JSON.stringify({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: "dangerous rm blocked" } }));',
      '} else if (payload.hook_event_name === "Stop") {',
      '  console.log(JSON.stringify({ decision: "block", reason: "run tests first" }));',
      '} else if (payload.hook_event_name === "SessionEnd") {',
      `  writeFileSync(${JSON.stringify(sessionEndLog)}, JSON.stringify(payload));`,
      '}',
    ].join('\n'));
    await writeFile(process.env.CODEY_ANTIGRAVITY_HOOKS!, JSON.stringify({
      hooks: {
        SessionStart: [{ hooks: [{ type: 'command', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(hookScript)}` }] }],
        PreToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(hookScript)}` }] }],
        Stop: [{ hooks: [{ type: 'command', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(hookScript)}` }] }],
        SessionEnd: [{ hooks: [{ type: 'command', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(hookScript)}` }] }],
      },
    }));
    await mkdir(path.join(cwd, '.antigravity'), { recursive: true });
    await writeFile(path.join(cwd, '.antigravity', 'mcp.json'), JSON.stringify({
      mcpServers: {
        other_teams: {
          command: 'codey',
          args: ['other', 'mcp', 'teams'],
          enabled_tools: ['ListChats'],
          timeout_seconds: 120,
        },
      },
    }));

    await runtime.run('Check hooks', {
      sessionId: 'app-google',
      cwd,
      model: 'gemini-4-neon',
      effort: 'xhigh',
      memoryLaunchId: 'launch-ticket-42',
    }, writer, context);

    const request = JSON.parse(await readFile(capture, 'utf8'));
    assert.equal(request.effort, 'extra_high');
    assert.equal(request.context, 'brief:launch-ticket-42');
    assert.equal(request.envSessionId, request.conversationId);
    assert.deepEqual(request.hookEvents, ['PreToolUse', 'Stop']);
    const teamsServer = request.mcpServers.find((entry: AnyRecord) => entry.name === 'other_teams');
    assert.deepEqual(teamsServer?.enabled_tools, ['ListChats']);
    assert.equal(teamsServer?.timeout_seconds, 120);

    const hookResults = JSON.parse(await readFile(`${capture}.hooks.json`, 'utf8'));
    assert.equal(hookResults['hook-pre-1'].result.permissionDecision, 'deny');
    assert.equal(hookResults['hook-pre-1'].result.permissionDecisionReason, 'dangerous rm blocked');
    assert.equal(hookResults['hook-stop-1'].result.blocked, true);
    assert.equal(hookResults['hook-stop-1'].result.reason, 'run tests first');

    const sessionEnd = JSON.parse(await readFile(sessionEndLog, 'utf8'));
    assert.equal(sessionEnd.hook_event_name, 'SessionEnd');
    assert.equal(sessionEnd.session_id, request.conversationId);
    assert.equal(events.find(event => event.kind === 'complete')?.success, true);
  });
});

test('resuming an Antigravity session cancels stale RUNNING/PENDING steps across root and subagent trajectory DBs before launching the SDK bridge', async () => {
  await setup('text', async ({ runtime, context, cwd, writer }) => {
    await runtime.run('Initial turn', { sessionId: 'app-google', cwd, model: 'gemini-4-carbon' }, writer, context);
    const nativeId = context.resolveProviderSessionId('app-google')!;
    const trajDir = path.join(antigravitySessionStore.directory(nativeId), 'sdk', 'trajectories');
    await mkdir(trajDir, { recursive: true });

    const rootDbPath = path.join(trajDir, `${nativeId}.db`);
    const subagentDbPath = path.join(trajDir, 'subagent-worker.db');
    const writeStaleDb = (dbPath: string, status: number) => {
      const db = new Database(dbPath);
      db.pragma('journal_mode = WAL');
      db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)');
      // field 1 (step_type) = 21 (RUN_COMMAND), field 4 (status) = status
      db.prepare('INSERT INTO steps VALUES (0, 21, ?, ?)').run(status, Buffer.from([0x08, 21, 0x20, status]));
      db.close();
    };
    writeStaleDb(rootDbPath, 2); // RUNNING
    writeStaleDb(subagentDbPath, 1); // PENDING

    await runtime.run('Follow-up turn', { sessionId: 'app-google', cwd, model: 'gemini-4-carbon' }, writer, context);

    for (const dbPath of [rootDbPath, subagentDbPath]) {
      const db = new Database(dbPath, { readonly: true });
      const row = db.prepare('SELECT status, step_payload FROM steps WHERE idx = 0').get() as {
        status: number;
        step_payload: Buffer;
      };
      db.close();
      assert.equal(row.status, 6);
      assert.deepEqual(row.step_payload, Buffer.from([0x08, 21, 0x20, 6]));
    }
  });
});


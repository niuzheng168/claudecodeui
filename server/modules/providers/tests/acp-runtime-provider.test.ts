import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { IProviderRuntime } from '@/shared/interfaces.js';
import type {
  NormalizedMessage,
  ProviderRuntimeContext,
  ProviderRuntimeWriter,
} from '@/shared/types.js';
import {
  DEFAULT_ACP_CAPABILITIES,
  type AcpDialect,
} from '@/modules/providers/acp/dialects/acp-dialect.js';
import { AcpSharedServerPool } from '@/modules/providers/acp/pool/acp-shared-server-pool.js';
import { AcpRuntimeProvider } from '@/modules/providers/acp/runtime/acp-runtime.provider.js';
import { AcpTranscriptStore } from '@/modules/providers/acp/runtime/acp-transcript-store.js';
import { AcpUsageStore } from '@/modules/providers/acp/runtime/acp-usage-store.js';

import type { FakeAcpScenario } from './fixtures/fake-acp-agent.js';

const FIXTURE_PATH = fileURLToPath(new URL('./fixtures/fake-acp-agent.ts', import.meta.url));
const TSX_LOADER = import.meta.resolve('tsx/esm');

let tempRoot = '';
let binDir = '';
let wrapperPath = '';
let projectDir = '';
let logCounter = 0;

function createMockWriter() {
  const sent: NormalizedMessage[] = [];
  const nativeIds: string[] = [];
  const writer: ProviderRuntimeWriter = {
    userId: 'user-1',
    send(data: unknown) {
      sent.push(data as NormalizedMessage);
    },
    setSessionId(id: string) {
      nativeIds.push(id);
    },
  };
  return { writer, sent, nativeIds };
}

function createMockContext(existingProviderSessionId: string | null = null): ProviderRuntimeContext {
  return {
    resolveProviderSessionId: () => existingProviderSessionId,
    resolveResumeModel: async (_sessionId, requestedModel) => requestedModel ?? undefined,
    getProviderModels: async () => ({ OPTIONS: [{ value: 'default', label: 'Default' }], DEFAULT: 'default' }),
    normalizeMessage: () => [],
    isProviderInstalled: async () => true,
  };
}

function makeDialect(
  scenario: FakeAcpScenario,
  logFile: string,
  extra: Partial<AcpDialect> = {},
): AcpDialect {
  return {
    id: 'acp-fake',
    displayName: 'Fake ACP',
    source: 'custom',
    command: wrapperPath,
    buildArgs: () => ['acp'],
    env: {
      FAKE_ACP_SCENARIO: JSON.stringify(scenario),
      FAKE_ACP_LOG: logFile,
    },
    poolPolicy: {
      cwdScope: 'shared-multi-cwd',
      idleTtlMs: 60_000,
    },
    capabilities: DEFAULT_ACP_CAPABILITIES,
    historyMode: 'codey-jsonl',
    ...extra,
  };
}

async function readLog(logFile: string): Promise<Array<Record<string, unknown>>> {
  const raw = await readFile(logFile, 'utf8').catch(() => '');
  return raw
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

before(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'acp-runtime-test-'));
  binDir = path.join(tempRoot, 'bin');
  projectDir = path.join(tempRoot, 'project');
  await Promise.all([mkdir(binDir), mkdir(projectDir)]);

  wrapperPath = path.join(binDir, 'fake-acp-runtime');
  await writeFile(
    wrapperPath,
    `#!/bin/sh\nunset TSX_TSCONFIG_PATH\nexec "${process.execPath}" --import "${TSX_LOADER}" "${FIXTURE_PATH}" "$@"\n`,
    'utf8',
  );
  await chmod(wrapperPath, 0o755);
});

after(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

test('runs full turn end-to-end: streaming text, thinking, tools with diff, usage, JSONL transcript, and exactly one complete', async () => {
  const logFile = path.join(tempRoot, `rt-${++logCounter}.jsonl`);
  const sessionsDir = path.join(tempRoot, `sessions-${logCounter}`);
  const pool = new AcpSharedServerPool({ installExitHook: false, killGraceMs: 250 });
  const transcriptStore = new AcpTranscriptStore({ baseDir: sessionsDir });
  const usageStore = new AcpUsageStore(transcriptStore);

  const dialect = makeDialect(
    {
      bannerLines: ['Starting fake ACP agent v1.0'],
      earlyUpdatesOnNew: [
        {
          sessionUpdate: 'config_option_update',
          configOptions: [
            {
              id: 'model',
              category: 'model',
              currentValue: 'fast-model',
              options: [
                { value: 'fast-model', name: 'Fast Model' },
                { value: 'pro-model', name: 'Pro Model' },
              ],
            },
            {
              id: 'reasoning_effort',
              category: 'thought_level',
              currentValue: 'medium',
              options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
            },
          ],
        },
      ],
      promptSteps: [
        { type: 'thinking', text: 'Let me inspect the file.' },
        {
          type: 'tool',
          toolCallId: 'tc-1',
          title: 'edit',
          kind: 'edit',
          rawInput: { path: 'src/app.ts' },
          status: 'completed',
          outputText: 'Applied edit',
          diff: { path: 'src/app.ts', oldText: 'const x = 1;', newText: 'const x = 2;' },
        },
        { type: 'text', text: 'Hello world!', chunks: ['Hello ', 'world!'] },
        { type: 'usage', used: 1200, size: 128000, inputTokens: 900, outputTokens: 300, cachedReadTokens: 100 },
      ],
    },
    logFile,
  );

  const runtime = new AcpRuntimeProvider(dialect, pool, transcriptStore, usageStore, {
    notifyOnRunEnd: false,
    permissionOptions: { notifyOnActionRequired: false },
  });

  try {
    const { writer, sent, nativeIds } = createMockWriter();
    await runtime.run(
      'Update x to 2',
      { sessionId: 'app-sess-1', cwd: projectDir, model: 'pro-model', effort: 'high' },
      writer,
      createMockContext(null),
    );

    // Native session ID captured & session_created emitted.
    assert.equal(nativeIds.length, 1);
    assert.ok(sent.some((m) => m.kind === 'session_created' && m.newSessionId === nativeIds[0]));

    // Thinking, tool_use, tool_result with structured diff, stream_delta, stream_end.
    assert.ok(sent.some((m) => m.kind === 'thinking' && m.content === 'Let me inspect the file.'));
    assert.ok(sent.some((m) => m.kind === 'tool_use' && m.toolName === 'Edit' && m.toolId === 'tc-1'));
    const toolResult = sent.find((m) => m.kind === 'tool_result' && m.toolId === 'tc-1');
    assert.ok(toolResult);
    assert.deepEqual(toolResult.toolResult?.toolUseResult, {
      filePath: 'src/app.ts',
      oldString: 'const x = 1;',
      newString: 'const x = 2;',
    });

    const deltas = sent.filter((m) => m.kind === 'stream_delta').map((m) => m.text).join('');
    assert.equal(deltas, 'Hello world!');
    assert.ok(sent.some((m) => m.kind === 'stream_end'));

    // Exactly-One-Complete contract!
    const completes = sent.filter((m) => m.kind === 'complete');
    assert.equal(completes.length, 1);
    assert.equal(completes[0].exitCode, 0);
    assert.equal(completes[0].aborted, false);

    // Dynamic model catalog observed from early config_option_update.
    const observed = runtime.getObservedModels();
    assert.ok(observed);
    assert.deepEqual(observed.OPTIONS.map((o) => o.value), ['fast-model', 'pro-model']);
    assert.deepEqual(observed.OPTIONS[0].effort?.values.map((v) => v.value), ['low', 'medium', 'high']);

    // Usage recorded in AcpUsageStore and persisted in JSONL.
    const usage = await usageStore.readSessionUsage('acp-fake', 'app-sess-1');
    assert.ok(usage);
    assert.equal(usage.used, 1200);
    assert.equal(usage.total, 128000);
    assert.equal(usage.inputTokens, 900);
    assert.equal(usage.outputTokens, 300);

    // Transcript history readable & paginated via AcpTranscriptStore.
    const history = await transcriptStore.fetchHistory('acp-fake', 'app-sess-1', { limit: 2, offset: 0 });
    assert.ok(history.total >= 4);
    assert.equal(history.messages.length, 2);
    assert.equal(history.hasMore, true);
    const fullHistory = await transcriptStore.fetchHistory('acp-fake', 'app-sess-1');
    assert.ok(fullHistory.messages.some((m) => m.role === 'user' && m.content === 'Update x to 2'));
    assert.ok(fullHistory.messages.some((m) => m.role === 'assistant' && m.kind === 'text' && m.content === 'Hello world!'));

    // Verify model & effort config options were sent to the agent.
    const log = await readLog(logFile);
    const setConfigs = log.filter((e) => e.type === 'request' && e.method === 'session/set_config_option');
    assert.ok(setConfigs.some((e) => (e.params as { value: string }).value === 'pro-model'));
    assert.ok(setConfigs.some((e) => (e.params as { value: string }).value === 'high'));
  } finally {
    await pool.closeAll();
  }
});

test('suppresses session/load replay frames while still applying live config_option_update metadata and retries -32000 auth', async () => {
  const logFile = path.join(tempRoot, `rt-${++logCounter}.jsonl`);
  const pool = new AcpSharedServerPool({ installExitHook: false, killGraceMs: 250 });

  const dialect = makeDialect(
    {
      requireAuth: true,
      authMethods: [{ id: 'api_key', name: 'API Key' }],
      loadReplayUpdates: [
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'REPLAYED_OLD_TEXT' } },
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'old-tc',
          title: 'read',
          kind: 'read',
          status: 'completed',
        },
        {
          sessionUpdate: 'config_option_update',
          configOptions: [
            { id: 'model', category: 'model', currentValue: 'reloaded-model', options: [{ value: 'reloaded-model' }] },
          ],
        },
      ],
      promptSteps: [{ type: 'text', text: 'FRESH_REPLY' }],
    },
    logFile,
    {
      selectAuthMethod: ({ advertised }) => (advertised.includes('api_key') ? 'api_key' : undefined),
    },
  );

  const runtime = new AcpRuntimeProvider(dialect, pool, new AcpTranscriptStore({ baseDir: path.join(tempRoot, `s-${logCounter}`) }), undefined, {
    notifyOnRunEnd: false,
    permissionOptions: { notifyOnActionRequired: false },
  });

  try {
    const { writer, sent } = createMockWriter();
    await runtime.run(
      'Follow up',
      { sessionId: 'app-load-1', cwd: projectDir },
      writer,
      createMockContext('existing-native-1'),
    );

    const streamedText = sent.filter((m) => m.kind === 'stream_delta').map((m) => m.text).join('');
    assert.equal(streamedText, 'FRESH_REPLY', 'replayed history text must be suppressed');
    assert.equal(sent.some((m) => m.toolId === 'old-tc'), false, 'replayed tool calls must be suppressed');
    assert.equal(runtime.getObservedModels()?.DEFAULT, 'reloaded-model', 'config metadata updates during replay must still apply');

    const log = await readLog(logFile);
    assert.ok(log.some((e) => e.type === 'request' && e.method === 'authenticate'));
  } finally {
    await pool.closeAll();
  }
});

test('bridges interactive permissions (allow_once, allow_always memory, deny, timeout) and protects AskUserQuestion from bypassPermissions', async () => {
  const logFile = path.join(tempRoot, `rt-${++logCounter}.jsonl`);
  const pool = new AcpSharedServerPool({ installExitHook: false, killGraceMs: 250 });

  const permOptions = [
    { optionId: 'opt-allow-once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'opt-allow-always', name: 'Always allow', kind: 'allow_always' },
    { optionId: 'opt-reject-once', name: 'Reject', kind: 'reject_once' },
  ];

  const dialect = makeDialect(
    {
      turns: [
        // Turn 1: interactive allow_always + second identical call auto-remembered + AskUserQuestion under bypassPermissions.
        [
          {
            type: 'permission',
            toolCall: { kind: 'execute', title: 'bash', rawInput: { command: 'npm test' } },
            options: permOptions,
          },
          {
            type: 'permission',
            toolCall: { kind: 'execute', title: 'bash', rawInput: { command: 'npm test' } },
            options: permOptions,
          },
          {
            type: 'custom_request',
            method: 'cursor/ask_question',
            params: {
              questionId: 'q1',
              question: 'Pick a target',
              options: [{ id: 'a', label: 'Alpha' }, { id: 'b', label: 'Beta' }],
            },
          },
          { type: 'text', text: 'Done turn 1' },
        ],
        // Turn 2: denied permission.
        [
          {
            type: 'permission',
            toolCall: { kind: 'execute', title: 'bash', rawInput: { command: 'rm -rf /' } },
            options: permOptions,
          },
          { type: 'text', text: 'Done turn 2' },
        ],
      ],
    },
    logFile,
    {
      handleCustomRequest: (method, params) => {
        if (method !== 'cursor/ask_question') {
          return undefined;
        }
        const rec = params as { questionId: string; question: string; options: Array<{ id: string; label: string }> };
        return {
          kind: 'ask_user_question',
          questions: [
            {
              questionId: rec.questionId,
              question: rec.question,
              options: rec.options.map((o) => ({ label: o.label, value: o.id })),
            },
          ],
          mapAnswer: (decision) => {
            if (!decision.allow) {
              return { outcome: { outcome: 'cancelled' } };
            }
            return {
              outcome: {
                outcome: 'answered',
                answers: [{ questionId: rec.questionId, selectedOptionIds: ['b'] }],
              },
            };
          },
        };
      },
    },
  );

  const runtime = new AcpRuntimeProvider(dialect, pool, new AcpTranscriptStore({ baseDir: path.join(tempRoot, `s-${logCounter}`) }), undefined, {
    notifyOnRunEnd: false,
    permissionOptions: { approvalTimeoutMs: 5000, questionTimeoutMs: 5000, notifyOnActionRequired: false },
  });

  try {
    const sent1: NormalizedMessage[] = [];
    let nativeId = '';
    const promptRequestIds: string[] = [];

    const writer1: ProviderRuntimeWriter = {
      send(data: unknown) {
        const msg = data as NormalizedMessage;
        sent1.push(msg);
        if (msg.kind === 'permission_request' && msg.requestId) {
          promptRequestIds.push(msg.requestId);
          // Verify listPending exposes active request for reconnect recovery.
          assert.equal(runtime.permissions.listPending('perm-sess').length, 1);

          if (msg.toolName === 'AskUserQuestion') {
            runtime.permissions.resolve(msg.requestId, {
              allow: true,
              updatedInput: { answers: { 'Pick a target': 'Beta' } },
            });
          } else {
            // Approve with rememberEntry so second identical command is auto-approved!
            runtime.permissions.resolve(msg.requestId, { allow: true, rememberEntry: true });
            // Late duplicate reply must be a safe no-op.
            runtime.permissions.resolve(msg.requestId, { allow: false });
          }
        }
      },
      setSessionId(id: string) {
        nativeId = id;
      },
    };

    await runtime.run('run tests', { sessionId: 'perm-sess', cwd: projectDir, permissionMode: 'default' }, writer1, createMockContext(null));

    // Only 1 permission prompt + 1 AskUserQuestion prompt (the 2nd `npm test` was auto-approved via memory!).
    assert.equal(promptRequestIds.length, 2);

    // Turn 2: deny `rm -rf /`.
    const sent2: NormalizedMessage[] = [];
    const writer2: ProviderRuntimeWriter = {
      send(data: unknown) {
        const msg = data as NormalizedMessage;
        sent2.push(msg);
        if (msg.kind === 'permission_request' && msg.requestId) {
          runtime.permissions.resolve(msg.requestId, { allow: false });
        }
      },
    };
    await runtime.run('dangerous', { sessionId: 'perm-sess', cwd: projectDir, permissionMode: 'default' }, writer2, createMockContext(nativeId));

    const log = await readLog(logFile);
    const permReplies = log.filter((e) => e.type === 'permission_reply');
    assert.equal(permReplies.length, 3);
    assert.deepEqual(permReplies[0].reply, { outcome: { outcome: 'selected', optionId: 'opt-allow-always' } });
    assert.deepEqual(permReplies[1].reply, { outcome: { outcome: 'selected', optionId: 'opt-allow-always' } });
    assert.deepEqual(permReplies[2].reply, { outcome: { outcome: 'selected', optionId: 'opt-reject-once' } });

    const questionReplies = log.filter((e) => e.type === 'custom_request_reply');
    assert.equal(questionReplies.length, 1);
    assert.deepEqual(questionReplies[0].reply, {
      outcome: { outcome: 'answered', answers: [{ questionId: 'q1', selectedOptionIds: ['b'] }] },
    });

    // Verify AskUserQuestion is ALSO NOT auto-approved even when permissionMode === 'bypassPermissions'!
    const logBypass = path.join(tempRoot, `rt-${++logCounter}.jsonl`);
    const bypassDialect = makeDialect(
      {
        promptSteps: [
          {
            type: 'custom_request',
            method: 'elicitation/create',
            params: {
              message: 'Choose environment',
              requestedSchema: { properties: { env: { type: 'string', enum: ['staging', 'prod'] } } },
            },
          },
        ],
      },
      logBypass,
    );
    const bypassRuntime = new AcpRuntimeProvider(bypassDialect, pool, new AcpTranscriptStore({ baseDir: path.join(tempRoot, `s-${logCounter}`) }), undefined, {
      notifyOnRunEnd: false,
      permissionOptions: { approvalTimeoutMs: 120, questionTimeoutMs: 120, notifyOnActionRequired: false },
    });
    const { writer: bypassWriter, sent: bypassSent } = createMockWriter();
    await bypassRuntime.run(
      'deploy',
      { sessionId: 'bypass-q', cwd: projectDir, permissionMode: 'bypassPermissions' },
      bypassWriter,
      createMockContext(null),
    );
    assert.ok(
      bypassSent.some((m) => m.kind === 'permission_request' && m.toolName === 'AskUserQuestion'),
      'elicitation/create must still ask user under bypassPermissions',
    );
    assert.ok(
      bypassSent.some((m) => m.kind === 'permission_cancelled' && m.reason === 'timeout'),
      'unanswered prompt must cancel cleanly on timeout',
    );
  } finally {
    await pool.closeAll();
  }
});

test('chat.abort cancels cleanly, isolates stuck session when sibling shares process, and crash emits exactly one complete', async () => {
  const logFile = path.join(tempRoot, `rt-${++logCounter}.jsonl`);
  const pool = new AcpSharedServerPool({ installExitHook: false, killGraceMs: 200 });

  // 1. Graceful abort via session/cancel.
  const cancelDialect = makeDialect({ promptSteps: [{ type: 'hang' }] }, logFile);
  const cancelRuntime = new AcpRuntimeProvider(cancelDialect, pool, new AcpTranscriptStore({ baseDir: path.join(tempRoot, `s-${logCounter}`) }), undefined, {
    abortTimeoutMs: 2000,
    notifyOnRunEnd: false,
    permissionOptions: { notifyOnActionRequired: false },
  });

  try {
    const { writer, sent } = createMockWriter();
    const runPromise = cancelRuntime.run('long task', { sessionId: 'abort-ok', cwd: projectDir }, writer, createMockContext(null));
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(cancelRuntime.canInterrupt('abort-ok'), true);
    const aborted = await cancelRuntime.abort('abort-ok');
    assert.equal(aborted, true);
    await runPromise;

    const completes = sent.filter((m) => m.kind === 'complete');
    assert.equal(completes.length, 1);
    assert.equal(completes[0].aborted, true);
  } finally {
    await pool.closeAll();
  }

  // 2. Stuck abort with sibling session sharing the same server -> sibling MUST survive!
  const logSibling = path.join(tempRoot, `rt-${++logCounter}.jsonl`);
  const pool2 = new AcpSharedServerPool({ installExitHook: false, killGraceMs: 200 });
  const stuckDialect = makeDialect(
    {
      // Session 1 hangs ignoring cancel; session 2 completes normally after 350ms.
      promptSteps: [{ type: 'hang', ignoreCancel: true }],
    },
    logSibling,
  );
  const siblingRuntime = new AcpRuntimeProvider(stuckDialect, pool2, new AcpTranscriptStore({ baseDir: path.join(tempRoot, `s-${logCounter}`) }), undefined, {
    abortTimeoutMs: 120,
    notifyOnRunEnd: false,
    permissionOptions: { notifyOnActionRequired: false },
  });

  try {
    // Open a sibling lease on the same shared server to prove retireIfSolo spares it.
    const siblingLease = await pool2.open({ dialect: stuckDialect, cwd: projectDir });
    const sharedPid = siblingLease.pid!;

    const { writer, sent } = createMockWriter();
    const stuckRun = siblingRuntime.run('stuck', { sessionId: 'stuck-1', cwd: projectDir }, writer, createMockContext(null));
    await new Promise((resolve) => setTimeout(resolve, 150));
    await siblingRuntime.abort('stuck-1');
    await stuckRun;

    // Shared process MUST still be alive because siblingLease is active!
    assert.equal(siblingLease.server.isHealthy, true);
    assert.equal(siblingLease.pid, sharedPid);
    assert.equal(sent.filter((m) => m.kind === 'complete').length, 1);
    siblingLease.release();
  } finally {
    await pool2.closeAll();
  }

  // 3. Unexpected crash mid-turn emits error + exactly one complete(exitCode: 1).
  const logCrash = path.join(tempRoot, `rt-${++logCounter}.jsonl`);
  const pool3 = new AcpSharedServerPool({ installExitHook: false, killGraceMs: 200 });
  const crashDialect = makeDialect(
    { promptSteps: [{ type: 'text', text: 'partial' }, { type: 'crash', code: 1 }] },
    logCrash,
  );
  const crashRuntime = new AcpRuntimeProvider(crashDialect, pool3, new AcpTranscriptStore({ baseDir: path.join(tempRoot, `s-${logCounter}`) }), undefined, {
    notifyOnRunEnd: false,
    permissionOptions: { notifyOnActionRequired: false },
  });

  try {
    const { writer, sent } = createMockWriter();
    await assert.rejects(
      crashRuntime.run('boom', { sessionId: 'crash-1', cwd: projectDir }, writer, createMockContext(null)),
    );
    const completes = sent.filter((m) => m.kind === 'complete');
    assert.equal(completes.length, 1);
    assert.equal(completes[0].exitCode, 1);
    assert.ok(sent.some((m) => m.kind === 'error'));
  } finally {
    await pool3.closeAll();
  }
});

test('supports askSideQuestion via session/fork and delegates to legacyRuntime when fallback override is legacy', async () => {
  const logFile = path.join(tempRoot, `rt-${++logCounter}.jsonl`);
  const pool = new AcpSharedServerPool({ installExitHook: false, killGraceMs: 250 });

  let legacyCalled = false;
  const legacyRuntime: IProviderRuntime = {
    async run(_command, _options, writer) {
      legacyCalled = true;
      writer.send({ kind: 'complete', exitCode: 0, aborted: false });
      return { legacy: true };
    },
    abort: () => false,
  };

  const dialect = makeDialect(
    { forkAnswer: 'Side answer from forked ACP session.' },
    logFile,
    {
      fallback: {
        probeAcpSupport: async () => true,
        legacyRuntime,
        legacyCapabilities: DEFAULT_ACP_CAPABILITIES,
        transportOverrideEnv: 'TEST_ACP_FALLBACK_OVERRIDE',
      },
    },
  );

  const runtime = new AcpRuntimeProvider(dialect, pool, new AcpTranscriptStore({ baseDir: path.join(tempRoot, `s-${logCounter}`) }), undefined, {
    notifyOnRunEnd: false,
    permissionOptions: { notifyOnActionRequired: false },
  });

  try {
    // Side question over ACP session/fork.
    const chunks: string[] = [];
    const controller = new AbortController();
    const outcome = await runtime.askSideQuestion(
      {
        appSessionId: 'app-side-1',
        providerSessionId: 'fake-sess-1',
        projectPath: projectDir,
        question: 'What does foo() do?',
        model: null,
        signal: controller.signal,
      },
      { delta: (t) => chunks.push(t) },
      createMockContext('fake-sess-1'),
    );
    assert.equal(outcome.status, 'done');
    assert.equal(outcome.answer, 'Side answer from forked ACP session.');
    assert.equal(chunks.join(''), 'Side answer from forked ACP session.');

    // Legacy fallback gate via env override.
    process.env.TEST_ACP_FALLBACK_OVERRIDE = 'legacy';
    try {
      const { writer } = createMockWriter();
      await runtime.run('hi', { sessionId: 'legacy-1', cwd: projectDir }, writer, createMockContext(null));
      assert.equal(legacyCalled, true);
    } finally {
      delete process.env.TEST_ACP_FALLBACK_OVERRIDE;
    }
  } finally {
    await pool.closeAll();
  }
});

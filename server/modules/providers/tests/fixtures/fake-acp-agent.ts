/**
 * Deterministic offline fake ACP v1 stdio agent for testing `AcpJsonRpcPeer`,
 * `AcpSharedServerPool`, `AcpSharedServerSessionRouter`, `AcpRuntimeProvider`,
 * and `AcpWorkspaceCapabilitiesHandler` without any external agent CLI.
 *
 * Reads scenario configuration from `FAKE_ACP_SCENARIO` (inline JSON or
 * `@/path/to/scenario.json`) and appends JSONL audit records to `FAKE_ACP_LOG`.
 */

import fs from 'node:fs';
import readline from 'node:readline';

export type FakeAcpPromptStep =
  | { type: 'text'; text: string; chunks?: string[] }
  | { type: 'thinking'; text: string }
  | {
    type: 'tool';
    toolCallId: string;
    title: string;
    kind: string;
    rawInput?: unknown;
    status?: 'completed' | 'failed';
    outputText?: string;
    diff?: { path: string; oldText: string | null; newText: string };
  }
  | {
    type: 'usage';
    used: number;
    size?: number;
    inputTokens: number;
    outputTokens: number;
    cachedReadTokens?: number;
  }
  | { type: 'plan'; entries: Array<{ content: string; status?: string }> }
  | { type: 'session_info_update'; payload: Record<string, unknown> }
  | {
    type: 'permission';
    toolCall: Record<string, unknown>;
    options: Array<{ optionId: string; name?: string; kind: string }>;
  }
  | {
    type: 'custom_request';
    method: string;
    params: Record<string, unknown>;
  }
  | { type: 'invalid_json_line'; line: string }
  | { type: 'delay'; ms: number }
  | { type: 'crash'; code?: number }
  | { type: 'hang'; ignoreCancel?: boolean }
  | { type: 'error'; code: number; message: string };

export type FakeAcpScenario = {
  bannerLines?: string[];
  stderrLines?: string[];
  ignoreSigterm?: boolean;
  sigtermExitDelayMs?: number;
  initializeDelayMs?: number;
  hangInitialize?: boolean;
  agentCapabilities?: Record<string, unknown>;
  authMethods?: Array<{ id: string; name?: string }>;
  requireAuth?: boolean;
  earlyUpdatesOnNew?: Array<Record<string, unknown>>;
  loadReplayUpdates?: Array<Record<string, unknown>>;
  configOptions?: Array<Record<string, unknown>>;
  models?: {
    currentModelId?: string;
    availableModels?: Array<{ modelId: string; name?: string; description?: string }>;
  };
  modes?: {
    currentModeId?: string;
    availableModes?: Array<{ id: string; name?: string }>;
  };
  promptSteps?: FakeAcpPromptStep[];
  /** Per-turn step lists (indexed by 0-based prompt count for a session). */
  turns?: FakeAcpPromptStep[][];
  promptUsage?: Record<string, unknown>;
  forkAnswer?: string;
};

function loadScenario(): FakeAcpScenario {
  const raw = process.env.FAKE_ACP_SCENARIO;
  if (!raw) {
    return {};
  }
  try {
    if (raw.startsWith('@')) {
      return JSON.parse(fs.readFileSync(raw.slice(1), 'utf8')) as FakeAcpScenario;
    }
    return JSON.parse(raw) as FakeAcpScenario;
  } catch {
    return {};
  }
}

const logPath = process.env.FAKE_ACP_LOG;
function appendLog(entry: Record<string, unknown>): void {
  if (!logPath) {
    return;
  }
  fs.appendFileSync(logPath, `${JSON.stringify({ pid: process.pid, ts: Date.now(), ...entry })}\n`, 'utf8');
}

function sendJson(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const scenario = loadScenario();

appendLog({
  type: 'started',
  cwd: process.cwd(),
  argv: process.argv.slice(2),
  ownerPid: process.env.CLOUDCLI_ACP_OWNER_PID ?? null,
  dialect: process.env.CLOUDCLI_ACP_DIALECT ?? null,
});

if (scenario.ignoreSigterm) {
  process.on('SIGTERM', () => {
    appendLog({ type: 'sigterm_ignored' });
  });
} else if (scenario.sigtermExitDelayMs && scenario.sigtermExitDelayMs > 0) {
  process.on('SIGTERM', () => {
    appendLog({ type: 'sigterm_delayed', delayMs: scenario.sigtermExitDelayMs });
    setTimeout(() => {
      appendLog({ type: 'exiting_after_delay' });
      process.exit(0);
    }, scenario.sigtermExitDelayMs);
  });
}

if (scenario.stderrLines) {
  for (const line of scenario.stderrLines) {
    process.stderr.write(`${line}\n`);
  }
}

if (scenario.bannerLines) {
  for (const line of scenario.bannerLines) {
    process.stdout.write(`${line}\n`);
  }
}

let authenticated = !scenario.requireAuth;
let nextSessionCounter = 1;
let nextClientRequestId = 1000;

const pendingClientReplies = new Map<
  number | string,
  { resolve: (value: unknown) => void; reject: (error: Error) => void }
>();
const sessionTurnCounts = new Map<string, number>();
const forkedSessions = new Set<string>();
const activePromptCancels = new Map<string, () => void>();

function callClient(method: string, params: Record<string, unknown>): Promise<unknown> {
  const id = nextClientRequestId++;
  return new Promise((resolve, reject) => {
    pendingClientReplies.set(id, { resolve, reject });
    sendJson({ jsonrpc: '2.0', id, method, params });
  });
}

function sendResult(id: number | string, result: unknown): void {
  sendJson({ jsonrpc: '2.0', id, result });
}

function sendError(id: number | string, code: number, message: string, data?: unknown): void {
  sendJson({
    jsonrpc: '2.0',
    id,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  });
}

function sendSessionUpdate(sessionId: string, update: Record<string, unknown>): void {
  sendJson({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId, update },
  });
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function handleRequest(id: number | string, method: string, params: Record<string, unknown>): Promise<void> {
  appendLog({ type: 'request', method, params });

  switch (method) {
    case 'initialize': {
      if (scenario.hangInitialize) {
        return;
      }
      if (scenario.initializeDelayMs && scenario.initializeDelayMs > 0) {
        await sleep(scenario.initializeDelayMs);
      }
      sendResult(id, {
        protocolVersion: 1,
        agentInfo: { name: 'fake-acp-agent', version: '1.0.0' },
        agentCapabilities: scenario.agentCapabilities ?? {
          loadSession: true,
          promptCapabilities: { image: true },
          mcpCapabilities: { http: true, sse: false },
          sessionCapabilities: { fork: {}, close: {}, resume: {} },
        },
        authMethods: scenario.authMethods ?? [],
      });
      return;
    }

    case 'authenticate': {
      authenticated = true;
      sendResult(id, { authenticated: true, methodId: params.methodId });
      return;
    }

    case 'session/new': {
      if (!authenticated) {
        sendError(id, -32000, 'Authentication required');
        return;
      }
      const sessionId = `fake-sess-${nextSessionCounter++}`;
      if (scenario.earlyUpdatesOnNew) {
        for (const update of scenario.earlyUpdatesOnNew) {
          sendSessionUpdate(sessionId, update);
        }
      }
      sendResult(id, {
        sessionId,
        ...(scenario.configOptions ? { configOptions: scenario.configOptions } : {}),
        ...(scenario.models ? { models: scenario.models } : {}),
        ...(scenario.modes ? { modes: scenario.modes } : {}),
      });
      return;
    }

    case 'session/load': {
      if (!authenticated) {
        sendError(id, -32000, 'Authentication required');
        return;
      }
      const sessionId = String(params.sessionId ?? '');
      if (scenario.loadReplayUpdates) {
        for (const update of scenario.loadReplayUpdates) {
          sendSessionUpdate(sessionId, update);
        }
      }
      sendResult(id, {
        sessionId,
        ...(scenario.configOptions ? { configOptions: scenario.configOptions } : {}),
        ...(scenario.models ? { models: scenario.models } : {}),
        ...(scenario.modes ? { modes: scenario.modes } : {}),
      });
      return;
    }

    case 'session/resume': {
      if (!authenticated) {
        sendError(id, -32000, 'Authentication required');
        return;
      }
      sendResult(id, {
        sessionId: String(params.sessionId ?? ''),
        ...(scenario.configOptions ? { configOptions: scenario.configOptions } : {}),
      });
      return;
    }

    case 'session/fork': {
      const forkedId = `fake-fork-${nextSessionCounter++}`;
      forkedSessions.add(forkedId);
      sendResult(id, { sessionId: forkedId });
      return;
    }

    case 'session/set_mode':
    case 'session/set_model':
    case 'session/close': {
      sendResult(id, {});
      return;
    }

    case 'session/set_config_option': {
      sendResult(id, {
        configOptions: scenario.configOptions ?? [],
      });
      return;
    }

    case 'session/prompt': {
      const sessionId = String(params.sessionId ?? '');
      if (forkedSessions.has(sessionId)) {
        const text = scenario.forkAnswer ?? 'Forked side-question answer.';
        sendSessionUpdate(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text },
        });
        sendResult(id, { stopReason: 'end_turn' });
        return;
      }

      const turnIndex = sessionTurnCounts.get(sessionId) ?? 0;
      sessionTurnCounts.set(sessionId, turnIndex + 1);

      const steps: FakeAcpPromptStep[] = scenario.turns?.[turnIndex]
        ?? scenario.promptSteps
        ?? [{ type: 'text', text: `Echo(${sessionId}): ${extractPromptText(params.prompt)}` }];

      let cancelled = false;
      let cancelWaiter: (() => void) | null = null;
      activePromptCancels.set(sessionId, () => {
        cancelled = true;
        cancelWaiter?.();
      });

      try {
        for (const step of steps) {
          if (cancelled) {
            sendResult(id, { stopReason: 'cancelled' });
            return;
          }

          switch (step.type) {
            case 'text': {
              const chunks = step.chunks ?? [step.text];
              for (const chunk of chunks) {
                sendSessionUpdate(sessionId, {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: chunk },
                });
              }
              break;
            }

            case 'thinking': {
              sendSessionUpdate(sessionId, {
                sessionUpdate: 'agent_thought_chunk',
                content: { type: 'text', text: step.text },
              });
              break;
            }

            case 'tool': {
              sendSessionUpdate(sessionId, {
                sessionUpdate: 'tool_call',
                toolCallId: step.toolCallId,
                title: step.title,
                kind: step.kind,
                status: 'in_progress',
                rawInput: step.rawInput ?? {},
              });
              const contentBlocks: Array<Record<string, unknown>> = [];
              if (step.outputText) {
                contentBlocks.push({
                  type: 'content',
                  content: { type: 'text', text: step.outputText },
                });
              }
              if (step.diff) {
                contentBlocks.push({
                  type: 'diff',
                  path: step.diff.path,
                  oldText: step.diff.oldText,
                  newText: step.diff.newText,
                });
              }
              sendSessionUpdate(sessionId, {
                sessionUpdate: 'tool_call_update',
                toolCallId: step.toolCallId,
                status: step.status ?? 'completed',
                content: contentBlocks,
              });
              break;
            }

            case 'usage': {
              sendSessionUpdate(sessionId, {
                sessionUpdate: 'usage_update',
                used: step.used,
                size: step.size,
                inputTokens: step.inputTokens,
                outputTokens: step.outputTokens,
                cachedReadTokens: step.cachedReadTokens,
              });
              break;
            }

            case 'plan': {
              sendSessionUpdate(sessionId, {
                sessionUpdate: 'plan',
                entries: step.entries,
              });
              break;
            }

            case 'session_info_update': {
              sendSessionUpdate(sessionId, {
                sessionUpdate: 'session_info_update',
                ...step.payload,
              });
              break;
            }

            case 'permission': {
              const reply = await callClient('session/request_permission', {
                sessionId,
                toolCall: step.toolCall,
                options: step.options,
              });
              appendLog({ type: 'permission_reply', sessionId, reply });
              break;
            }

            case 'custom_request': {
              try {
                const reply = await callClient(step.method, {
                  sessionId,
                  ...step.params,
                });
                appendLog({ type: 'custom_request_reply', sessionId, method: step.method, reply });
              } catch (err) {
                appendLog({
                  type: 'custom_request_error',
                  sessionId,
                  method: step.method,
                  error: err instanceof Error ? err.message : String(err),
                });
              }
              break;
            }

            case 'invalid_json_line': {
              process.stdout.write(`${step.line}\n`);
              break;
            }

            case 'delay': {
              await sleep(step.ms);
              break;
            }

            case 'crash': {
              process.exit(step.code ?? 1);
              return;
            }

            case 'hang': {
              await new Promise<void>((resolve) => {
                if (step.ignoreCancel) {
                  // Intentionally never resolves so client tests abort timeout isolation.
                  return;
                }
                if (cancelled) {
                  resolve();
                  return;
                }
                cancelWaiter = resolve;
              });
              if (cancelled) {
                sendResult(id, { stopReason: 'cancelled' });
                return;
              }
              break;
            }

            case 'error': {
              sendError(id, step.code, step.message);
              return;
            }
          }
        }

        sendResult(id, {
          stopReason: cancelled ? 'cancelled' : 'end_turn',
          ...(scenario.promptUsage ? { usage: scenario.promptUsage } : {}),
        });
      } finally {
        activePromptCancels.delete(sessionId);
      }
      return;
    }

    default:
      sendError(id, -32601, `Method not found: ${method}`);
  }
}

function extractPromptText(prompt: unknown): string {
  if (!Array.isArray(prompt)) {
    return '';
  }
  return prompt
    .map((block) => (block && typeof block === 'object' && 'text' in block ? String((block as { text: unknown }).text) : ''))
    .filter(Boolean)
    .join(' ');
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) {
    return;
  }
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return;
  }

  const hasMethod = typeof msg.method === 'string';
  const hasId = typeof msg.id === 'number' || typeof msg.id === 'string';

  if (hasMethod && hasId) {
    void handleRequest(
      msg.id as number | string,
      msg.method as string,
      (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>,
    );
    return;
  }

  if (hasMethod && !hasId) {
    const method = msg.method as string;
    const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>;
    appendLog({ type: 'notification', method, params });
    if (method === 'session/cancel' && typeof params.sessionId === 'string') {
      activePromptCancels.get(params.sessionId)?.();
    }
    return;
  }

  if (!hasMethod && hasId) {
    const pending = pendingClientReplies.get(msg.id as number | string);
    if (pending) {
      pendingClientReplies.delete(msg.id as number | string);
      if (msg.error && typeof msg.error === 'object') {
        const err = msg.error as Record<string, unknown>;
        pending.reject(new Error(`RPC error ${err.code}: ${err.message}`));
      } else {
        pending.resolve(msg.result);
      }
    }
  }
});

rl.on('close', () => {
  if (scenario.ignoreSigterm) {
    // Keep process alive until SIGKILL to verify hard-kill escalation.
    setInterval(() => {}, 10_000);
    return;
  }
  if (scenario.sigtermExitDelayMs && scenario.sigtermExitDelayMs > 0) {
    // Let the SIGTERM handler control delayed exit timing.
    setTimeout(() => {
      process.exit(0);
    }, scenario.sigtermExitDelayMs);
    return;
  }
  process.exit(0);
});

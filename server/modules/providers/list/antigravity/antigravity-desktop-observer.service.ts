import { stat } from 'node:fs/promises';

import { sessionsDb } from '@/modules/database/index.js';
import {
  antigravityDesktopClient,
  type AntigravityDesktopClient,
} from '@/modules/providers/list/antigravity/antigravity-desktop.client.js';
import {
  desktopTranscriptPath,
  hasDesktopConversation,
  isDesktopTranscriptPath,
  readDesktopConversationSummary,
  readDesktopTranscriptMessages,
} from '@/modules/providers/list/antigravity/antigravity-desktop-store.service.js';
import { antigravitySessionStore } from '@/modules/providers/list/antigravity/antigravity-sessions.provider.js';
import { readAntigravityTokenUsage } from '@/modules/providers/list/antigravity/antigravity-usage.service.js';
import { createCompleteMessage, createNormalizedMessage } from '@/shared/index.js';
import type {
  NormalizedMessage,
  ProviderRuntimeContext,
  ProviderRuntimeObservation,
  ProviderRuntimeWriter,
} from '@/shared/index.js';

const DEFAULT_POLL_MS = 1_000;
const IDLE_CONFIRM_POLLS = 2;

const sleep = (ms: number, signal: AbortSignal): Promise<void> => new Promise((resolve) => {
  if (signal.aborted) {
    resolve();
    return;
  }
  const done = () => {
    clearTimeout(timer);
    signal.removeEventListener('abort', done);
    resolve();
  };
  const timer = setTimeout(done, ms);
  timer.unref?.();
  signal.addEventListener('abort', done, { once: true });
});

function sendSafe(writer: ProviderRuntimeWriter, message: NormalizedMessage): void {
  try {
    writer.send(message);
  } catch {
    // Disconnected client must not crash the observer loop.
  }
}

export type DesktopObserverOptions = {
  client?: AntigravityDesktopClient;
  pollMs?: number;
  desktopHome?: string;
  projectsDir?: string;
};

/**
 * Observes an actively running Antigravity Desktop conversation without sending
 * any input or taking over Desktop's SQLite lock:
 *
 * 1. Verifies via `ConversationService/GetConversation` (falling back to
 *    `conversation_summaries.db`) that Desktop is currently running a turn.
 * 2. Polls `transcript_full.jsonl` for newly completed/updated rows and emits
 *    deterministic `NormalizedMessage` items (tool uses, tool results, thinking,
 *    assistant replies, errors, and token usage) onto the chat websocket.
 * 3. Finishes cleanly with a `complete` message once Desktop returns to idle.
 */
export async function prepareAntigravityDesktopObservation(
  sessionId: string,
  context: ProviderRuntimeContext,
  options: DesktopObserverOptions = {},
): Promise<ProviderRuntimeObservation | null> {
  const nativeId = context.resolveProviderSessionId(sessionId);
  if (!nativeId) return null;
  const row = sessionsDb.getSessionById(sessionId);
  const desktopHome = options.desktopHome;
  const isDesktop = isDesktopTranscriptPath(row?.jsonl_path, desktopHome)
    || (!(await antigravitySessionStore.read(nativeId).catch(() => null)) && await hasDesktopConversation(nativeId, desktopHome));
  if (!isDesktop) return null;

  const client = options.client ?? antigravityDesktopClient;
  const summary = await readDesktopConversationSummary(nativeId, {
    desktopHome,
    projectsDir: options.projectsDir,
    client,
  });
  if (!summary?.running) return null;

  const transcriptPath = row?.jsonl_path && isDesktopTranscriptPath(row.jsonl_path, desktopHome)
    ? row.jsonl_path
    : desktopTranscriptPath(nativeId, desktopHome);
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const controller = new AbortController();
  let started = false;

  return {
    async start(writer: ProviderRuntimeWriter) {
      if (started) {
        throw new Error('This Antigravity Desktop observer has already been attached.');
      }
      started = true;
      await followAntigravityDesktopTurn({
        sessionId,
        nativeId,
        transcriptPath,
        writer,
        signal: controller.signal,
        client,
        pollMs,
        desktopHome,
        projectsDir: options.projectsDir,
        initialModel: row?.model ?? undefined,
      });
    },
    dispose() {
      controller.abort();
    },
  };
}

/**
 * Tails a Desktop conversation's `transcript_full.jsonl` and `GetConversation`
 * runState until Desktop becomes idle (or the observer is disposed).
 */
export async function followAntigravityDesktopTurn(input: {
  sessionId: string;
  nativeId: string;
  transcriptPath: string;
  writer: ProviderRuntimeWriter;
  signal: AbortSignal;
  client?: AntigravityDesktopClient;
  pollMs?: number;
  desktopHome?: string;
  projectsDir?: string;
  initialModel?: string;
  /** Skip emitting already-persisted messages up to this signature map. */
  baselineSignatures?: Map<string, string>;
}): Promise<'idle' | 'aborted'> {
  const client = input.client ?? antigravityDesktopClient;
  const pollMs = input.pollMs ?? DEFAULT_POLL_MS;
  const seen = input.baselineSignatures ? new Map(input.baselineSignatures) : new Map<string, string>();
  let lastMtimeMs = -1;
  let lastSize = -1;
  let lastUsageSerialized = '';
  let idlePolls = 0;

  sendSafe(input.writer, createNormalizedMessage({
    provider: 'antigravity',
    sessionId: input.sessionId,
    kind: 'status',
    text: 'Antigravity Desktop is running this turn',
    canInterrupt: false,
    canSteer: false,
  }));

  const emitUpdates = async (isInitialPass: boolean): Promise<void> => {
    const info = await stat(input.transcriptPath).catch(() => null);
    if (!info) return;
    if (!isInitialPass && info.mtimeMs === lastMtimeMs && info.size === lastSize) return;
    lastMtimeMs = info.mtimeMs;
    lastSize = info.size;

    const parsed = await readDesktopTranscriptMessages(input.transcriptPath, input.sessionId);
    for (const message of parsed.messages) {
      const id = typeof message.id === 'string' ? message.id : '';
      if (!id) continue;
      const signature = JSON.stringify([
        message.kind,
        message.content ?? '',
        message.toolName ?? '',
        message.isError ?? false,
      ]);
      if (seen.get(id) === signature) continue;
      seen.set(id, signature);
      // When attaching mid-turn without an explicit baseline, still emit messages
      // from the latest user turn forward so the live client catches up cleanly.
      if (!isInitialPass || !input.baselineSignatures) {
        sendSafe(input.writer, message);
      }
    }

    const tokenBudget = await readAntigravityTokenUsage(input.nativeId, input.transcriptPath, {
      model: input.initialModel ?? parsed.latestModel,
      precomputedNativeUsage: parsed.nativeUsage,
    }).catch(() => null);
    if (tokenBudget && (tokenBudget.sessionTokens !== undefined || tokenBudget.contextUsageAvailable)) {
      const serialized = JSON.stringify(tokenBudget);
      if (serialized !== lastUsageSerialized) {
        lastUsageSerialized = serialized;
        sendSafe(input.writer, createNormalizedMessage({
          provider: 'antigravity',
          sessionId: input.sessionId,
          kind: 'status',
          text: 'token_budget',
          tokenBudget,
        }));
      }
    }
  };

  // Seed seen map with messages prior to the latest user prompt when attaching
  // mid-turn so we only stream the active turn's messages live.
  if (!input.baselineSignatures) {
    const initial = await readDesktopTranscriptMessages(input.transcriptPath, input.sessionId).catch(() => null);
    if (initial && initial.messages.length > 0) {
      let lastUserIndex = -1;
      for (let i = initial.messages.length - 1; i >= 0; i -= 1) {
        if (initial.messages[i].kind === 'text' && initial.messages[i].role === 'user') {
          lastUserIndex = i;
          break;
        }
      }
      const cutoff = lastUserIndex >= 0 ? lastUserIndex : initial.messages.length;
      for (let i = 0; i < cutoff; i += 1) {
        const msg = initial.messages[i];
        if (typeof msg.id === 'string' && msg.id) {
          seen.set(msg.id, JSON.stringify([msg.kind, msg.content ?? '', msg.toolName ?? '', msg.isError ?? false]));
        }
      }
    }
  }

  let firstPass = true;
  while (!input.signal.aborted) {
    await emitUpdates(firstPass);
    firstPass = false;

    const live = await client.getConversation(input.nativeId).catch(() => null);
    let stillRunning: boolean;
    if (live?.state?.runState) {
      stillRunning = live.state.runState === 'RUN_STATE_RUNNING'
        || live.state.runState === 'RUN_STATE_CANCELLING';
    } else {
      const summary = await readDesktopConversationSummary(input.nativeId, {
        desktopHome: input.desktopHome,
        projectsDir: input.projectsDir,
        client,
      }).catch(() => null);
      stillRunning = Boolean(summary?.running);
    }

    if (stillRunning) {
      idlePolls = 0;
    } else {
      idlePolls += 1;
      if (idlePolls >= IDLE_CONFIRM_POLLS) {
        await emitUpdates(false);
        sendSafe(input.writer, createCompleteMessage({
          provider: 'antigravity',
          sessionId: input.sessionId,
          actualSessionId: input.nativeId,
          exitCode: 0,
        }));
        return 'idle';
      }
    }

    await sleep(pollMs, input.signal);
  }

  return 'aborted';
}

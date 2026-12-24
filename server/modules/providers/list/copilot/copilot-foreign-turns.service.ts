import type { Dirent } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

import { isOwnCopilotRuntime } from '@/modules/providers/list/copilot/copilot-client.service.js';
import { CopilotEventReader, parseCopilotEvent } from '@/modules/providers/list/copilot/copilot-events.service.js';
import type { CopilotEvent } from '@/modules/providers/list/copilot/copilot-events.service.js';
import { findCopilotProcess } from '@/modules/providers/list/copilot/copilot-process.service.js';
import {
  copilotSessionHolders, copilotSessionsRoot, copilotTranscriptPath, isCopilotSessionId,
} from '@/modules/providers/list/copilot/copilot-settings.service.js';
import { CopilotUsageMeter } from '@/modules/providers/list/copilot/copilot-usage.service.js';
import { createCompleteMessage, createNormalizedMessage } from '@/shared/index.js';
import type { ProviderRuntimeContext, ProviderRuntimeObservation, ProviderRuntimeWriter } from '@/shared/types.js';

const POLL_MS = 700;
const TAIL_BYTES = 512 * 1024;
const CHUNK_BYTES = 1024 * 1024;

// Copilot closes every turn with its accounting, and says nothing else that would tell.
const ENDS_TURN = new Set(['session.usage_checkpoint', 'session.shutdown', 'session.start', 'session.resume', 'session.error']);
const IN_TURN = new Set([
  'user.message', 'assistant.turn_start', 'assistant.message', 'assistant.turn_end', 'tool.execution_start', 'tool.execution_complete',
]);

/** A turn another Copilot process runs, such as the one behind Copilot's terminal. */
export type ForeignCopilotTurn = { nativeId: string; startedAt: number };

async function isHeldElsewhere(nativeId: string): Promise<boolean> {
  return (await copilotSessionHolders(nativeId)).some((pid) => !isOwnCopilotRuntime(pid));
}

/** When the turn under way at the end of a transcript began, or null when it is over. */
async function readTurnStart(nativeId: string): Promise<number | null> {
  const file = await open(copilotTranscriptPath(nativeId)).catch(() => null);
  if (!file) return null;
  let lines: string[];
  try {
    const { size } = await file.stat();
    const tail = Buffer.alloc(Math.min(size, TAIL_BYTES));
    await file.read(tail, 0, tail.length, size - tail.length);
    lines = tail.toString('utf8').split('\n').reverse();
  } finally {
    await file.close();
  }
  let startedAt: number | null = null;
  for (const line of lines) {
    const type = /^\{"type":"([\w.]+)"/.exec(line)?.[1] ?? '';
    if (!ENDS_TURN.has(type) && !IN_TURN.has(type)) continue;
    const event = parseCopilotEvent(line);
    // An agent in the background goes on after the turn that launched it.
    if (!event || event.agentId) continue;
    if (ENDS_TURN.has(type)) return startedAt;
    startedAt = Date.parse(event.timestamp);
    if (type === 'user.message' && event.data.delivery !== 'steering') return startedAt;
  }
  return startedAt;
}

async function readForeignTurn(nativeId: string): Promise<ForeignCopilotTurn | null> {
  if (!await isHeldElsewhere(nativeId)) return null;
  const startedAt = await readTurnStart(nativeId);
  return startedAt === null ? null : { nativeId, startedAt };
}

/** The running-sessions list shows these beside the turns Codey runs itself. */
export async function listForeignCopilotTurns(): Promise<ForeignCopilotTurn[]> {
  const entries = await readdir(copilotSessionsRoot(), { withFileTypes: true }).catch((): Dirent[] => []);
  const turns = await Promise.all(entries
    .filter((entry) => entry.isDirectory() && isCopilotSessionId(entry.name))
    .map((entry) => readForeignTurn(entry.name).catch(() => null)));
  return turns.filter((turn) => turn !== null);
}

/** Hands out what was appended to a transcript since the last look, whole lines only. */
function tailTranscript(file: FileHandle) {
  let offset = 0;
  let rest: Buffer = Buffer.alloc(0);
  return async (): Promise<CopilotEvent[]> => {
    const events: CopilotEvent[] = [];
    for (;;) {
      const chunk = Buffer.alloc(CHUNK_BYTES);
      const { bytesRead } = await file.read(chunk, 0, chunk.length, offset);
      if (!bytesRead) return events;
      offset += bytesRead;
      const data = Buffer.concat([rest, chunk.subarray(0, bytesRead)]);
      const end = data.lastIndexOf('\n') + 1;
      rest = data.subarray(end);
      for (const line of data.toString('utf8', 0, end).split('\n')) {
        const event = parseCopilotEvent(line);
        if (event) events.push(event);
      }
    }
  };
}

async function followTurn(nativeId: string, writer: ProviderRuntimeWriter, signal: AbortSignal): Promise<void> {
  const file = await open(copilotTranscriptPath(nativeId));
  const reader = new CopilotEventReader({ sessionId: nativeId, nativeId, live: true });
  const meter = new CopilotUsageMeter();
  try {
    const next = tailTranscript(file);
    // What is there already reaches the page with the history; the reader needs it to understand the rest.
    for (const event of await next()) {
      reader.read(event);
      meter.observe(event);
    }
    writer.send(createNormalizedMessage({
      kind: 'status', provider: 'copilot', sessionId: nativeId,
      text: 'Another GitHub Copilot process is running this turn', canInterrupt: false, canSteer: false,
    }));
    for (let over = await readTurnStart(nativeId) === null; !over && !signal.aborted;) {
      // Asked first, so that whatever the process wrote before it went is still read.
      const isHeld = await isHeldElsewhere(nativeId);
      for (const event of await next()) {
        for (const row of reader.read(event)) writer.send(row);
        const tokenBudget = meter.observe(event) ? meter.read() : null;
        if (tokenBudget) writer.send(createNormalizedMessage({ kind: 'status', provider: 'copilot', sessionId: nativeId, text: 'token_budget', tokenBudget }));
        if (!event.agentId && (ENDS_TURN.has(event.type) || event.type === 'user.message')) over = ENDS_TURN.has(event.type);
      }
      over ||= !isHeld;
      if (!over) await delay(POLL_MS, undefined, { signal }).catch(() => {});
    }
  } finally {
    reader.close();
    await file.close();
  }
}

/** The runtime lets an open page follow such a turn through its transcript. It cannot be steered or stopped from here. */
export async function prepareCopilotObservation(sessionId: string, context: ProviderRuntimeContext): Promise<ProviderRuntimeObservation | null> {
  const nativeId = context.resolveProviderSessionId(sessionId);
  if (!nativeId || !isCopilotSessionId(nativeId) || findCopilotProcess(sessionId)?.isBusy || !await readForeignTurn(nativeId)) return null;
  const following = new AbortController();
  return {
    async start(writer) {
      await followTurn(nativeId, writer, following.signal);
      writer.send(createCompleteMessage({ provider: 'copilot', sessionId: nativeId, exitCode: 0 }));
    },
    dispose: () => following.abort(),
  };
}

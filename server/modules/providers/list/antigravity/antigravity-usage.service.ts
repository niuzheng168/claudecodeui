import { type Dirent } from 'node:fs';
import { open, readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

import { antigravityGateway } from '@/modules/providers/list/antigravity/antigravity-gateway.service.js';
import { isDesktopTranscriptPath } from '@/modules/providers/list/antigravity/antigravity-desktop-store.service.js';
import { readObjectRecord } from '@/shared/index.js';
import type { AnyRecord, NormalizedMessage, ProviderTokenUsage } from '@/shared/index.js';

export type NativeTranscriptUsageStep = { input: number; output: number; cached: number };

export type NativeTranscriptUsageSummary = {
  steps: Map<number, NativeTranscriptUsageStep>;
  latestModel?: string;
};

type FileIdentity = {
  dev: bigint;
  ino: bigint;
  size: number;
  mtimeNs: bigint;
  ctimeNs: bigint;
};

type IncrementalLedgerBase = {
  identity: FileIdentity;
  /** Byte offset immediately after the last `\n`-terminated complete line. */
  offset: number;
  headFingerprint: Buffer;
  tailFingerprint: Buffer;
};

type NativeUsageLedger = IncrementalLedgerBase & {
  steps: Map<number, NativeTranscriptUsageStep>;
  latestModel?: string;
  newestStep: number;
  /** Result including any valid trailing non-newline-terminated line at `identity`. */
  effective: NativeTranscriptUsageSummary;
};

type JournalUsageSummary = {
  saved?: AnyRecord;
  lastSdkUsage?: AnyRecord;
  sessionTokens?: number;
};

type JournalUsageLedger = IncrementalLedgerBase & {
  summary: JournalUsageSummary;
  /** Result including any valid trailing non-newline-terminated line at `identity`. */
  effective: JournalUsageSummary;
};

const MAX_USAGE_LEDGERS = 100;
const FINGERPRINT_BYTES = 64;
const READ_CHUNK_BYTES = 4 * 1024 * 1024;

const nativeUsageLedgers = new Map<string, NativeUsageLedger>();
const nativeUsageReads = new Map<string, Promise<NativeTranscriptUsageSummary>>();

const journalUsageLedgers = new Map<string, JournalUsageLedger>();
const journalUsageReads = new Map<string, Promise<JournalUsageSummary>>();

const count = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

function sameFileIdentity(a: FileIdentity, b: FileIdentity): boolean {
  return a.dev === b.dev
    && a.ino === b.ino
    && a.size === b.size
    && a.mtimeNs === b.mtimeNs
    && a.ctimeNs === b.ctimeNs;
}

function touchLru<T>(cache: Map<string, T>, key: string, value: T): void {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > MAX_USAGE_LEDGERS) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

async function readFingerprintSlice(
  handle: Awaited<ReturnType<typeof open>>,
  position: number,
  length: number,
): Promise<Buffer> {
  if (length <= 0) return Buffer.alloc(0);
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, position);
  return buffer.subarray(0, bytesRead);
}

async function canResumeLedger(
  handle: Awaited<ReturnType<typeof open>>,
  previous: IncrementalLedgerBase | undefined,
  identity: FileIdentity,
): Promise<boolean> {
  if (!previous) return false;
  if (previous.identity.dev !== identity.dev || previous.identity.ino !== identity.ino) return false;
  if (previous.offset <= 0 || previous.offset > identity.size) return false;
  if (previous.headFingerprint.length > 0) {
    const head = await readFingerprintSlice(handle, 0, previous.headFingerprint.length);
    if (!head.equals(previous.headFingerprint)) return false;
  }
  if (previous.tailFingerprint.length > 0) {
    const tailPos = Math.max(0, previous.offset - previous.tailFingerprint.length);
    const tail = await readFingerprintSlice(handle, tailPos, previous.tailFingerprint.length);
    if (!tail.equals(previous.tailFingerprint)) return false;
  }
  return true;
}

function applyNativeUsageLine(
  target: {
    steps: Map<number, NativeTranscriptUsageStep>;
    latestModel?: string;
    newestStep: number;
  },
  line: string,
): void {
  if (!line || !line.includes('"PLANNER_RESPONSE"')) return;
  let row: AnyRecord | null;
  try { row = readObjectRecord(JSON.parse(line)); }
  catch { return; } // A writer may still be appending the final row.
  if (row?.source !== 'MODEL' || row.type !== 'PLANNER_RESPONSE'
    || count(row.step_index) === undefined) return;
  if (typeof row.model === 'string' && row.model.trim() && row.step_index >= target.newestStep) {
    target.newestStep = row.step_index;
    target.latestModel = row.model.trim().replace(/-(?:minimal|low|medium|high|xhigh|extra_high)$/i, '');
  }
  const input = count(row.input_tokens);
  const output = count(row.output_tokens);
  const cached = count(row.cache_read_tokens) ?? 0;
  if (input === undefined || output === undefined || input + cached + output === 0) return;
  // Unlike Gemini usageMetadata, these native log inputs EXCLUDE cache
  // hits. Native output already includes thinking; add neither twice.
  target.steps.set(row.step_index, { input: input + cached, output, cached });
}

function applyJournalUsageRow(target: JournalUsageSummary, message: AnyRecord | null): void {
  if (message?.kind !== 'status') return;
  if (message.text === 'token_budget') {
    const value = readObjectRecord(message.tokenBudget);
    if (value) target.saved = value;
    const total = count(value?.sessionTokens);
    if (total !== undefined) target.sessionTokens = Math.max(target.sessionTokens ?? 0, total);
  } else if (message.text === 'antigravity_usage') {
    target.lastSdkUsage = readObjectRecord(message.googleUsage) ?? target.lastSdkUsage;
    const total = count(target.lastSdkUsage?.total_token_count);
    if (total !== undefined) target.sessionTokens = Math.max(target.sessionTokens ?? 0, total);
  }
}

function applyJournalUsageLine(target: JournalUsageSummary, line: string): void {
  if (!line || (!line.includes('"token_budget"') && !line.includes('"antigravity_usage"'))) return;
  try {
    applyJournalUsageRow(target, readObjectRecord(JSON.parse(line)));
  } catch {
    // A crash or concurrent writer can leave one partial final line.
  }
}

function summarizeJournalMessages(messages: NormalizedMessage[]): JournalUsageSummary {
  const summary: JournalUsageSummary = {};
  for (const message of messages) {
    applyJournalUsageRow(summary, message);
  }
  return summary;
}

async function readNativeTranscriptUsageUncached(file: string): Promise<NativeTranscriptUsageSummary> {
  let fileStat;
  try {
    fileStat = await stat(file, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      nativeUsageLedgers.delete(file);
      return { steps: new Map() };
    }
    throw error;
  }

  const statIdentity: FileIdentity = {
    dev: fileStat.dev,
    ino: fileStat.ino,
    size: Number(fileStat.size),
    mtimeNs: fileStat.mtimeNs,
    ctimeNs: fileStat.ctimeNs,
  };
  const previous = nativeUsageLedgers.get(file);
  if (previous && sameFileIdentity(previous.identity, statIdentity)) {
    touchLru(nativeUsageLedgers, file, previous);
    return previous.effective;
  }

  let handle;
  try {
    handle = await open(file, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      nativeUsageLedgers.delete(file);
      return { steps: new Map() };
    }
    throw error;
  }

  try {
    const fdStat = await handle.stat({ bigint: true });
    const identity: FileIdentity = {
      dev: fdStat.dev,
      ino: fdStat.ino,
      size: Number(fdStat.size),
      mtimeNs: fdStat.mtimeNs,
      ctimeNs: fdStat.ctimeNs,
    };

    const resumable = await canResumeLedger(handle, previous, identity);
    const ledgerState = resumable && previous
      ? {
          steps: previous.steps,
          latestModel: previous.latestModel,
          newestStep: previous.newestStep,
          offset: previous.offset,
        }
      : {
          steps: new Map<number, NativeTranscriptUsageStep>(),
          latestModel: undefined as string | undefined,
          newestStep: -1,
          offset: 0,
        };

    let position = ledgerState.offset;
    let pending: Buffer = Buffer.alloc(0);
    while (position < identity.size) {
      const chunk = Buffer.alloc(Math.min(READ_CHUNK_BYTES, identity.size - position));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
      if (bytesRead === 0) break;
      position += bytesRead;
      const slice = chunk.subarray(0, bytesRead);
      const data = pending.length > 0 ? Buffer.concat([pending, slice]) : slice;
      const lastNewline = data.lastIndexOf(0x0a);
      if (lastNewline === -1) {
        pending = Buffer.from(data);
        continue;
      }
      const text = data.toString('utf8', 0, lastNewline);
      let start = 0;
      while (start <= text.length) {
        const nl = text.indexOf('\n', start);
        const line = nl === -1 ? text.slice(start) : text.slice(start, nl);
        applyNativeUsageLine(ledgerState, line);
        if (nl === -1) break;
        start = nl + 1;
      }
      pending = Buffer.from(data.subarray(lastNewline + 1));
    }

    const committedOffset = position - pending.length;
    const headFingerprint = committedOffset > 0
      ? await readFingerprintSlice(handle, 0, Math.min(FINGERPRINT_BYTES, committedOffset))
      : Buffer.alloc(0);
    const tailLen = Math.min(FINGERPRINT_BYTES, committedOffset);
    const tailFingerprint = tailLen > 0
      ? await readFingerprintSlice(handle, committedOffset - tailLen, tailLen)
      : Buffer.alloc(0);

    let effective: NativeTranscriptUsageSummary;
    if (pending.length > 0) {
      const trailingLine = pending.toString('utf8');
      if (trailingLine.includes('"PLANNER_RESPONSE"')) {
        const overlay = {
          steps: new Map(ledgerState.steps),
          latestModel: ledgerState.latestModel,
          newestStep: ledgerState.newestStep,
        };
        applyNativeUsageLine(overlay, trailingLine);
        effective = { steps: overlay.steps, latestModel: overlay.latestModel };
      } else {
        effective = { steps: ledgerState.steps, latestModel: ledgerState.latestModel };
      }
    } else {
      effective = { steps: ledgerState.steps, latestModel: ledgerState.latestModel };
    }

    touchLru(nativeUsageLedgers, file, {
      identity,
      offset: committedOffset,
      headFingerprint,
      tailFingerprint,
      steps: ledgerState.steps,
      latestModel: ledgerState.latestModel,
      newestStep: ledgerState.newestStep,
      effective,
    });
    return effective;
  } finally {
    await handle.close();
  }
}

async function scanNativeTranscriptUsage(file: string): Promise<NativeTranscriptUsageSummary> {
  const inFlight = nativeUsageReads.get(file);
  if (inFlight) return inFlight;
  const read = readNativeTranscriptUsageUncached(file).finally(() => {
    if (nativeUsageReads.get(file) === read) nativeUsageReads.delete(file);
  });
  nativeUsageReads.set(file, read);
  return read;
}

async function readJournalUsageSummaryUncached(file: string): Promise<JournalUsageSummary> {
  let fileStat;
  try {
    fileStat = await stat(file, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      journalUsageLedgers.delete(file);
      return {};
    }
    throw error;
  }

  const statIdentity: FileIdentity = {
    dev: fileStat.dev,
    ino: fileStat.ino,
    size: Number(fileStat.size),
    mtimeNs: fileStat.mtimeNs,
    ctimeNs: fileStat.ctimeNs,
  };
  const previous = journalUsageLedgers.get(file);
  if (previous && sameFileIdentity(previous.identity, statIdentity)) {
    touchLru(journalUsageLedgers, file, previous);
    return previous.effective;
  }

  let handle;
  try {
    handle = await open(file, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      journalUsageLedgers.delete(file);
      return {};
    }
    throw error;
  }

  try {
    const fdStat = await handle.stat({ bigint: true });
    const identity: FileIdentity = {
      dev: fdStat.dev,
      ino: fdStat.ino,
      size: Number(fdStat.size),
      mtimeNs: fdStat.mtimeNs,
      ctimeNs: fdStat.ctimeNs,
    };

    const resumable = await canResumeLedger(handle, previous, identity);
    const summary: JournalUsageSummary = resumable && previous
      ? { ...previous.summary }
      : {};
    let position = resumable && previous ? previous.offset : 0;
    let pending: Buffer = Buffer.alloc(0);

    while (position < identity.size) {
      const chunk = Buffer.alloc(Math.min(READ_CHUNK_BYTES, identity.size - position));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
      if (bytesRead === 0) break;
      position += bytesRead;
      const slice = chunk.subarray(0, bytesRead);
      const data = pending.length > 0 ? Buffer.concat([pending, slice]) : slice;
      const lastNewline = data.lastIndexOf(0x0a);
      if (lastNewline === -1) {
        pending = Buffer.from(data);
        continue;
      }
      const text = data.toString('utf8', 0, lastNewline);
      let start = 0;
      while (start <= text.length) {
        const nl = text.indexOf('\n', start);
        const line = nl === -1 ? text.slice(start) : text.slice(start, nl);
        applyJournalUsageLine(summary, line);
        if (nl === -1) break;
        start = nl + 1;
      }
      pending = Buffer.from(data.subarray(lastNewline + 1));
    }

    const committedOffset = position - pending.length;
    const headFingerprint = committedOffset > 0
      ? await readFingerprintSlice(handle, 0, Math.min(FINGERPRINT_BYTES, committedOffset))
      : Buffer.alloc(0);
    const tailLen = Math.min(FINGERPRINT_BYTES, committedOffset);
    const tailFingerprint = tailLen > 0
      ? await readFingerprintSlice(handle, committedOffset - tailLen, tailLen)
      : Buffer.alloc(0);

    let effective: JournalUsageSummary = summary;
    if (pending.length > 0) {
      const trailingLine = pending.toString('utf8');
      if (trailingLine.includes('"token_budget"') || trailingLine.includes('"antigravity_usage"')) {
        const overlay: JournalUsageSummary = { ...summary };
        applyJournalUsageLine(overlay, trailingLine);
        effective = overlay;
      }
    }

    touchLru(journalUsageLedgers, file, {
      identity,
      offset: committedOffset,
      headFingerprint,
      tailFingerprint,
      summary,
      effective,
    });
    return effective;
  } finally {
    await handle.close();
  }
}

async function readJournalUsageSummary(file: string): Promise<JournalUsageSummary> {
  const inFlight = journalUsageReads.get(file);
  if (inFlight) return inFlight;
  const read = readJournalUsageSummaryUncached(file).finally(() => {
    if (journalUsageReads.get(file) === read) journalUsageReads.delete(file);
  });
  journalUsageReads.set(file, read);
  return read;
}

/**
 * Runtime, history and the token-usage endpoint share this read-only snapshot.
 * SDK cumulative snapshots are replacements, never deltas. Native full logs
 * recover old/interrupted turns and the latest main-agent request's context:
 * the SDK's public Step.usage_metadata is always null in the pinned harness.
 * Only full logs count (not their chunks/compact transcript copies); subagent
 * requests contribute to spend, never to the main conversation's context.
 */
export async function readAntigravityTokenUsage(
  nativeId: string,
  transcript: string,
  options: {
    messages?: NormalizedMessage[];
    sdkUsage?: unknown;
    contextWindow?: number;
    model?: string;
    sdkConversationId?: string;
    precomputedNativeUsage?: NativeTranscriptUsageSummary;
  } = {},
): Promise<ProviderTokenUsage> {
  if (isDesktopTranscriptPath(transcript)) {
    const { steps, latestModel } = options.precomputedNativeUsage
      ?? await scanNativeTranscriptUsage(transcript);
    let latest: NativeTranscriptUsageStep | undefined;
    let newest = -1;
    let totalSpend: number | undefined;
    for (const [index, usage] of steps) {
      totalSpend = (totalSpend ?? 0) + usage.input + usage.output;
      if (index > newest) {
        newest = index;
        latest = usage;
      }
    }
    const input = latest?.input ?? 0;
    const output = latest?.output ?? 0;
    const used = latest ? input + output : 0;
    const effectiveModel = options.model ?? latestModel;
    const window = options.contextWindow
      ?? (effectiveModel ? await antigravityGateway.getContextWindow(effectiveModel) : undefined);
    return {
      used,
      ...(window ? { total: window } : {}),
      ...(totalSpend !== undefined ? { sessionTokens: totalSpend } : {}),
      contextUsageAvailable: Boolean(latest),
      inputTokens: input,
      outputTokens: output,
      cacheReadTokens: latest?.cached ?? 0,
      breakdown: { input, output },
    };
  }

  const journalSummary = options.messages
    ? summarizeJournalMessages(options.messages)
    : await readJournalUsageSummary(transcript);
  let targetAgentId = options.sdkConversationId;
  if (!targetAgentId) {
    try {
      const metadata = readObjectRecord(JSON.parse(await readFile(path.join(path.dirname(transcript), 'metadata.json'), 'utf8')));
      if (typeof metadata?.sdkConversationId === 'string' && /^[a-f\d-]{1,64}$/i.test(metadata.sdkConversationId)) {
        targetAgentId = metadata.sdkConversationId;
      }
    } catch {
      // Optional metadata file; fall back to nativeId.
    }
  }
  targetAgentId ??= nativeId;
  const saved = journalSummary.saved;
  let lastSdkUsage = journalSummary.lastSdkUsage;
  let sessionTokens = journalSummary.sessionTokens;

  const sdkTotal = count(readObjectRecord(options.sdkUsage)?.total_token_count);
  lastSdkUsage = readObjectRecord(options.sdkUsage) ?? lastSdkUsage;
  if (sdkTotal !== undefined) sessionTokens = Math.max(sessionTokens ?? 0, sdkTotal);

  let latest: NativeTranscriptUsageStep | undefined;
  let nativeTotal: number | undefined;
  // SDK save/app dirs are private to this conversation. Never follow symlink
  // agent directories or a user-supplied path from a transcript row.
  const brain = path.join(path.dirname(transcript), 'sdk', 'app', 'brain');
  let agents: Dirent[];
  try { agents = await readdir(brain, { withFileTypes: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    agents = [];
  }
  const agentDirs = agents.filter(agent => agent.isDirectory() && /^[a-f\d-]{1,64}$/i.test(agent.name));
  const agentResults = await Promise.all(agentDirs.map(async (agent) => {
    const file = path.join(brain, agent.name, '.system_generated', 'logs', 'transcript_full.jsonl');
    const summary = await scanNativeTranscriptUsage(file);
    return { name: agent.name, steps: summary.steps };
  }));
  for (const { name, steps } of agentResults) {
    for (const usage of steps.values()) nativeTotal = (nativeTotal ?? 0) + usage.input + usage.output;
    if (name === targetAgentId && steps.size) {
      let newest = -1;
      for (const [index, usage] of steps) if (index > newest) { newest = index; latest = usage; }
    }
  }
  if (nativeTotal !== undefined) sessionTokens = Math.max(sessionTokens ?? 0, nativeTotal);
  const input = latest?.input ?? count(saved?.inputTokens) ?? 0;
  const output = latest?.output ?? count(saved?.outputTokens) ?? 0;
  const used = latest ? input + output : count(saved?.used) ?? 0;
  const contextAvailable = Boolean(latest) || (saved?.contextUsageAvailable !== false && count(saved?.used) !== undefined);
  const window = options.contextWindow ?? count(saved?.total)
    ?? (options.model ? await antigravityGateway.getContextWindow(options.model) : undefined);
  return {
    used,
    ...(window ? { total: window } : {}),
    ...(sessionTokens !== undefined ? { sessionTokens } : {}),
    contextUsageAvailable: contextAvailable,
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: latest?.cached ?? count(saved?.cacheReadTokens)
      ?? count(lastSdkUsage?.cached_content_token_count) ?? 0,
    breakdown: { input, output },
  };
}


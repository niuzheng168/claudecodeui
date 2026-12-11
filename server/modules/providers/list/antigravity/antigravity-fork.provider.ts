import { randomUUID } from 'node:crypto';
import { closeSync, openSync, readdirSync, readSync } from 'node:fs';
import { chmod, copyFile, cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import Database from 'better-sqlite3';

import type { AntigravityDesktopClient } from '@/modules/providers/list/antigravity/antigravity-desktop.client.js';
import { antigravitySessionStore, type SessionMetadata } from '@/modules/providers/list/antigravity/antigravity-sessions.provider.js';
import {
  desktopBrainDir,
  desktopConversationDbPath,
  desktopTranscriptPath,
  hasDesktopConversation,
  isDesktopTranscriptPath,
  readDesktopConversationSummary,
  readDesktopTranscriptMessages,
} from '@/modules/providers/list/antigravity/antigravity-desktop-store.service.js';
import { AppError, readObjectRecord, type NormalizedMessage } from '@/shared/index.js';
import type { IProviderFork } from '@/shared/interfaces.js';

const SQLITE_SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'];
const CORTEX_STEP_TYPE_USER_INPUT = 14;
const CORTEX_STEP_TYPE_PLANNER_RESPONSE = 15;
const CORTEX_STEP_TYPE_CHECKPOINT = 23;
const CORTEX_STEP_STATUS_PENDING = 1;
const CORTEX_STEP_STATUS_RUNNING = 2;
const CORTEX_STEP_STATUS_DONE = 3;
const CORTEX_STEP_STATUS_CLEARED = 5;
const CORTEX_STEP_STATUS_CANCELED = 6;
const CORTEX_STEP_STATUS_GENERATING = 8;
const CORTEX_STEP_STATUS_WAITING = 9;
const CORTEX_STEP_STATUS_QUEUED = 11;
const NON_TERMINAL_CORTEX_STEP_STATUSES = [
  CORTEX_STEP_STATUS_PENDING,
  CORTEX_STEP_STATUS_RUNNING,
  CORTEX_STEP_STATUS_GENERATING,
  CORTEX_STEP_STATUS_WAITING,
  CORTEX_STEP_STATUS_QUEUED,
] as const;
const NON_TERMINAL_CORTEX_STEP_STATUS_SET: ReadonlySet<number> = new Set(NON_TERMINAL_CORTEX_STEP_STATUSES);
const CORTEX_STEP_STATUS_FIELD = 4;
const CORTEX_STEP_USER_INPUT_FIELD = 19;
const CORTEX_STEP_PLANNER_RESPONSE_FIELD = 20;
// CortexStepUserInput.user_config (12) and last_user_config (13) carry Desktop
// CascadeConfig overrides (including Desktop-only model enums like MODEL_PLACEHOLDER_M468).
const USER_INPUT_CONFIG_FIELDS: ReadonlySet<number> = new Set([12, 13]);
const EXPLICIT_DESKTOP_STEP_ID = /^ag-step-(\d+):(user|assistant|compact)$/;
const COMPACT_SDK_FALLBACK_PROMPT = 'Compact the conversation context now';

function readVarintNumber(buf: Buffer, offset: number): { value: number; next: number } | null {
  let value = 0;
  let multiplier = 1;
  let i = offset;
  const limit = Math.min(buf.length, offset + 10);
  while (i < limit) {
    const byte = buf[i++];
    value += (byte & 0x7f) * multiplier;
    if ((byte & 0x80) === 0) {
      return Number.isSafeInteger(value) ? { value, next: i } : null;
    }
    multiplier *= 128;
  }
  return null;
}

function skipVarint(buf: Buffer, offset: number): number | null {
  let i = offset;
  const limit = Math.min(buf.length, offset + 10);
  while (i < limit) {
    if ((buf[i++] & 0x80) === 0) return i;
  }
  return null;
}

function encodeVarint(value: number): Buffer {
  const bytes: number[] = [];
  let remaining = value;
  while (remaining >= 0x80) {
    bytes.push((remaining % 0x80) | 0x80);
    remaining = Math.floor(remaining / 0x80);
  }
  bytes.push(remaining);
  return Buffer.from(bytes);
}

function stripProtobufFields(
  buf: Buffer,
  dropFields: ReadonlySet<number>,
): { buffer: Buffer; changed: boolean } {
  const chunks: Buffer[] = [];
  let changed = false;
  let i = 0;
  while (i < buf.length) {
    const start = i;
    const tag = readVarintNumber(buf, i);
    if (!tag) return { buffer: buf, changed: false };
    i = tag.next;
    const fieldNumber = Math.floor(tag.value / 8);
    const wireType = tag.value % 8;
    if (wireType === 0) {
      const next = skipVarint(buf, i);
      if (next === null) return { buffer: buf, changed: false };
      i = next;
    } else if (wireType === 1) {
      if (i + 8 > buf.length) return { buffer: buf, changed: false };
      i += 8;
    } else if (wireType === 2) {
      const len = readVarintNumber(buf, i);
      if (!len || len.next + len.value > buf.length) return { buffer: buf, changed: false };
      i = len.next + len.value;
    } else if (wireType === 5) {
      if (i + 4 > buf.length) return { buffer: buf, changed: false };
      i += 4;
    } else {
      return { buffer: buf, changed: false };
    }
    if (dropFields.has(fieldNumber)) {
      changed = true;
    } else {
      chunks.push(buf.subarray(start, i));
    }
  }
  return changed ? { buffer: Buffer.concat(chunks), changed: true } : { buffer: buf, changed: false };
}

/**
 * Strips Antigravity Desktop's persisted `user_config` (field 12) and
 * `last_user_config` (field 13) CascadeConfig overrides from a serialized
 * `CortexStep` (`step_type = 14`, field 19 = `CortexStepUserInput`).
 *
 * Newer Antigravity Desktop builds persist Desktop-only model enums (e.g.
 * `MODEL_PLACEHOLDER_M468` for `gemini-4-neon-xhigh`) in those fields, which
 * causes the bundled SDK `localharness` to fail on resume with
 * `unknown model key MODEL_PLACEHOLDER_Mxxx: model not found`. Native SDK
 * turns never populate fields 12/13, so stripping them lets the SDK bind the
 * active Codey `ModelTarget` while keeping all conversation history intact.
 */
export function stripUserConfigFromStepPayload(
  payload: Buffer,
): { buffer: Buffer; changed: boolean } {
  const chunks: Buffer[] = [];
  let changed = false;
  let i = 0;
  while (i < payload.length) {
    const start = i;
    const tag = readVarintNumber(payload, i);
    if (!tag) return { buffer: payload, changed: false };
    i = tag.next;
    const fieldNumber = Math.floor(tag.value / 8);
    const wireType = tag.value % 8;
    if (wireType === 0) {
      const next = skipVarint(payload, i);
      if (next === null) return { buffer: payload, changed: false };
      i = next;
      chunks.push(payload.subarray(start, i));
    } else if (wireType === 1) {
      if (i + 8 > payload.length) return { buffer: payload, changed: false };
      i += 8;
      chunks.push(payload.subarray(start, i));
    } else if (wireType === 2) {
      const len = readVarintNumber(payload, i);
      if (!len || len.next + len.value > payload.length) return { buffer: payload, changed: false };
      const valueStart = len.next;
      const valueEnd = valueStart + len.value;
      i = valueEnd;
      if (fieldNumber === CORTEX_STEP_USER_INPUT_FIELD) {
        const stripped = stripProtobufFields(payload.subarray(valueStart, valueEnd), USER_INPUT_CONFIG_FIELDS);
        if (stripped.changed) {
          changed = true;
          chunks.push(encodeVarint(tag.value), encodeVarint(stripped.buffer.length), stripped.buffer);
        } else {
          chunks.push(payload.subarray(start, i));
        }
      } else {
        chunks.push(payload.subarray(start, i));
      }
    } else if (wireType === 5) {
      if (i + 4 > payload.length) return { buffer: payload, changed: false };
      i += 4;
      chunks.push(payload.subarray(start, i));
    } else {
      return { buffer: payload, changed: false };
    }
  }
  return changed ? { buffer: Buffer.concat(chunks), changed: true } : { buffer: payload, changed: false };
}

/**
 * Rewrites `CortexStep.status` (field 4) from any non-terminal status
 * (`PENDING=1`, `RUNNING=2`, `GENERATING=8`, `WAITING=9`, `QUEUED=11`) to
 * `CANCELED` (6) inside a serialized `CortexStep` protobuf payload.
 *
 * When a previous `localharness` process aborts or crashes (for example on HTTP
 * 413 or SIGKILL) while a background `RUN_COMMAND`, `CHECKPOINT`, or subagent
 * step is still non-terminal, `localharness` reloads the `step_payload` blob on
 * resume and treats the orphaned step as still live — emitting
 * `STATE_WAITING_FOR_TASKS` instead of `STATE_FULLY_IDLE` so every future turn
 * hangs after its final reply. Because Codey runs isolated non-daemon harness
 * processes, no step persisted from a prior process can still be executing.
 */
export function cancelNonTerminalStatusInStepPayload(
  payload: Buffer,
): { buffer: Buffer; changed: boolean } {
  const chunks: Buffer[] = [];
  let changed = false;
  let i = 0;
  while (i < payload.length) {
    const start = i;
    const tag = readVarintNumber(payload, i);
    if (!tag) return { buffer: payload, changed: false };
    i = tag.next;
    const fieldNumber = Math.floor(tag.value / 8);
    const wireType = tag.value % 8;
    if (wireType === 0) {
      if (fieldNumber === CORTEX_STEP_STATUS_FIELD) {
        const value = readVarintNumber(payload, i);
        if (!value) return { buffer: payload, changed: false };
        i = value.next;
        if (NON_TERMINAL_CORTEX_STEP_STATUS_SET.has(value.value)) {
          changed = true;
          chunks.push(encodeVarint(tag.value), encodeVarint(CORTEX_STEP_STATUS_CANCELED));
        } else {
          chunks.push(payload.subarray(start, i));
        }
      } else {
        const next = skipVarint(payload, i);
        if (next === null) return { buffer: payload, changed: false };
        i = next;
        chunks.push(payload.subarray(start, i));
      }
    } else if (wireType === 1) {
      if (i + 8 > payload.length) return { buffer: payload, changed: false };
      i += 8;
      chunks.push(payload.subarray(start, i));
    } else if (wireType === 2) {
      const len = readVarintNumber(payload, i);
      if (!len || len.next + len.value > payload.length) return { buffer: payload, changed: false };
      i = len.next + len.value;
      chunks.push(payload.subarray(start, i));
    } else if (wireType === 5) {
      if (i + 4 > payload.length) return { buffer: payload, changed: false };
      i += 4;
      chunks.push(payload.subarray(start, i));
    } else {
      return { buffer: payload, changed: false };
    }
  }
  return changed ? { buffer: Buffer.concat(chunks), changed: true } : { buffer: payload, changed: false };
}

type PendingStepSanitization = {
  idx: number;
  status?: number;
  payload?: Buffer;
};

function applyPendingStepSanitizations(
  db: Database.Database,
  items: PendingStepSanitization[],
): void {
  let updateBoth: Database.Statement | undefined;
  let updatePayloadOnly: Database.Statement | undefined;
  let updateStatusOnly: Database.Statement | undefined;
  const apply = db.transaction((updates: PendingStepSanitization[]) => {
    for (const item of updates) {
      if (item.status !== undefined && item.payload !== undefined) {
        updateBoth ??= db.prepare('UPDATE steps SET status = ?, step_payload = ? WHERE idx = ?');
        updateBoth.run(item.status, item.payload, item.idx);
      } else if (item.payload !== undefined) {
        updatePayloadOnly ??= db.prepare('UPDATE steps SET step_payload = ? WHERE idx = ?');
        updatePayloadOnly.run(item.payload, item.idx);
      } else if (item.status !== undefined) {
        updateStatusOnly ??= db.prepare('UPDATE steps SET status = ? WHERE idx = ?');
        updateStatusOnly.run(item.status, item.idx);
      }
    }
  });
  apply(items);
}

function isSqliteWalHeader(dbPath: string): boolean {
  try {
    const fd = openSync(dbPath, 'r');
    try {
      const header = Buffer.alloc(20);
      const bytesRead = readSync(fd, header, 0, 20, 0);
      return bytesRead === 20 && (header[18] === 2 || header[19] === 2);
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

/**
 * Sanitizes a Codey-owned Antigravity SDK trajectory SQLite database in place:
 * 1. Strips Desktop `user_config`/`last_user_config` overrides from `USER_INPUT`
 *    steps so Desktop-only model enums do not break SDK resume.
 * 2. Marks any stale non-terminal steps (`PENDING`, `RUNNING`, `GENERATING`,
 *    `WAITING`, `QUEUED`) as `CANCELED` in both `steps.status` and the serialized
 *    `step_payload` protobuf (`CortexStep.status`, field 4) so orphaned tasks
 *    from a crashed/aborted prior process cannot trap `localharness` in
 *    `STATE_WAITING_FOR_TASKS`.
 *
 * Returns the number of modified rows and leaves the file untouched if no rows
 * require changes or if the DB uses a minimal test schema.
 */
export function sanitizeAntigravityTrajectoryDb(
  dbPath: string,
  options: { normalizeJournalMode?: boolean } = {},
): number {
  const mustOpenWritable = Boolean(options.normalizeJournalMode) || isSqliteWalHeader(dbPath);
  let db: Database.Database | undefined;
  let openedWritable = mustOpenWritable;
  const pendingByIdx = new Map<number, PendingStepSanitization>();
  try {
    if (mustOpenWritable) {
      db = new Database(dbPath, { fileMustExist: true });
    } else {
      try {
        db = new Database(dbPath, { readonly: true, fileMustExist: true });
      } catch (error) {
        const code = (error as { code?: string })?.code;
        if (code !== 'SQLITE_READONLY' && code !== 'SQLITE_CANTOPEN') {
          throw error;
        }
        db = new Database(dbPath, { fileMustExist: true });
        openedWritable = true;
      }
    }
    const columns = db.prepare('PRAGMA table_info(steps)').all() as Array<{ name?: string }>;
    const names = new Set(columns.map((column) => column.name));
    if (names.has('idx') && names.has('step_type') && names.has('step_payload')) {
      const rows = db
        .prepare('SELECT idx, step_payload FROM steps WHERE step_type = ? AND step_payload IS NOT NULL')
        .all(CORTEX_STEP_TYPE_USER_INPUT) as Array<{ idx: number; step_payload: Buffer | Uint8Array }>;
      for (const row of rows) {
        if (!Buffer.isBuffer(row.step_payload) && !(row.step_payload instanceof Uint8Array)) continue;
        const buf = Buffer.isBuffer(row.step_payload) ? row.step_payload : Buffer.from(row.step_payload);
        const stripped = stripUserConfigFromStepPayload(buf);
        if (stripped.changed) {
          pendingByIdx.set(row.idx, { idx: row.idx, payload: stripped.buffer });
        }
      }
    }
    if (names.has('idx') && names.has('status')) {
      const hasPayload = names.has('step_payload');
      const placeholders = NON_TERMINAL_CORTEX_STEP_STATUSES.map(() => '?').join(', ');
      const staleRows = db
        .prepare(
          hasPayload
            ? `SELECT idx, step_payload FROM steps WHERE status IN (${placeholders})`
            : `SELECT idx, NULL as step_payload FROM steps WHERE status IN (${placeholders})`,
        )
        .all(...NON_TERMINAL_CORTEX_STEP_STATUSES) as Array<{ idx: number; step_payload: Buffer | Uint8Array | null }>;
      for (const row of staleRows) {
        const existing = pendingByIdx.get(row.idx);
        const sourcePayload = existing?.payload ?? toBuffer(row.step_payload);
        const updatedPayload = sourcePayload ? cancelNonTerminalStatusInStepPayload(sourcePayload) : null;
        pendingByIdx.set(row.idx, {
          idx: row.idx,
          status: CORTEX_STEP_STATUS_CANCELED,
          ...(updatedPayload?.changed
            ? { payload: updatedPayload.buffer }
            : existing?.payload
              ? { payload: existing.payload }
              : {}),
        });
      }
    }

    const pendingUpdates = [...pendingByIdx.values()];
    if (openedWritable) {
      if (pendingUpdates.length > 0) {
        applyPendingStepSanitizations(db, pendingUpdates);
      }
      if (options.normalizeJournalMode || pendingUpdates.length > 0) {
        // Keep cloned/sanitized trajectory DB self-contained without leaving WAL/SHM sidecars.
        db.pragma('journal_mode = DELETE');
      }
      return pendingUpdates.length;
    }
  } finally {
    db?.close();
  }

  const pendingUpdates = [...pendingByIdx.values()];
  if (pendingUpdates.length === 0) {
    return 0;
  }

  const writeDb = new Database(dbPath, { fileMustExist: true });
  try {
    applyPendingStepSanitizations(writeDb, pendingUpdates);
    writeDb.pragma('journal_mode = DELETE');
    return pendingUpdates.length;
  } finally {
    writeDb.close();
  }
}

/**
 * Best-effort sanitization for every trajectory SQLite database in an isolated
 * Antigravity SDK `trajectories/` directory (root conversation plus any sibling
 * subagent/worker trajectories). Never throws on missing directories or
 * unexpected DB layouts so SDK startup is never blocked.
 */
export function sanitizeAntigravityTrajectoriesDir(
  trajectoriesDir: string,
  options: { normalizeJournalMode?: boolean } = {},
): number {
  let entries;
  try {
    entries = readdirSync(trajectoriesDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let modified = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.db')) continue;
    try {
      modified += sanitizeAntigravityTrajectoryDb(path.join(trajectoriesDir, entry.name), options);
    } catch {
      // Best-effort sanitization; never block SDK startup on unexpected DB layouts.
    }
  }
  return modified;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Snapshots one SQLite database (including any uncheckpointed WAL pages) into a
 * self-contained destination file without risking a torn copy.
 */
async function backupSqliteFile(sourcePath: string, targetPath: string): Promise<void> {
  await mkdir(path.dirname(targetPath), { recursive: true, mode: 0o700 });
  let db: Database.Database | undefined;
  try {
    try {
      db = new Database(sourcePath, { readonly: true, fileMustExist: true });
      await db.backup(targetPath);
    } catch (error) {
      db?.close();
      db = undefined;
      // An uncheckpointed WAL without an active -shm requires SQLite recovery
      // access before backup can read WAL frames.
      const code = (error as { code?: string })?.code;
      if (code !== 'SQLITE_READONLY' && code !== 'SQLITE_CANTOPEN') {
        throw error;
      }
      db = new Database(sourcePath, { fileMustExist: true });
      await db.backup(targetPath);
    }
    await chmod(targetPath, 0o600);
  } finally {
    db?.close();
  }
}

/**
 * Clones the Antigravity SDK state directory into an isolated fork directory.
 * Trajectory SQLite databases are copied via SQLite's online backup API so WAL
 * state is captured cleanly and never leaves stale sidecar files behind.
 */
async function copyAntigravitySdkState(sourceSdkDir: string, targetSdkDir: string): Promise<void> {
  if (!(await pathExists(sourceSdkDir))) {
    return;
  }

  await mkdir(targetSdkDir, { recursive: true, mode: 0o700 });
  const entries = await readdir(sourceSdkDir, { withFileTypes: true });
  for (const entry of entries) {
    const src = path.join(sourceSdkDir, entry.name);
    const dst = path.join(targetSdkDir, entry.name);
    if (entry.name === 'trajectories' && entry.isDirectory()) {
      await mkdir(dst, { recursive: true, mode: 0o700 });
      const trajectoryEntries = await readdir(src, { withFileTypes: true });
      for (const item of trajectoryEntries) {
        if (!item.isFile()) continue;
        if (SQLITE_SIDECAR_SUFFIXES.some((suffix) => item.name.endsWith(suffix))) continue;
        const itemSrc = path.join(src, item.name);
        const itemDst = path.join(dst, item.name);
        if (item.name.endsWith('.db')) {
          await backupSqliteFile(itemSrc, itemDst);
          sanitizeAntigravityTrajectoryDb(itemDst, { normalizeJournalMode: true });
        } else {
          await copyFile(itemSrc, itemDst);
          await chmod(itemDst, 0o600);
        }
      }
      continue;
    }

    await cp(src, dst, {
      recursive: true,
      filter: (candidate) => !SQLITE_SIDECAR_SUFFIXES.some((suffix) => candidate.endsWith(suffix)),
    });
  }
}

type ProtoField = {
  fieldNumber: number;
  wireType: number;
  start: number;
  end: number;
  varint?: number;
  bytes?: Buffer;
};

function readProtobufFields(buf: Buffer): ProtoField[] | null {
  const fields: ProtoField[] = [];
  let i = 0;
  while (i < buf.length) {
    const start = i;
    const tag = readVarintNumber(buf, i);
    if (!tag) return null;
    i = tag.next;
    const fieldNumber = Math.floor(tag.value / 8);
    const wireType = tag.value % 8;
    if (wireType === 0) {
      const value = readVarintNumber(buf, i);
      if (!value) return null;
      i = value.next;
      fields.push({ fieldNumber, wireType, start, end: i, varint: value.value });
    } else if (wireType === 1) {
      if (i + 8 > buf.length) return null;
      const bytes = buf.subarray(i, i + 8);
      i += 8;
      fields.push({ fieldNumber, wireType, start, end: i, bytes });
    } else if (wireType === 2) {
      const len = readVarintNumber(buf, i);
      if (!len || len.next + len.value > buf.length) return null;
      const bytes = buf.subarray(len.next, len.next + len.value);
      i = len.next + len.value;
      fields.push({ fieldNumber, wireType, start, end: i, bytes });
    } else if (wireType === 5) {
      if (i + 4 > buf.length) return null;
      const bytes = buf.subarray(i, i + 4);
      i += 4;
      fields.push({ fieldNumber, wireType, start, end: i, bytes });
    } else {
      return null;
    }
  }
  return fields;
}

function readPackedVarints(buf: Buffer): number[] {
  const values: number[] = [];
  let i = 0;
  while (i < buf.length) {
    const next = readVarintNumber(buf, i);
    if (!next) return [];
    values.push(next.value);
    i = next.next;
  }
  return values;
}

function encodePackedVarints(values: number[]): Buffer {
  return Buffer.concat(values.map((value) => encodeVarint(value)));
}

function encodeVarintField(fieldNumber: number, value: number): Buffer {
  return Buffer.concat([encodeVarint(fieldNumber * 8), encodeVarint(value)]);
}

function encodeBytesField(fieldNumber: number, payload: Buffer): Buffer {
  return Buffer.concat([encodeVarint(fieldNumber * 8 + 2), encodeVarint(payload.length), payload]);
}

function toBuffer(value: Buffer | Uint8Array | null | undefined): Buffer | null {
  if (!value) return null;
  return Buffer.isBuffer(value) ? value : Buffer.from(value);
}

/**
 * Extracts user prompt text segments from a serialized `CortexStep` (`step_type = 14`,
 * field 19 = `CortexStepUserInput`).
 */
function extractUserInputStepText(payload: Buffer): { userResponse: string; items: string[] } {
  const outer = readProtobufFields(payload);
  if (!outer) return { userResponse: '', items: [] };
  let userResponse = '';
  const items: string[] = [];
  for (const field of outer) {
    if (field.fieldNumber !== CORTEX_STEP_USER_INPUT_FIELD || field.wireType !== 2 || !field.bytes) continue;
    const inner = readProtobufFields(field.bytes);
    if (!inner) continue;
    for (const sub of inner) {
      if (sub.fieldNumber === 2 && sub.wireType === 2 && sub.bytes) {
        userResponse = sub.bytes.toString('utf8');
      } else if (sub.fieldNumber === 3 && sub.wireType === 2 && sub.bytes) {
        const itemFields = readProtobufFields(sub.bytes);
        if (!itemFields) continue;
        for (const itemField of itemFields) {
          if (itemField.fieldNumber === 1 && itemField.wireType === 2 && itemField.bytes) {
            items.push(itemField.bytes.toString('utf8'));
          }
        }
      }
    }
  }
  return { userResponse, items };
}

/**
 * Extracts the assistant reply text from a serialized `CortexStep` (`step_type = 15`,
 * field 20 = `CortexStepPlannerResponse`). Prefers `modified_response` (8) over `response` (1).
 */
function extractPlannerResponseText(payload: Buffer): string {
  const outer = readProtobufFields(payload);
  if (!outer) return '';
  let response = '';
  let modifiedResponse = '';
  for (const field of outer) {
    if (field.fieldNumber !== CORTEX_STEP_PLANNER_RESPONSE_FIELD || field.wireType !== 2 || !field.bytes) continue;
    const inner = readProtobufFields(field.bytes);
    if (!inner) continue;
    for (const sub of inner) {
      if (sub.fieldNumber === 1 && sub.wireType === 2 && sub.bytes) {
        response = sub.bytes.toString('utf8');
      } else if (sub.fieldNumber === 8 && sub.wireType === 2 && sub.bytes) {
        modifiedResponse = sub.bytes.toString('utf8');
      }
    }
  }
  return (modifiedResponse || response).trim();
}

/**
 * Rewrites `CortexStep.status` (field 4) from `CLEARED` (5) to `DONE` (3) when
 * a fork lands strictly before a compaction boundary so `localharness` replays
 * the retained pre-compaction steps instead of skipping them.
 */
function setStepPayloadStatusDone(payload: Buffer): { buffer: Buffer; changed: boolean } {
  const fields = readProtobufFields(payload);
  if (!fields) return { buffer: payload, changed: false };
  const chunks: Buffer[] = [];
  let changed = false;
  for (const field of fields) {
    if (
      field.fieldNumber === CORTEX_STEP_STATUS_FIELD
      && field.wireType === 0
      && field.varint === CORTEX_STEP_STATUS_CLEARED
    ) {
      chunks.push(encodeVarintField(CORTEX_STEP_STATUS_FIELD, CORTEX_STEP_STATUS_DONE));
      changed = true;
    } else {
      chunks.push(payload.subarray(field.start, field.end));
    }
  }
  return changed ? { buffer: Buffer.concat(chunks), changed: true } : { buffer: payload, changed: false };
}

function extractGenMetadataInfo(data: Buffer): { stepIndices: number[]; executionId: string | null } {
  const fields = readProtobufFields(data);
  if (!fields) return { stepIndices: [], executionId: null };
  const stepIndices: number[] = [];
  let executionId: string | null = null;
  for (const field of fields) {
    if (field.fieldNumber === 2) {
      if (field.wireType === 2 && field.bytes) {
        stepIndices.push(...readPackedVarints(field.bytes));
      } else if (field.wireType === 0 && field.varint !== undefined) {
        stepIndices.push(field.varint);
      }
    } else if (field.fieldNumber === 4 && field.wireType === 2 && field.bytes) {
      executionId = field.bytes.toString('utf8');
    }
  }
  return { stepIndices, executionId };
}

function rewriteGenMetadataStepIndices(
  data: Buffer,
  maxStepIdx: number,
): { buffer: Buffer; changed: boolean } {
  const fields = readProtobufFields(data);
  if (!fields) return { buffer: data, changed: false };
  const chunks: Buffer[] = [];
  let changed = false;
  for (const field of fields) {
    if (field.fieldNumber === 2 && field.wireType === 2 && field.bytes) {
      const indices = readPackedVarints(field.bytes);
      const filtered = indices.filter((idx) => idx <= maxStepIdx);
      if (filtered.length !== indices.length) {
        changed = true;
        if (filtered.length > 0) {
          chunks.push(encodeBytesField(2, encodePackedVarints(filtered)));
        }
      } else {
        chunks.push(data.subarray(field.start, field.end));
      }
    } else if (field.fieldNumber === 2 && field.wireType === 0 && field.varint !== undefined) {
      if (field.varint > maxStepIdx) {
        changed = true;
      } else {
        chunks.push(data.subarray(field.start, field.end));
      }
    } else {
      chunks.push(data.subarray(field.start, field.end));
    }
  }
  return changed ? { buffer: Buffer.concat(chunks), changed: true } : { buffer: data, changed: false };
}

function extractExecutorMetadataInfo(data: Buffer): {
  numGenerations: number | null;
  lastStepIndex: number | null;
  executionId: string | null;
} {
  const fields = readProtobufFields(data);
  if (!fields) return { numGenerations: null, lastStepIndex: null, executionId: null };
  let numGenerations: number | null = null;
  let lastStepIndex: number | null = null;
  let executionId: string | null = null;
  for (const field of fields) {
    if (field.fieldNumber === 2 && field.wireType === 0 && field.varint !== undefined) {
      numGenerations = field.varint;
    } else if (field.fieldNumber === 3 && field.wireType === 0 && field.varint !== undefined) {
      lastStepIndex = field.varint;
    } else if (field.fieldNumber === 9 && field.wireType === 2 && field.bytes) {
      executionId = field.bytes.toString('utf8');
    }
  }
  return { numGenerations, lastStepIndex, executionId };
}

function rewriteExecutorMetadata(
  data: Buffer,
  updates: { numGenerations?: number; lastStepIndex?: number },
): { buffer: Buffer; changed: boolean } {
  const fields = readProtobufFields(data);
  if (!fields) return { buffer: data, changed: false };
  const chunks: Buffer[] = [];
  let changed = false;
  for (const field of fields) {
    if (
      updates.numGenerations !== undefined
      && field.fieldNumber === 2
      && field.wireType === 0
      && field.varint !== updates.numGenerations
    ) {
      chunks.push(encodeVarintField(2, updates.numGenerations));
      changed = true;
    } else if (
      updates.lastStepIndex !== undefined
      && field.fieldNumber === 3
      && field.wireType === 0
      && field.varint !== updates.lastStepIndex
    ) {
      chunks.push(encodeVarintField(3, updates.lastStepIndex));
      changed = true;
    } else {
      chunks.push(data.subarray(field.start, field.end));
    }
  }
  return changed ? { buffer: Buffer.concat(chunks), changed: true } : { buffer: data, changed: false };
}

function parseExplicitDesktopStepId(id: string | undefined): number | null {
  if (!id) return null;
  const match = EXPLICIT_DESKTOP_STEP_ID.exec(id);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function isForkAnchorableMessage(message: NormalizedMessage): boolean {
  if (message.kind !== 'text') return false;
  if (message.role === 'user') return true;
  if (message.role === 'assistant') {
    return Boolean(message.isCompactSummary) || String(message.content ?? '').trim().length > 0;
  }
  return false;
}

function userPromptMatchesStep(
  rawPrompt: string,
  step: { userResponse: string; items: string[] },
): boolean {
  const trimmed = rawPrompt.trim();
  if (!trimmed) return false;
  const candidates = [trimmed];
  const slashMatch = /^\/(plan|swarm|compact)(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (slashMatch) {
    const body = slashMatch[2]?.trim();
    if (body) candidates.push(body);
    if (slashMatch[1].toLowerCase() === 'compact') {
      candidates.push(COMPACT_SDK_FALLBACK_PROMPT);
    }
  }
  for (const candidate of candidates) {
    if (step.items.some((item) => item.trim() === candidate || item.includes(candidate))) {
      return true;
    }
    if (step.userResponse && step.userResponse.includes(candidate)) {
      return true;
    }
  }
  return false;
}

function getTableColumnNames(db: Database.Database, tableName: string): Set<string> {
  const columns = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name?: string }>;
  return new Set(columns.map((column) => column.name).filter((name): name is string => Boolean(name)));
}

/**
 * Resolves a message-level fork anchor (`upToAnchorId`) against the Antigravity
 * transcript journal and cloned trajectory SQLite DB, returning both the inclusive
 * journal index to keep in `messages.jsonl` and the inclusive `steps.idx` to retain
 * in SQLite.
 */
export function resolveAntigravityForkCutoff(
  messages: NormalizedMessage[],
  upToAnchorId: string,
  dbPath: string,
): { journalCutoffIndex: number; stepCutoffIndex: number } {
  const anchorIdx = messages.findIndex(
    (message) => message.id === upToAnchorId || message.forkAnchorId === upToAnchorId,
  );
  if (anchorIdx === -1) {
    throw new AppError(`Fork anchor "${upToAnchorId}" was not found in this Antigravity session.`, {
      code: 'FORK_ANCHOR_NOT_FOUND',
      statusCode: 404,
    });
  }
  const anchorMsg = messages[anchorIdx];
  if (!isForkAnchorableMessage(anchorMsg)) {
    throw new AppError(
      'Google Antigravity can only fork from user messages, assistant replies, or compaction boundaries.',
      { code: 'FORK_ANCHOR_UNSUPPORTED', statusCode: 409 },
    );
  }

  let db: Database.Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const stepColumns = getTableColumnNames(db, 'steps');
    if (!stepColumns.has('idx') || !stepColumns.has('step_type')) {
      throw new AppError(
        'This Antigravity trajectory database does not support message-level forking.',
        { code: 'FORK_ANCHOR_UNSUPPORTED', statusCode: 409 },
      );
    }

    const hasPayload = stepColumns.has('step_payload');
    const stepRows = db
      .prepare(
        hasPayload
          ? 'SELECT idx, step_type, step_payload FROM steps ORDER BY idx ASC'
          : 'SELECT idx, step_type, NULL as step_payload FROM steps ORDER BY idx ASC',
      )
      .all() as Array<{ idx: number; step_type: number; step_payload: Buffer | Uint8Array | null }>;

    const allStepIdxs = new Set<number>();
    const userSteps: Array<{ idx: number; userResponse: string; items: string[]; hasText: boolean }> = [];
    const plannerSteps: Array<{ idx: number; response: string }> = [];
    const compactSteps: number[] = [];
    let hasAnyPlannerText = false;

    for (const row of stepRows) {
      allStepIdxs.add(row.idx);
      const payload = toBuffer(row.step_payload);
      if (row.step_type === CORTEX_STEP_TYPE_USER_INPUT) {
        const extracted = payload ? extractUserInputStepText(payload) : { userResponse: '', items: [] };
        const hasText = Boolean(extracted.userResponse.trim() || extracted.items.some((item) => item.trim()));
        userSteps.push({ idx: row.idx, ...extracted, hasText });
      } else if (row.step_type === CORTEX_STEP_TYPE_PLANNER_RESPONSE) {
        const response = payload ? extractPlannerResponseText(payload) : '';
        if (response) hasAnyPlannerText = true;
        plannerSteps.push({ idx: row.idx, response });
      } else if (row.step_type === CORTEX_STEP_TYPE_CHECKPOINT) {
        compactSteps.push(row.idx);
      }
    }

    // Fast path: Desktop-originated messages carry the exact SQLite `steps.idx` in their id.
    const directStepIdx = parseExplicitDesktopStepId(anchorMsg.id)
      ?? parseExplicitDesktopStepId(anchorMsg.forkAnchorId);
    if (directStepIdx !== null && allStepIdxs.has(directStepIdx)) {
      return { journalCutoffIndex: anchorIdx, stepCutoffIndex: directStepIdx };
    }

    // Pass 1: Align user turns across the journal (including the first user message after
    // `anchorIdx` so each turn has an exact upper-bound step index in SQLite).
    const journalUserIndices: number[] = [];
    for (let i = 0; i < messages.length; i += 1) {
      const msg = messages[i];
      if (msg.kind === 'text' && msg.role === 'user') {
        journalUserIndices.push(i);
      }
    }

    const alignedUserStepByJournalIdx = new Map<number, number>();
    let userCursor = 0;
    for (let u = 0; u < journalUserIndices.length; u += 1) {
      const msgIdx = journalUserIndices[u];
      const msg = messages[msgIdx];
      const explicitIdx = parseExplicitDesktopStepId(msg.id) ?? parseExplicitDesktopStepId(msg.forkAnchorId);
      if (explicitIdx !== null && allStepIdxs.has(explicitIdx)) {
        alignedUserStepByJournalIdx.set(msgIdx, explicitIdx);
        while (userCursor < userSteps.length && userSteps[userCursor].idx <= explicitIdx) {
          userCursor += 1;
        }
        continue;
      }

      const content = String(msg.content ?? '');
      let matchedUserPos = -1;
      for (let k = userCursor; k < userSteps.length; k += 1) {
        if (userPromptMatchesStep(content, userSteps[k])) {
          matchedUserPos = k;
          break;
        }
      }

      if (matchedUserPos === -1 && userCursor < userSteps.length) {
        const remainingJournalUsers = journalUserIndices.length - u;
        const remainingDbUsers = userSteps.length - userCursor;
        // Ordinal fallback for attachment-only prompts or minimal DBs without text payloads.
        if (remainingJournalUsers <= remainingDbUsers || !userSteps[userCursor].hasText) {
          matchedUserPos = userCursor;
        }
      }

      if (matchedUserPos !== -1) {
        alignedUserStepByJournalIdx.set(msgIdx, userSteps[matchedUserPos].idx);
        userCursor = matchedUserPos + 1;
      }
    }

    // Precompute the next aligned turn's step index for every journal position so
    // identical replies across turns (e.g. "Done.") stay bounded inside their own turn.
    const nextTurnStepBound = (journalPos: number): number | null => {
      for (let u = 0; u < journalUserIndices.length; u += 1) {
        const userJournalIdx = journalUserIndices[u];
        if (userJournalIdx > journalPos) {
          const stepIdx = alignedUserStepByJournalIdx.get(userJournalIdx);
          if (stepIdx !== undefined) return stepIdx;
        }
      }
      return null;
    };

    // Pass 2: Monotonically walk anchorable rows up through `anchorIdx`.
    let lastMatchedStepIdx: number | null = null;
    let anchorMatchedStepIdx: number | null = null;
    let plannerCursor = 0;
    let compactCursor = 0;

    for (let i = 0; i <= anchorIdx; i += 1) {
      const msg = messages[i];
      if (!isForkAnchorableMessage(msg)) continue;

      let matchedStepIdx: number | null = null;
      const explicitIdx = parseExplicitDesktopStepId(msg.id) ?? parseExplicitDesktopStepId(msg.forkAnchorId);
      if (explicitIdx !== null && allStepIdxs.has(explicitIdx)) {
        matchedStepIdx = explicitIdx;
        while (plannerCursor < plannerSteps.length && plannerSteps[plannerCursor].idx <= explicitIdx) {
          plannerCursor += 1;
        }
        while (compactCursor < compactSteps.length && compactSteps[compactCursor] <= explicitIdx) {
          compactCursor += 1;
        }
      } else if (msg.role === 'user') {
        const aligned = alignedUserStepByJournalIdx.get(i);
        if (aligned !== undefined) {
          matchedStepIdx = aligned;
          while (plannerCursor < plannerSteps.length && plannerSteps[plannerCursor].idx <= aligned) {
            plannerCursor += 1;
          }
          while (compactCursor < compactSteps.length && compactSteps[compactCursor] <= aligned) {
            compactCursor += 1;
          }
        }
      } else if (msg.role === 'assistant' && msg.isCompactSummary) {
        const upperBound = nextTurnStepBound(i);
        const minIdx = lastMatchedStepIdx ?? -1;
        for (let k = compactCursor; k < compactSteps.length; k += 1) {
          const candidateIdx = compactSteps[k];
          if (candidateIdx <= minIdx) continue;
          if (upperBound !== null && candidateIdx >= upperBound) break;
          matchedStepIdx = candidateIdx;
          compactCursor = k + 1;
          break;
        }
      } else if (msg.role === 'assistant') {
        const upperBound = nextTurnStepBound(i);
        const minIdx = lastMatchedStepIdx ?? -1;
        const trimmed = String(msg.content ?? '').trim();

        for (let k = plannerCursor; k < plannerSteps.length; k += 1) {
          const candidate = plannerSteps[k];
          if (candidate.idx <= minIdx) continue;
          if (upperBound !== null && candidate.idx >= upperBound) break;
          if (hasAnyPlannerText) {
            if (candidate.response && candidate.response === trimmed) {
              matchedStepIdx = candidate.idx;
              plannerCursor = k + 1;
              break;
            }
          } else {
            matchedStepIdx = candidate.idx;
            plannerCursor = k + 1;
            break;
          }
        }
      }

      if (matchedStepIdx !== null) {
        lastMatchedStepIdx = matchedStepIdx;
      }
      if (i === anchorIdx) {
        anchorMatchedStepIdx = matchedStepIdx;
      }
    }

    const stepCutoffIndex = anchorMatchedStepIdx ?? lastMatchedStepIdx;
    if (stepCutoffIndex === null) {
      throw new AppError(
        'Could not map the selected message to an Antigravity trajectory step.',
        { code: 'FORK_ANCHOR_UNSUPPORTED', statusCode: 409 },
      );
    }

    return { journalCutoffIndex: anchorIdx, stepCutoffIndex };
  } finally {
    db?.close();
  }
}

/**
 * Truncates a cloned Codey-owned Antigravity trajectory SQLite database in place
 * so `steps`, `gen_metadata`, `executor_metadata`, and auxiliary tables end cleanly
 * at `cutoffStepIdx` (inclusive). Must only be called on an isolated fork copy.
 */
export function truncateAntigravityTrajectoryDb(dbPath: string, cutoffStepIdx: number): void {
  const db = new Database(dbPath, { fileMustExist: true });
  try {
    const stepColumns = getTableColumnNames(db, 'steps');
    if (!stepColumns.has('idx')) {
      throw new AppError(
        'This Antigravity trajectory database does not support message-level forking.',
        { code: 'FORK_ANCHOR_UNSUPPORTED', statusCode: 409 },
      );
    }

    const hasStatus = stepColumns.has('status');
    const hasStepType = stepColumns.has('step_type');
    const hasStepPayload = stepColumns.has('step_payload');
    const genColumns = getTableColumnNames(db, 'gen_metadata');
    const execColumns = getTableColumnNames(db, 'executor_metadata');
    const parentRefColumns = getTableColumnNames(db, 'parent_references');
    const battleColumns = getTableColumnNames(db, 'battle_mode_infos');

    const applyTruncation = db.transaction(() => {
      const cutoffStatusRow = hasStatus
        ? (db.prepare('SELECT status FROM steps WHERE idx = ?').get(cutoffStepIdx) as { status?: number } | undefined)
        : undefined;

      db.prepare('DELETE FROM steps WHERE idx > ?').run(cutoffStepIdx);

      // If the fork point predates a compaction that marked earlier steps as CLEARED (5),
      // restore retained non-checkpoint steps to DONE (3) so localharness replays them
      // instead of dropping all prior context.
      if (hasStatus && cutoffStatusRow?.status === CORTEX_STEP_STATUS_CLEARED) {
        if (hasStepPayload) {
          const clearedRows = db
            .prepare(
              hasStepType
                ? 'SELECT idx, step_payload FROM steps WHERE status = ? AND step_type != ?'
                : 'SELECT idx, step_payload FROM steps WHERE status = ?',
            )
            .all(
              ...(hasStepType
                ? [CORTEX_STEP_STATUS_CLEARED, CORTEX_STEP_TYPE_CHECKPOINT]
                : [CORTEX_STEP_STATUS_CLEARED]),
            ) as Array<{ idx: number; step_payload: Buffer | Uint8Array | null }>;
          const updateStep = db.prepare('UPDATE steps SET status = ?, step_payload = ? WHERE idx = ?');
          const updateStatusOnly = db.prepare('UPDATE steps SET status = ? WHERE idx = ?');
          for (const row of clearedRows) {
            const payload = toBuffer(row.step_payload);
            if (payload) {
              const updated = setStepPayloadStatusDone(payload);
              updateStep.run(CORTEX_STEP_STATUS_DONE, updated.buffer, row.idx);
            } else {
              updateStatusOnly.run(CORTEX_STEP_STATUS_DONE, row.idx);
            }
          }
        } else {
          db.prepare(
            hasStepType
              ? 'UPDATE steps SET status = ? WHERE status = ? AND step_type != ?'
              : 'UPDATE steps SET status = ? WHERE status = ?',
          ).run(
            ...(hasStepType
              ? [CORTEX_STEP_STATUS_DONE, CORTEX_STEP_STATUS_CLEARED, CORTEX_STEP_TYPE_CHECKPOINT]
              : [CORTEX_STEP_STATUS_DONE, CORTEX_STEP_STATUS_CLEARED]),
          );
        }
      }

      const keptExecutionIds = new Set<string>();
      const keptGenCountByExecutionId = new Map<string, number>();
      let sawGenStepIndices = false;
      let keptGenCount = 0;

      if (genColumns.has('idx') && genColumns.has('data')) {
        const genRows = db
          .prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC')
          .all() as Array<{ idx: number; data: Buffer | Uint8Array | null }>;
        let firstDropGenIdx: number | null = null;
        const updates: Array<{ idx: number; data: Buffer }> = [];

        for (const row of genRows) {
          const buf = toBuffer(row.data);
          const info = buf ? extractGenMetadataInfo(buf) : { stepIndices: [], executionId: null };
          if (info.stepIndices.length > 0) {
            sawGenStepIndices = true;
            const minStep = Math.min(...info.stepIndices);
            if (minStep > cutoffStepIdx) {
              firstDropGenIdx = row.idx;
              break;
            }
            if (buf && info.stepIndices.some((stepIdx) => stepIdx > cutoffStepIdx)) {
              const rewritten = rewriteGenMetadataStepIndices(buf, cutoffStepIdx);
              if (rewritten.changed) {
                updates.push({ idx: row.idx, data: rewritten.buffer });
              }
            }
          }
          keptGenCount += 1;
          if (info.executionId) {
            keptExecutionIds.add(info.executionId);
            keptGenCountByExecutionId.set(
              info.executionId,
              (keptGenCountByExecutionId.get(info.executionId) ?? 0) + 1,
            );
          }
        }

        if (sawGenStepIndices) {
          if (firstDropGenIdx !== null) {
            db.prepare('DELETE FROM gen_metadata WHERE idx >= ?').run(firstDropGenIdx);
          }
          if (updates.length > 0) {
            const updateGen = db.prepare('UPDATE gen_metadata SET data = ? WHERE idx = ?');
            for (const item of updates) {
              updateGen.run(item.data, item.idx);
            }
          }
        } else if (hasStepType && genRows.length > 0) {
          const keptPlannerRow = db
            .prepare('SELECT COUNT(*) as count FROM steps WHERE step_type = ?')
            .get(CORTEX_STEP_TYPE_PLANNER_RESPONSE) as { count: number };
          keptGenCount = keptPlannerRow.count;
          db.prepare('DELETE FROM gen_metadata WHERE idx >= ?').run(keptPlannerRow.count);
        }
      }

      if (execColumns.has('idx') && execColumns.has('data')) {
        if (sawGenStepIndices && keptGenCount === 0) {
          db.prepare('DELETE FROM executor_metadata').run();
        } else {
          const execRows = db
            .prepare('SELECT idx, data FROM executor_metadata ORDER BY idx ASC')
            .all() as Array<{ idx: number; data: Buffer | Uint8Array | null }>;
          let firstDropExecIdx: number | null = null;
          let lastKept: {
            idx: number;
            buf: Buffer;
            info: ReturnType<typeof extractExecutorMetadataInfo>;
          } | null = null;

          for (const row of execRows) {
            const buf = toBuffer(row.data);
            const info = buf
              ? extractExecutorMetadataInfo(buf)
              : { numGenerations: null, lastStepIndex: null, executionId: null };

            if (keptExecutionIds.size > 0 && info.executionId) {
              if (!keptExecutionIds.has(info.executionId)) {
                firstDropExecIdx = row.idx;
                break;
              }
            } else if (info.lastStepIndex !== null) {
              if (lastKept?.info.lastStepIndex !== null && lastKept && lastKept.info.lastStepIndex >= cutoffStepIdx) {
                firstDropExecIdx = row.idx;
                break;
              }
            }

            if (buf) {
              lastKept = { idx: row.idx, buf, info };
            }
          }

          if (firstDropExecIdx !== null) {
            db.prepare('DELETE FROM executor_metadata WHERE idx >= ?').run(firstDropExecIdx);
          }
          if (lastKept) {
            const desiredLastStep = lastKept.info.lastStepIndex !== null && lastKept.info.lastStepIndex > cutoffStepIdx
              ? cutoffStepIdx
              : undefined;
            const desiredGenerations = lastKept.info.executionId
              ? keptGenCountByExecutionId.get(lastKept.info.executionId)
              : undefined;
            const rewritten = rewriteExecutorMetadata(lastKept.buf, {
              lastStepIndex: desiredLastStep,
              numGenerations: desiredGenerations,
            });
            if (rewritten.changed) {
              db.prepare('UPDATE executor_metadata SET data = ? WHERE idx = ?').run(rewritten.buffer, lastKept.idx);
            }
          }
        }
      }

      if (parentRefColumns.has('idx')) {
        db.prepare('DELETE FROM parent_references WHERE idx > ?').run(cutoffStepIdx);
      }
      if (battleColumns.has('idx')) {
        db.prepare('DELETE FROM battle_mode_infos WHERE idx > ?').run(cutoffStepIdx);
      }
    });

    applyTruncation();
    db.pragma('journal_mode = DELETE');
  } finally {
    db.close();
  }
}

/**
 * Truncates cloned native Antigravity brain transcripts (`transcript_full.jsonl`
 * and `transcript.jsonl`) so token usage and log readers reflect only steps at or
 * before `cutoffStepIdx`.
 */
async function truncateNativeBrainTranscripts(brainDir: string, cutoffStepIdx: number): Promise<void> {
  const logsDir = path.join(brainDir, '.system_generated', 'logs');
  for (const filename of ['transcript_full.jsonl', 'transcript.jsonl']) {
    const filePath = path.join(logsDir, filename);
    if (!(await pathExists(filePath))) continue;
    const raw = await readFile(filePath, 'utf8');
    const kept: string[] = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const parsed = readObjectRecord(JSON.parse(line));
        const stepIndex = parsed?.step_index;
        if (typeof stepIndex === 'number' && Number.isSafeInteger(stepIndex) && stepIndex > cutoffStepIdx) {
          continue;
        }
      } catch {
        // Keep malformed/partial lines untouched rather than dropping unexpected records.
      }
      kept.push(line);
    }
    const tempPath = `${filePath}.tmp`;
    await writeFile(tempPath, kept.length > 0 ? `${kept.join('\n')}\n` : '', { mode: 0o600 });
    await rename(tempPath, filePath);
  }
}

export type MaterializedDesktopSdkSession = {
  providerSessionId: string;
  jsonlPath: string;
  model: string;
  detectedModel: string | null;
  detectedEffort: string | null;
};

/**
 * Materializes an Antigravity Desktop conversation into an independent Codey-owned
 * SDK session directory:
 * - Online-backs up Desktop's trajectory DB (capturing uncheckpointed WAL frames
 *   without touching Desktop's live DB) and strips Desktop-only `user_config` /
 *   `last_user_config` overrides so the SDK can resume with Codey's `ModelTarget`.
 * - Copies Desktop's `brain/<id>` artifacts (excluding SQLite sidecars).
 * - Materializes a normalized Codey SDK `messages.jsonl` journal (truncated to
 *   `upToAnchorId` when provided in `'fork'` mode).
 * - Atomically writes `metadata.json` (`forkedFromNativeId` only for `'fork'`;
 *   `detachedFromDesktopId` only for `'detach'` so detaching never creates a
 *   parent-child fork link).
 */
export async function materializeAntigravityDesktopSessionForSdk(input: {
  desktopConversationId: string;
  jsonlPath?: string | null;
  projectPath?: string | null;
  title?: string | null;
  createdAt?: string | null;
  upToAnchorId?: string;
  mode: 'fork' | 'detach';
  desktopHome?: string;
  projectsDir?: string;
  client?: AntigravityDesktopClient;
}): Promise<MaterializedDesktopSdkSession> {
  const sourceDbPath = desktopConversationDbPath(input.desktopConversationId, input.desktopHome);
  if (!(await pathExists(sourceDbPath))) {
    throw new AppError('Source Antigravity Desktop trajectory database not found on disk.', {
      code: 'SESSION_NOT_FOUND',
      statusCode: 404,
    });
  }

  const targetNativeId = randomUUID();
  const targetRoot = antigravitySessionStore.directory(targetNativeId);
  const targetTranscriptPath = antigravitySessionStore.transcript(targetNativeId);

  try {
    await mkdir(targetRoot, { recursive: true, mode: 0o700 });

    const targetTrajDb = path.join(targetRoot, 'sdk', 'trajectories', `${input.desktopConversationId}.db`);
    await backupSqliteFile(sourceDbPath, targetTrajDb);

    const sourceTranscript = isDesktopTranscriptPath(input.jsonlPath, input.desktopHome)
      ? input.jsonlPath!
      : desktopTranscriptPath(input.desktopConversationId, input.desktopHome);
    const parsed = await readDesktopTranscriptMessages(sourceTranscript, targetNativeId);

    let messagesToWrite = parsed.messages;
    let stepCutoffIndex: number | null = null;
    if (input.mode === 'fork' && input.upToAnchorId) {
      const resolved = resolveAntigravityForkCutoff(parsed.messages, input.upToAnchorId, targetTrajDb);
      messagesToWrite = parsed.messages.slice(0, resolved.journalCutoffIndex + 1);
      stepCutoffIndex = resolved.stepCutoffIndex;
      truncateAntigravityTrajectoryDb(targetTrajDb, stepCutoffIndex);
    }

    sanitizeAntigravityTrajectoryDb(targetTrajDb, { normalizeJournalMode: true });

    const sourceBrain = desktopBrainDir(input.desktopConversationId, input.desktopHome);
    if (await pathExists(sourceBrain)) {
      const targetBrain = path.join(targetRoot, 'sdk', 'app', 'brain', input.desktopConversationId);
      await mkdir(path.dirname(targetBrain), { recursive: true, mode: 0o700 });
      await cp(sourceBrain, targetBrain, {
        recursive: true,
        filter: (candidate) => !SQLITE_SIDECAR_SUFFIXES.some((suffix) => candidate.endsWith(suffix)),
      });
      if (stepCutoffIndex !== null) {
        await truncateNativeBrainTranscripts(targetBrain, stepCutoffIndex);
      }
    }

    const serialized = messagesToWrite.map((message) => JSON.stringify(message)).join('\n');
    await writeFile(targetTranscriptPath, serialized ? `${serialized}\n` : '', { mode: 0o600 });

    const desktopSummary = await readDesktopConversationSummary(input.desktopConversationId, {
      desktopHome: input.desktopHome,
      projectsDir: input.projectsDir,
      client: input.client,
    }).catch(() => null);

    const metadata: SessionMetadata = {
      id: targetNativeId,
      sdkConversationId: input.desktopConversationId,
      ...(input.mode === 'fork'
        ? { forkedFromNativeId: input.desktopConversationId }
        : { detachedFromDesktopId: input.desktopConversationId }),
      projectPath: input.projectPath || desktopSummary?.projectPath || '',
      title: input.title?.trim() || desktopSummary?.title || 'Antigravity Session',
      createdAt: (input.mode === 'detach' ? (input.createdAt || desktopSummary?.createdAt) : null)
        || new Date().toISOString(),
      model: parsed.latestModel ?? 'gemini-4-carbon',
    };
    const metadataPath = path.join(targetRoot, 'metadata.json');
    const tempMetadataPath = `${metadataPath}.tmp`;
    await writeFile(tempMetadataPath, `${JSON.stringify(metadata)}\n`, { mode: 0o600 });
    await rename(tempMetadataPath, metadataPath);

    return {
      providerSessionId: targetNativeId,
      jsonlPath: targetTranscriptPath,
      model: metadata.model,
      detectedModel: parsed.latestModel ?? null,
      detectedEffort: parsed.latestEffort ?? null,
    };
  } catch (error) {
    await rm(targetRoot, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Branches an Antigravity conversation into an independent session by cloning
 * its isolated SDK state directory (trajectory DB + app/brain artifacts) and
 * Codey journal. When `upToAnchorId` is supplied, the cloned journal, SQLite
 * trajectory DB, and native brain logs are truncated inclusively at that message's
 * trajectory step so future turns diverge cleanly from that exact point.
 */
export class AntigravityForkProvider implements IProviderFork {
  async forkSession(input: {
    providerSessionId: string;
    jsonlPath: string;
    projectPath: string;
    upToAnchorId?: string;
    title?: string;
  }): Promise<{ providerSessionId: string; jsonlPath: string }> {
    const sourceMetadata = await antigravitySessionStore.read(input.providerSessionId);
    const isDesktopSource = !sourceMetadata && (
      isDesktopTranscriptPath(input.jsonlPath) || await hasDesktopConversation(input.providerSessionId)
    );
    if (!sourceMetadata && !isDesktopSource) {
      throw new AppError('Source Antigravity session metadata not found on disk.', {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    if (isDesktopSource) {
      const materialized = await materializeAntigravityDesktopSessionForSdk({
        desktopConversationId: input.providerSessionId,
        jsonlPath: input.jsonlPath,
        projectPath: input.projectPath,
        title: input.title,
        upToAnchorId: input.upToAnchorId,
        mode: 'fork',
      });
      return {
        providerSessionId: materialized.providerSessionId,
        jsonlPath: materialized.jsonlPath,
      };
    }

    const forkNativeId = randomUUID();
    const forkRoot = antigravitySessionStore.directory(forkNativeId);
    const forkTranscriptPath = antigravitySessionStore.transcript(forkNativeId);
    const sdkConversationId = sourceMetadata!.sdkConversationId ?? input.providerSessionId;

    try {
      await mkdir(forkRoot, { recursive: true, mode: 0o700 });

      const sourceRoot = antigravitySessionStore.directory(input.providerSessionId);
      const sourceTranscript = antigravitySessionStore.transcript(input.providerSessionId);
      await copyAntigravitySdkState(path.join(sourceRoot, 'sdk'), path.join(forkRoot, 'sdk'));

      if (input.upToAnchorId) {
        const forkTrajDb = path.join(forkRoot, 'sdk', 'trajectories', `${sdkConversationId}.db`);
        if (!(await pathExists(forkTrajDb))) {
          throw new AppError(
            'Source Antigravity trajectory database not found on disk for message-level fork.',
            { code: 'FORK_ANCHOR_UNSUPPORTED', statusCode: 409 },
          );
        }
        const sourceMessages = await antigravitySessionStore.messages(input.providerSessionId);
        const resolved = resolveAntigravityForkCutoff(sourceMessages, input.upToAnchorId, forkTrajDb);
        truncateAntigravityTrajectoryDb(forkTrajDb, resolved.stepCutoffIndex);
        sanitizeAntigravityTrajectoryDb(forkTrajDb, { normalizeJournalMode: true });

        const forkBrainDir = path.join(forkRoot, 'sdk', 'app', 'brain', sdkConversationId);
        if (await pathExists(forkBrainDir)) {
          await truncateNativeBrainTranscripts(forkBrainDir, resolved.stepCutoffIndex);
        }

        const truncatedMessages = sourceMessages.slice(0, resolved.journalCutoffIndex + 1);
        const serialized = truncatedMessages.map((message) => JSON.stringify(message)).join('\n');
        await writeFile(forkTranscriptPath, serialized ? `${serialized}\n` : '', { mode: 0o600 });
      } else if (await pathExists(sourceTranscript)) {
        await copyFile(sourceTranscript, forkTranscriptPath);
        await chmod(forkTranscriptPath, 0o600);
      } else {
        await writeFile(forkTranscriptPath, '', { mode: 0o600 });
      }

      const metadata: SessionMetadata = {
        id: forkNativeId,
        sdkConversationId,
        forkedFromNativeId: input.providerSessionId,
        projectPath: sourceMetadata!.projectPath || input.projectPath,
        title: input.title?.trim() || sourceMetadata!.title,
        createdAt: new Date().toISOString(),
        model: sourceMetadata!.model,
      };
      const metadataPath = path.join(forkRoot, 'metadata.json');
      const tempMetadataPath = `${metadataPath}.tmp`;
      await writeFile(tempMetadataPath, `${JSON.stringify(metadata)}\n`, { mode: 0o600 });
      await rename(tempMetadataPath, metadataPath);

      return {
        providerSessionId: forkNativeId,
        jsonlPath: forkTranscriptPath,
      };
    } catch (error) {
      await rm(forkRoot, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }
}

import { randomUUID } from 'node:crypto';
import { closeSync, openSync, readSync } from 'node:fs';
import { chmod, copyFile, cp, mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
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
import { AppError } from '@/shared/index.js';
import type { IProviderFork } from '@/shared/interfaces.js';

const SQLITE_SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'];
const CORTEX_STEP_TYPE_USER_INPUT = 14;
const CORTEX_STEP_USER_INPUT_FIELD = 19;
// CortexStepUserInput.user_config (12) and last_user_config (13) carry Desktop
// CascadeConfig overrides (including Desktop-only model enums like MODEL_PLACEHOLDER_M468).
const USER_INPUT_CONFIG_FIELDS: ReadonlySet<number> = new Set([12, 13]);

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
 * Sanitizes a Codey-owned Antigravity SDK trajectory SQLite database in place
 * by stripping Desktop `user_config`/`last_user_config` overrides from
 * `USER_INPUT` steps. Returns the number of modified rows and leaves the file
 * untouched if no rows require changes or if the DB uses a minimal test schema.
 */
export function sanitizeAntigravityTrajectoryDb(
  dbPath: string,
  options: { normalizeJournalMode?: boolean } = {},
): number {
  const mustOpenWritable = Boolean(options.normalizeJournalMode) || isSqliteWalHeader(dbPath);
  let db: Database.Database | undefined;
  let openedWritable = mustOpenWritable;
  const pendingUpdates: Array<{ idx: number; payload: Buffer }> = [];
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
          pendingUpdates.push({ idx: row.idx, payload: stripped.buffer });
        }
      }
    }

    if (openedWritable) {
      if (pendingUpdates.length > 0) {
        const update = db.prepare('UPDATE steps SET step_payload = ? WHERE idx = ?');
        const apply = db.transaction((items: Array<{ idx: number; payload: Buffer }>) => {
          for (const item of items) {
            update.run(item.payload, item.idx);
          }
        });
        apply(pendingUpdates);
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

  if (pendingUpdates.length === 0) {
    return 0;
  }

  const writeDb = new Database(dbPath, { fileMustExist: true });
  try {
    const update = writeDb.prepare('UPDATE steps SET step_payload = ? WHERE idx = ?');
    const apply = writeDb.transaction((items: Array<{ idx: number; payload: Buffer }>) => {
      for (const item of items) {
        update.run(item.payload, item.idx);
      }
    });
    apply(pendingUpdates);
    writeDb.pragma('journal_mode = DELETE');
    return pendingUpdates.length;
  } finally {
    writeDb.close();
  }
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
 * - Materializes a normalized Codey SDK `messages.jsonl` journal.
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
    sanitizeAntigravityTrajectoryDb(targetTrajDb, { normalizeJournalMode: true });

    const sourceBrain = desktopBrainDir(input.desktopConversationId, input.desktopHome);
    if (await pathExists(sourceBrain)) {
      const targetBrain = path.join(targetRoot, 'sdk', 'app', 'brain', input.desktopConversationId);
      await mkdir(path.dirname(targetBrain), { recursive: true, mode: 0o700 });
      await cp(sourceBrain, targetBrain, {
        recursive: true,
        filter: (candidate) => !SQLITE_SIDECAR_SUFFIXES.some((suffix) => candidate.endsWith(suffix)),
      });
    }

    const sourceTranscript = isDesktopTranscriptPath(input.jsonlPath, input.desktopHome)
      ? input.jsonlPath!
      : desktopTranscriptPath(input.desktopConversationId, input.desktopHome);
    const parsed = await readDesktopTranscriptMessages(sourceTranscript, targetNativeId);
    const serialized = parsed.messages.map((message) => JSON.stringify(message)).join('\n');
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
 * Codey journal. The fork keeps `sdkConversationId` pointing at the trajectory
 * id stored inside its own isolated `sdk/` directory, so future turns resume
 * full prior memory while diverging completely from the parent session.
 */
export class AntigravityForkProvider implements IProviderFork {
  async forkSession(input: {
    providerSessionId: string;
    jsonlPath: string;
    projectPath: string;
    upToAnchorId?: string;
    title?: string;
  }): Promise<{ providerSessionId: string; jsonlPath: string }> {
    if (input.upToAnchorId) {
      throw new AppError(
        'Google Antigravity does not support forking from a specific message yet; fork the session from the sidebar instead.',
        { code: 'FORK_ANCHOR_UNSUPPORTED', statusCode: 409 },
      );
    }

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

    try {
      await mkdir(forkRoot, { recursive: true, mode: 0o700 });

      const sourceRoot = antigravitySessionStore.directory(input.providerSessionId);
      const sourceTranscript = antigravitySessionStore.transcript(input.providerSessionId);
      if (await pathExists(sourceTranscript)) {
        await copyFile(sourceTranscript, forkTranscriptPath);
        await chmod(forkTranscriptPath, 0o600);
      } else {
        await writeFile(forkTranscriptPath, '', { mode: 0o600 });
      }

      await copyAntigravitySdkState(path.join(sourceRoot, 'sdk'), path.join(forkRoot, 'sdk'));

      const metadata: SessionMetadata = {
        id: forkNativeId,
        sdkConversationId: sourceMetadata!.sdkConversationId ?? input.providerSessionId,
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

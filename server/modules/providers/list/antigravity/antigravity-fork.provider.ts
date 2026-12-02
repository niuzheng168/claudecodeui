import { randomUUID } from 'node:crypto';
import { chmod, copyFile, cp, mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import Database from 'better-sqlite3';

import { antigravitySessionStore } from '@/modules/providers/list/antigravity/antigravity-sessions.provider.js';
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

    const forkNativeId = randomUUID();
    const forkRoot = antigravitySessionStore.directory(forkNativeId);
    const forkTranscriptPath = antigravitySessionStore.transcript(forkNativeId);

    try {
      await mkdir(forkRoot, { recursive: true, mode: 0o700 });

      if (isDesktopSource) {
        // Clone Desktop's trajectory DB safely via SQLite's online backup API
        // (capturing uncheckpointed WAL frames without touching Desktop's live DB),
        // copy brain artifacts, and materialize a normalized Codey SDK journal so
        // the forked session becomes a standalone resumable SDK session.
        const sourceDbPath = desktopConversationDbPath(input.providerSessionId);
        if (!(await pathExists(sourceDbPath))) {
          throw new AppError('Source Antigravity Desktop trajectory database not found on disk.', {
            code: 'SESSION_NOT_FOUND',
            statusCode: 404,
          });
        }
        const targetTrajDb = path.join(forkRoot, 'sdk', 'trajectories', `${input.providerSessionId}.db`);
        await backupSqliteFile(sourceDbPath, targetTrajDb);

        const sourceBrain = desktopBrainDir(input.providerSessionId);
        if (await pathExists(sourceBrain)) {
          const targetBrain = path.join(forkRoot, 'sdk', 'app', 'brain', input.providerSessionId);
          await mkdir(path.dirname(targetBrain), { recursive: true, mode: 0o700 });
          await cp(sourceBrain, targetBrain, {
            recursive: true,
            filter: (candidate) => !SQLITE_SIDECAR_SUFFIXES.some((suffix) => candidate.endsWith(suffix)),
          });
        }

        const sourceTranscript = isDesktopTranscriptPath(input.jsonlPath)
          ? input.jsonlPath
          : desktopTranscriptPath(input.providerSessionId);
        const parsed = await readDesktopTranscriptMessages(sourceTranscript, forkNativeId);
        const serialized = parsed.messages.map((message) => JSON.stringify(message)).join('\n');
        await writeFile(forkTranscriptPath, serialized ? `${serialized}\n` : '', { mode: 0o600 });

        const desktopSummary = await readDesktopConversationSummary(input.providerSessionId).catch(() => null);
        const metadata = {
          id: forkNativeId,
          sdkConversationId: input.providerSessionId,
          forkedFromNativeId: input.providerSessionId,
          projectPath: input.projectPath || desktopSummary?.projectPath || '',
          title: input.title?.trim() || desktopSummary?.title || 'Antigravity Session',
          createdAt: new Date().toISOString(),
          model: parsed.latestModel ?? 'gemini-4-carbon',
        };
        const metadataPath = path.join(forkRoot, 'metadata.json');
        const tempMetadataPath = `${metadataPath}.tmp`;
        await writeFile(tempMetadataPath, `${JSON.stringify(metadata)}\n`, { mode: 0o600 });
        await rename(tempMetadataPath, metadataPath);

        return {
          providerSessionId: forkNativeId,
          jsonlPath: forkTranscriptPath,
        };
      }

      const sourceRoot = antigravitySessionStore.directory(input.providerSessionId);
      const sourceTranscript = antigravitySessionStore.transcript(input.providerSessionId);
      if (await pathExists(sourceTranscript)) {
        await copyFile(sourceTranscript, forkTranscriptPath);
        await chmod(forkTranscriptPath, 0o600);
      } else {
        await writeFile(forkTranscriptPath, '', { mode: 0o600 });
      }

      await copyAntigravitySdkState(path.join(sourceRoot, 'sdk'), path.join(forkRoot, 'sdk'));

      const metadata = {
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

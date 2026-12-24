import { readFile, readdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import matter from 'gray-matter';

import { readObjectRecord, readOptionalString } from '@/shared/index.js';

/** What Copilot keeps about one session in `workspace.yaml`, beside its transcript. */
export type CopilotWorkspace = {
  id: string;
  cwd: string;
  name: string | null;
  /** The person named the session; Copilot's own summaries leave this false. */
  userNamed: boolean;
  createdAt: string | null;
  updatedAt: string | null;
};

const SESSION_ID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const SESSION_LOCK = /^inuse\.(\d+)\.lock$/;
const LOCK_TIME_SLACK_MS = 5_000;

/** Every Copilot facet resolves files here, so `COPILOT_HOME` moves all of them, as in Copilot itself. */
export function copilotHome(): string {
  return process.env.COPILOT_HOME?.trim() || path.join(os.homedir(), '.copilot');
}

/** The watcher and the synchronizer look for sessions under this directory. */
export function copilotSessionsRoot(): string {
  return path.join(copilotHome(), 'session-state');
}

/** Session and fork code check IDs with this before building a path from them. */
export function isCopilotSessionId(id: string): boolean {
  return SESSION_ID.test(id);
}

/** Session, fork and deletion code address one session's directory. */
export function copilotSessionDirectory(id: string): string {
  if (!isCopilotSessionId(id)) throw new Error('Invalid Copilot session ID.');
  return path.join(copilotSessionsRoot(), id);
}

/** The append-only event log that is both Copilot's own history and Codey's. */
export function copilotTranscriptPath(id: string): string {
  return path.join(copilotSessionDirectory(id), 'events.jsonl');
}

const readTimestamp = (value: unknown): string | null => {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  return readOptionalString(value) ?? null;
};

/** The synchronizer indexes a session's directory, name and dates from `workspace.yaml`. */
export async function readCopilotWorkspace(id: string): Promise<CopilotWorkspace | null> {
  let text: string;
  try {
    text = await readFile(path.join(copilotSessionDirectory(id), 'workspace.yaml'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  let data: ReturnType<typeof readObjectRecord>;
  try {
    // An options object keeps gray-matter from caching every version it reads.
    data = readObjectRecord(matter(`---\n${text}\n---\n`, {}).data);
  } catch {
    return null; // Copilot is rewriting the file; the next change is read again.
  }
  const cwd = readOptionalString(data?.cwd);
  if (!data || data.id !== id || !cwd || !path.isAbsolute(cwd)) return null;
  return {
    id,
    cwd,
    name: readOptionalString(data.name) ?? null,
    userNamed: data.user_named === true,
    createdAt: readTimestamp(data.created_at),
    updatedAt: readTimestamp(data.updated_at),
  };
}

/**
 * Processes that have a session open, from the lock files Copilot keeps in
 * its directory. A crash leaves its lock behind, and its process ID may since
 * have gone to another program, so only one at least as old as its lock counts.
 * Used to tell a Copilot CLI or editor session from one Codey runs itself.
 */
export async function copilotSessionHolders(id: string): Promise<number[]> {
  if (!isCopilotSessionId(id)) return [];
  const directory = copilotSessionDirectory(id);
  const names = await readdir(directory).catch((): string[] => []);
  const holders = await Promise.all(names.map(async (name) => {
    const pid = Number(SESSION_LOCK.exec(name)?.[1]);
    if (!pid || !isProcessAlive(pid)) return [];
    const lock = await stat(path.join(directory, name)).catch(() => null);
    return lock && await readProcessStart(pid) <= lock.mtimeMs + LOCK_TIME_SLACK_MS ? [pid] : [];
  }));
  return holders.flat();
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The earliest a process can have started. Only Linux says when it did; elsewhere that is when the computer was. */
async function readProcessStart(pid: number): Promise<number> {
  const booted = Date.now() - os.uptime() * 1000;
  if (process.platform !== 'linux') return booted;
  const text = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => '');
  // The name before the last parenthesis may hold spaces; field 22 is the start, in hundredths of a second since boot.
  const started = Number(text.slice(text.lastIndexOf(')') + 2).split(' ')[22 - 3]);
  return Number.isFinite(started) ? booted + started * 10 : booted;
}

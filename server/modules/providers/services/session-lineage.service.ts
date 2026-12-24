import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { sessionsDb } from '@/modules/database/index.js';
import { readObjectRecord } from '@/shared/index.js';

const PROVIDER_PATTERN = /^[a-z0-9_-]{1,32}$/;
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,159}$/;
const MAX_LINEAGE_FILE_BYTES = 8192;

/**
 * Environment variables that identify a calling session. Runtimes strip these
 * from the host daemon's inherited environment before starting a top-level
 * session so a server started inside another agent's shell never misattributes
 * unrelated sessions as children.
 */
export const HOST_SESSION_LINEAGE_ENV_KEYS = [
  'CODEY_SESSION_ID',
  'CODEY_PARENT_SESSION_ID',
  'CLAUDE_CODE_SESSION_ID',
  'CODEX_THREAD_ID',
  'CODEX_PARENT_THREAD_ID',
  'CODEY_ANTIGRAVITY_SESSION_ID',
  'COPILOT_AGENT_SESSION_ID',
] as const;

export function stripHostSessionLineageEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const cleaned: NodeJS.ProcessEnv = { ...env };
  for (const key of HOST_SESSION_LINEAGE_ENV_KEYS) {
    delete cleaned[key];
  }
  return cleaned;
}

function validSessionId(value: unknown): value is string {
  return typeof value === 'string' && SESSION_ID_PATTERN.test(value) && !value.includes('..');
}

function resolveLineageRoot(overrideRoot?: string): string {
  const base = overrideRoot
    || process.env.CODEY_MEMORY_CACHE_ROOT
    || path.join(os.homedir(), '.codey', 'memory-cache');
  return path.join(base, 'lineage');
}

/**
 * Reads a local lineage file recorded by the SessionStart hook when a main
 * session spawned a standalone child CLI process.
 */
export async function readHookRecordedParentSessionId(
  provider: string,
  providerSessionId: string,
  options: { root?: string } = {},
): Promise<string | null> {
  if (!PROVIDER_PATTERN.test(provider) || !validSessionId(providerSessionId)) {
    return null;
  }

  const file = path.join(resolveLineageRoot(options.root), `${provider}-${providerSessionId}.json`);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_LINEAGE_FILE_BYTES) {
      return null;
    }
    const parsed = readObjectRecord(JSON.parse(await handle.readFile('utf8')));
    if (
      !parsed
      || parsed.provider !== provider
      || parsed.childSessionId !== providerSessionId
      || !validSessionId(parsed.parentSessionId)
      || parsed.parentSessionId === providerSessionId
    ) {
      return null;
    }
    return parsed.parentSessionId;
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}

/**
 * Persists a session's parent link from either native fork metadata or a local
 * SessionStart hook lineage record. Respects explicit user detaches and refuses
 * self-links or cycles.
 */
export async function applyDiscoveredSessionParent(
  appSessionId: string,
  provider: string,
  providerSessionId: string,
  nativeParentId?: string | null,
  options: { root?: string } = {},
): Promise<boolean> {
  const trimmedNative = typeof nativeParentId === 'string' ? nativeParentId.trim() : '';
  const candidate = trimmedNative || await readHookRecordedParentSessionId(provider, providerSessionId, options);
  if (!candidate) {
    return false;
  }
  return sessionsDb.setSessionParentIfUnset(appSessionId, candidate);
}

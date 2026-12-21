import { createHash, randomUUID } from 'node:crypto';
import { access, stat } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  normalizeProjectPath,
  stripServerInternalEnv,
} from '@/shared/utils.js';

import type { AcpDialect } from '../dialects/acp-dialect.js';

export const ACP_OWNER_PID_ENV = 'CLOUDCLI_ACP_OWNER_PID';
export const ACP_DIALECT_ENV = 'CLOUDCLI_ACP_DIALECT';

export const DEFAULT_IDLE_TTL_MS = 60_000;
export const DEFAULT_MAX_SESSIONS_PER_SERVER = 16;

export type AcpPoolKeyInput = {
  dialectId: string;
  accountKey: string;
  launchFingerprint: string;
  cwdScopeKey: string | null;
};

export type AcpLaunchSpec = {
  poolKey: string;
  dialectId: string;
  accountKey: string;
  launchFingerprint: string;
  cwdScopeKey: string | null;
  command: string;
  resolvedBinary: string;
  args: string[];
  spawnCwd: string;
  env: Record<string, string>;
  configFingerprintPaths: string[];
  idleTtlMs: number;
  maxSessionsPerServer: number;
};

/**
 * Deterministic SHA-256 pool key from `(dialectId, accountKey, launchFingerprint, cwdScopeKey)`.
 */
export function computeAcpPoolKey(input: AcpPoolKeyInput): string {
  const canonical = JSON.stringify([
    input.dialectId,
    input.accountKey,
    input.launchFingerprint,
    input.cwdScopeKey,
  ]);
  return createHash('sha256').update(canonical).digest('hex');
}

/**
 * Resolves a CLI command name against dialect install directories and `PATH`.
 * Falls back to the raw `command` string if not found on disk (so spawn surfaces ENOENT).
 */
export async function resolveBinaryPath(
  command: string,
  env: Readonly<Record<string, string | undefined>>,
  extraDirs: readonly string[] = [],
): Promise<string> {
  if (!command) {
    return command;
  }

  // Already a relative or absolute path.
  if (command.includes('/') || command.includes('\\')) {
    return path.resolve(command);
  }

  const pathVar = env.PATH ?? env.Path ?? process.env.PATH ?? '';
  const searchDirs = [
    ...extraDirs.filter(Boolean),
    ...pathVar.split(path.delimiter).filter(Boolean),
  ];

  const extensions = process.platform === 'win32'
    ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : [''];

  for (const dir of searchDirs) {
    for (const ext of extensions) {
      const candidate = path.join(dir, ext && !command.toLowerCase().endsWith(ext.toLowerCase()) ? `${command}${ext}` : command);
      try {
        await access(candidate, process.platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK);
        const info = await stat(candidate);
        if (info.isFile()) {
          return candidate;
        }
      } catch {
        // Keep searching.
      }
    }
  }

  return command;
}

/**
 * Computes a SHA-256 fingerprint of binary metadata (`mtimeMs`, `size`), config
 * file stats (`mtimeMs`, `size` — never reading secret contents), launch args,
 * and sorted non-volatile environment entries.
 */
export async function computeLaunchFingerprint(input: {
  resolvedBinary: string;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
  configFingerprintPaths: readonly string[];
  extraTokens?: readonly string[];
}): Promise<string> {
  const hash = createHash('sha256');
  hash.update(`bin:${input.resolvedBinary}\0`);

  const binMeta = await statFingerprint(input.resolvedBinary);
  hash.update(`binMeta:${binMeta}\0`);

  hash.update(`args:${JSON.stringify(input.args)}\0`);

  const sortedConfigPaths = [...new Set(input.configFingerprintPaths)].sort();
  const configStats = await Promise.all(
    sortedConfigPaths.map(async (filePath) => `${filePath}=${await statFingerprint(filePath)}`),
  );
  for (const entry of configStats) {
    hash.update(`cfg:${entry}\0`);
  }

  // Hash env keys/values excluding volatile per-owner markers.
  const sortedEnvKeys = Object.keys(input.env)
    .filter((key) => key !== ACP_OWNER_PID_ENV && key !== ACP_DIALECT_ENV)
    .sort();
  for (const key of sortedEnvKeys) {
    hash.update(`env:${key}=${input.env[key]}\0`);
  }

  if (input.extraTokens?.length) {
    for (const token of input.extraTokens) {
      hash.update(`extra:${token}\0`);
    }
  }

  return hash.digest('hex');
}

async function statFingerprint(filePath: string): Promise<string> {
  try {
    const info = await stat(filePath);
    return `${Math.trunc(info.mtimeMs)}:${info.size}`;
  } catch {
    return 'missing';
  }
}

/**
 * Builds the complete `AcpLaunchSpec` (pool key, fingerprint, sanitized env,
 * spawn CWD) for one `pool.open()` call.
 */
export async function buildAcpLaunchSpec(input: {
  dialect: AcpDialect;
  cwd: string;
  additionalDirs?: string[];
  permissionMode?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  defaultIdleTtlMs?: number;
}): Promise<AcpLaunchSpec> {
  const { dialect } = input;
  const baseEnv = input.env ?? process.env;
  const homeDir = input.homeDir ?? baseEnv.HOME ?? baseEnv.USERPROFILE ?? os.homedir();

  // 1. Sanitize inherited env: strip CloudCLI internal keys, merge dialect env, scrub dialect vars.
  const cleanedEnv: Record<string, string | undefined> = {
    ...stripServerInternalEnv(baseEnv),
    ...(dialect.env ?? {}),
  };
  dialect.scrubEnvironment?.(cleanedEnv);

  const finalEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(cleanedEnv)) {
    if (typeof value === 'string') {
      finalEnv[key] = value;
    }
  }
  finalEnv[ACP_OWNER_PID_ENV] = String(process.pid);
  finalEnv[ACP_DIALECT_ENV] = dialect.id;

  // 2. Resolve binary path (dialect install dirs + PATH).
  const installDirs = dialect.installDirectories?.({ homeDir, env: finalEnv }) ?? [];
  const resolvedBinary = await resolveBinaryPath(dialect.command, finalEnv, installDirs);

  // 3. Determine CWD scope & spawn CWD.
  const normalizedCwd = normalizeProjectPath(input.cwd || process.cwd());
  let cwdScopeKey: string | null;
  let spawnCwd: string;

  switch (dialect.poolPolicy.cwdScope) {
    case 'shared-multi-cwd':
      cwdScopeKey = null;
      spawnCwd = homeDir || os.tmpdir();
      break;
    case 'per-cwd':
      cwdScopeKey = normalizedCwd;
      spawnCwd = normalizedCwd;
      break;
    case 'per-turn':
      cwdScopeKey = randomUUID();
      spawnCwd = normalizedCwd;
      break;
  }

  // 4. Build args, account key, config fingerprint paths & launchFingerprint.
  const args = dialect.buildArgs({
    cwd: normalizedCwd,
    additionalDirs: input.additionalDirs,
    permissionMode: input.permissionMode,
  });

  const accountKey = dialect.poolPolicy.resolveAccountKey?.({ homeDir, env: finalEnv }) ?? 'default';
  const configFingerprintPaths = dialect.poolPolicy.getConfigFingerprintPaths?.({
    homeDir,
    env: finalEnv,
    cwd: normalizedCwd,
  }) ?? [];
  const extraTokens = dialect.poolPolicy.getExtraFingerprintTokens?.({
    homeDir,
    env: finalEnv,
    cwd: normalizedCwd,
  }) ?? [];

  const launchFingerprint = await computeLaunchFingerprint({
    resolvedBinary,
    args,
    env: finalEnv,
    configFingerprintPaths,
    extraTokens,
  });

  const poolKey = computeAcpPoolKey({
    dialectId: dialect.id,
    accountKey,
    launchFingerprint,
    cwdScopeKey,
  });

  return {
    poolKey,
    dialectId: dialect.id,
    accountKey,
    launchFingerprint,
    cwdScopeKey,
    command: dialect.command,
    resolvedBinary,
    args,
    spawnCwd,
    env: finalEnv,
    configFingerprintPaths,
    idleTtlMs: dialect.poolPolicy.idleTtlMs ?? input.defaultIdleTtlMs ?? DEFAULT_IDLE_TTL_MS,
    maxSessionsPerServer: dialect.poolPolicy.maxSessionsPerServer ?? DEFAULT_MAX_SESSIONS_PER_SERVER,
  };
}

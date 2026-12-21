import { createHash } from 'node:crypto';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import spawn from 'cross-spawn';

import { opencodeRuntime } from '@/modules/providers/list/opencode/opencode-runtime.provider.js';
import type { NormalizedMessage, ProviderCapabilities } from '@/shared/types.js';
import { createNormalizedMessage, readObjectRecord, readOptionalString } from '@/shared/utils.js';

import type { AcpAgentError } from '../transport/acp-errors.js';

import {
  createSuffixVariantCodec,
  type AcpClassifiedError,
  type AcpDialect,
  type AcpDialectNotificationResult,
  type AcpToolCallUpdate,
} from './acp-dialect.js';

const OPENCODE_CONFIG_FILES = ['config.json', 'opencode.json', 'opencode.jsonc'];
const OPENCODE_DIR_CONFIG_FILES = ['opencode.json', 'opencode.jsonc'];
const OPENCODE_ACP_PROBE_TIMEOUT_MS = 3_000;
const OPENCODE_MIN_ACP_VERSION = '1.1.8';

export const OPENCODE_ACP_CAPABILITIES: Omit<ProviderCapabilities, 'provider'> = {
  permissionModes: ['default', 'acceptEdits', 'bypassPermissions', 'plan'],
  defaultPermissionMode: 'default',
  supportsImages: true,
  supportsFiles: true,
  supportsAbort: true,
  supportsPermissionRequests: true,
  supportsTokenUsage: true,
  supportsEffort: true,
  effortLevels: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'thinking'],
  supportsMessageEditing: false,
  supportsSessionForking: false,
  supportsSideQuestions: true,
  supportsSteering: false,
  supportsSendingOverBackgroundWork: false,
  supportsContextClearing: false,
};

function resolveXdgPath(
  env: NodeJS.ProcessEnv,
  homeDir: string,
  envKey: string,
  ...fallback: string[]
): string {
  const value = readOptionalString(env[envKey]);
  return value ? path.resolve(value) : path.join(homeDir, ...fallback);
}

function compareSemverTuple(left: string, right: string): number {
  const parse = (raw: string): [number, number, number] | null => {
    const match = /(\d+)\.(\d+)\.(\d+)/.exec(raw);
    if (!match) {
      return null;
    }
    return [Number(match[1]), Number(match[2]), Number(match[3])];
  };
  const a = parse(left);
  const b = parse(right);
  if (!a || !b) {
    return 0;
  }
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) {
      return a[i] - b[i];
    }
  }
  return 0;
}

/**
 * Probes whether an `opencode` binary exposes the `acp` subcommand.
 */
export function probeOpenCodeAcpSupportSync(binaryPath: string): boolean {
  if (!binaryPath) {
    return false;
  }
  try {
    const result = spawn.sync(binaryPath, ['acp', '--help'], {
      stdio: 'ignore',
      timeout: OPENCODE_ACP_PROBE_TIMEOUT_MS,
      windowsHide: true,
    });
    return !result.error && result.status === 0;
  } catch {
    return false;
  }
}

function resolveOpenCodeBinarySync(env: NodeJS.ProcessEnv, homeDir: string): string | null {
  const extraDirs = [path.join(homeDir, '.opencode', 'bin')];
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
  const rawPath = env[pathKey] ?? '';
  const searchDirs = [...extraDirs, ...rawPath.split(path.delimiter).filter(Boolean)];
  const names = process.platform === 'win32'
    ? ['opencode.exe', 'opencode.cmd', 'opencode.bat', 'opencode']
    : ['opencode'];

  for (const dir of searchDirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        if (fsSync.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        // Keep scanning.
      }
    }
  }
  return null;
}

let cachedOpenCodeSyncProbe: { binaryPath: string; mtimeMs: number; supported: boolean } | null = null;

/** Resets the synchronous OpenCode ACP probe cache (for tests). */
export function resetOpenCodeAcpProbeCache(): void {
  cachedOpenCodeSyncProbe = null;
}

/**
 * Synchronously resolves whether OpenCode ACP transport is currently active
 * (respecting `CODEY_OPENCODE_TRANSPORT=legacy|acp|auto`).
 */
export function isOpenCodeAcpTransportEnabledSync(env: NodeJS.ProcessEnv = process.env): boolean {
  const override = env.CODEY_OPENCODE_TRANSPORT?.trim().toLowerCase();
  if (override === 'legacy') {
    return false;
  }
  if (override === 'acp') {
    return true;
  }

  const homeDir = env.HOME || env.USERPROFILE || os.homedir();
  const binaryPath = resolveOpenCodeBinarySync(env, homeDir);
  if (!binaryPath) {
    return false;
  }

  let mtimeMs = -1;
  try {
    mtimeMs = Math.trunc(fsSync.statSync(binaryPath).mtimeMs);
  } catch {
    return false;
  }

  if (
    cachedOpenCodeSyncProbe
    && cachedOpenCodeSyncProbe.binaryPath === binaryPath
    && cachedOpenCodeSyncProbe.mtimeMs === mtimeMs
  ) {
    return cachedOpenCodeSyncProbe.supported;
  }

  const supported = probeOpenCodeAcpSupportSync(binaryPath);
  cachedOpenCodeSyncProbe = { binaryPath, mtimeMs, supported };
  return supported;
}

function normalizeOpenCodeToolUpdate(update: AcpToolCallUpdate): AcpToolCallUpdate {
  const rawOutput = readObjectRecord(update.rawOutput);
  const metadata = readObjectRecord(rawOutput?.metadata);
  if (!metadata) {
    return {
      ...update,
      diffNullOldTextIsNewFile: true,
    };
  }

  const normalizedOutput: Record<string, unknown> = { ...rawOutput };
  if (typeof metadata.output === 'string' && typeof normalizedOutput.stdout !== 'string') {
    normalizedOutput.stdout = metadata.output;
  }
  if (typeof metadata.exit === 'number' && typeof normalizedOutput.exitCode !== 'number') {
    normalizedOutput.exitCode = metadata.exit;
  }

  return {
    ...update,
    rawOutput: normalizedOutput,
    diffNullOldTextIsNewFile: true,
  };
}

function handleOpenCodeNotification(
  method: string,
  params: unknown,
): AcpDialectNotificationResult | undefined {
  const record = readObjectRecord(params);
  const update = readObjectRecord(record?.update);
  const sessionId = readOptionalString(record?.sessionId) ?? null;
  const meta = readObjectRecord(update?._meta) ?? readObjectRecord(record?._meta);

  const compaction = readObjectRecord(meta?.['opencode/compaction'])
    ?? (method === 'opencode/compaction' ? record : null);
  const retry = readObjectRecord(meta?.['opencode/retry'])
    ?? (method === 'opencode/retry' ? record : null);

  const messages: NormalizedMessage[] = [];

  if (compaction) {
    const phase = readOptionalString(compaction.status)
      ?? readOptionalString(compaction.phase)
      ?? 'compacted';
    const summary = readOptionalString(compaction.summary)
      ?? readOptionalString(compaction.message)
      ?? (phase === 'started' || phase === 'compacting'
        ? 'Compacting conversation context...'
        : 'Conversation context compacted.');
    messages.push(
      createNormalizedMessage({
        kind: 'status',
        provider: 'opencode',
        sessionId,
        status: 'compaction',
        summary,
        content: summary,
        compaction: {
          status: phase,
          ...(typeof compaction.tokensBefore === 'number' ? { tokensBefore: compaction.tokensBefore } : {}),
          ...(typeof compaction.tokensAfter === 'number' ? { tokensAfter: compaction.tokensAfter } : {}),
        },
      }),
    );
  }

  if (retry) {
    const attempt = typeof retry.attempt === 'number' ? retry.attempt : undefined;
    const maxAttempts = typeof retry.maxAttempts === 'number' ? retry.maxAttempts : undefined;
    const delayMs = typeof retry.delayMs === 'number'
      ? retry.delayMs
      : typeof retry.nextRetryMs === 'number'
        ? retry.nextRetryMs
        : undefined;
    const reason = readOptionalString(retry.message) ?? readOptionalString(retry.reason);
    const attemptLabel = attempt !== undefined
      ? (maxAttempts !== undefined ? ` (${attempt}/${maxAttempts})` : ` (attempt ${attempt})`)
      : '';
    const text = reason
      ? `Retrying${attemptLabel}: ${reason}`
      : `Retrying request${attemptLabel}...`;
    messages.push(
      createNormalizedMessage({
        kind: 'status',
        provider: 'opencode',
        sessionId,
        status: 'retrying',
        summary: text,
        content: text,
        ...(attempt !== undefined ? { attempt } : {}),
        ...(delayMs !== undefined ? { retryAfterMs: delayMs } : {}),
      }),
    );
  }

  return messages.length > 0 ? { messages } : undefined;
}

function classifyOpenCodeError(error: AcpAgentError): AcpClassifiedError | undefined {
  const data = readObjectRecord(error.data);
  const errorKind = (
    readOptionalString(data?.type)
    ?? readOptionalString(data?.name)
    ?? readOptionalString(data?.code)
    ?? ''
  ).toLowerCase();
  const messageLower = error.message.toLowerCase();

  if (errorKind === 'provider.quota' || /quota\s*exceeded|insufficient_quota/i.test(error.message)) {
    return {
      kind: 'quota',
      message: error.message,
    };
  }

  if (
    errorKind === 'provider.rate-limit'
    || error.code === 429
    || /rate[\s_-]*limit|too many requests/i.test(messageLower)
  ) {
    const retryAfterMs = typeof data?.retryAfterMs === 'number'
      ? data.retryAfterMs
      : typeof data?.retryAfter === 'number'
        ? data.retryAfter * 1000
        : undefined;
    const resetsAt = readOptionalString(data?.resetsAt) ?? readOptionalString(data?.resetAt);
    return {
      kind: 'rate_limit',
      message: error.message,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      ...(resetsAt ? { resetsAt } : {}),
    };
  }

  if (
    error.code === -32602
    && /(different|other|mismatch|outside).*(folder|directory|workspace|cwd)|session belongs to/i.test(messageLower)
  ) {
    return {
      kind: 'session_in_other_folder',
      message: error.message,
    };
  }

  if (
    error.code === 401
    || error.code === -32000
    || /unauthori[sz]ed|authentication|invalid api key|not authenticated/i.test(messageLower)
  ) {
    return {
      kind: 'auth_required',
      message: error.message,
    };
  }

  return undefined;
}

/**
 * OpenCode ACP v1 dialect using a shared multi-workspace server pool with
 * automatic probe and legacy `@opencode-ai/sdk` fallback.
 */
export const OPENCODE_ACP_DIALECT: AcpDialect = {
  id: 'opencode',
  displayName: 'OpenCode',
  source: 'builtin',
  command: 'opencode',
  installDirectories: ({ homeDir }) => [path.join(homeDir, '.opencode', 'bin')],
  minimumAcpVersion: OPENCODE_MIN_ACP_VERSION,
  buildArgs: () => ['acp'],
  env: { OPENCODE_CLIENT: 'acp' },
  poolPolicy: {
    cwdScope: 'shared-multi-cwd',
    idleTtlMs: 60_000,
    resolveAccountKey: ({ homeDir, env }) => {
      const configDir = readOptionalString(env.OPENCODE_CONFIG_DIR)
        ? path.resolve(env.OPENCODE_CONFIG_DIR!.trim())
        : path.join(resolveXdgPath(env, homeDir, 'XDG_CONFIG_HOME', '.config'), 'opencode');
      const dataDir = path.join(resolveXdgPath(env, homeDir, 'XDG_DATA_HOME', '.local', 'share'), 'opencode');
      return `${configDir}|${dataDir}`;
    },
    getConfigFingerprintPaths: ({ homeDir, env, cwd }) => {
      const globalConfigDir = path.join(resolveXdgPath(env, homeDir, 'XDG_CONFIG_HOME', '.config'), 'opencode');
      const dataDir = path.join(resolveXdgPath(env, homeDir, 'XDG_DATA_HOME', '.local', 'share'), 'opencode');
      const paths = OPENCODE_CONFIG_FILES.map((fileName) => path.join(globalConfigDir, fileName));

      const extraConfigDir = readOptionalString(env.OPENCODE_CONFIG_DIR);
      if (extraConfigDir) {
        paths.push(...OPENCODE_DIR_CONFIG_FILES.map((fileName) => path.join(path.resolve(extraConfigDir), fileName)));
      }

      const customConfigPath = readOptionalString(env.OPENCODE_CONFIG);
      if (customConfigPath) {
        paths.push(path.resolve(customConfigPath));
      }

      paths.push(path.join(dataDir, 'auth.json'));
      if (cwd) {
        paths.push(path.join(cwd, 'opencode.json'), path.join(cwd, 'opencode.jsonc'));
      }
      return paths;
    },
    getExtraFingerprintTokens: ({ env }) => {
      const inlineConfig = readOptionalString(env.OPENCODE_CONFIG_CONTENT);
      if (!inlineConfig) {
        return [];
      }
      const digest = createHash('sha256').update(inlineConfig).digest('hex');
      return [`opencode-config-content:${digest}`];
    },
  },
  clientCapabilities: {
    elicitationForm: true,
    meta: { 'opencode/childSession': true },
  },
  capabilities: OPENCODE_ACP_CAPABILITIES,
  permissionMapping: {
    interactionModes: {
      default: 'build',
      plan: 'plan',
    },
  },
  modelVariantCodec: createSuffixVariantCodec({
    separators: ['#', ':'],
    levels: OPENCODE_ACP_CAPABILITIES.effortLevels,
  }),
  historyMode: 'native',
  normalizeToolUpdate: normalizeOpenCodeToolUpdate,
  handleNotification: handleOpenCodeNotification,
  classifyError: classifyOpenCodeError,
  fallback: {
    transportOverrideEnv: 'CODEY_OPENCODE_TRANSPORT',
    probeAcpSupport: async ({ binaryPath, version }) => {
      if (version && compareSemverTuple(version, OPENCODE_MIN_ACP_VERSION) < 0) {
        return false;
      }
      return probeOpenCodeAcpSupportSync(binaryPath);
    },
    legacyRuntime: opencodeRuntime,
    legacyCapabilities: OPENCODE_ACP_CAPABILITIES,
  },
};

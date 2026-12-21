import { createHash } from 'node:crypto';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { LLMProvider } from '@/shared/types.js';
import { readObjectRecord, readOptionalString } from '@/shared/utils.js';

import {
  ACP_PROVIDER_ID_PATTERN,
  CUSTOM_ACP_AGENT_ID_PATTERN,
  DEFAULT_ACP_CAPABILITIES,
  createSuffixVariantCodec,
  type AcpCwdScope,
  type AcpDialect,
} from './acp-dialect.js';

/** Maximum allowed size for `~/.codey/acp-agents.json` (256 KiB). */
export const MAX_ACP_AGENTS_CONFIG_BYTES = 256 * 1024;

const RESERVED_BUILTIN_PROVIDER_IDS = new Set([
  'claude',
  'codex',
  'cursor',
  'opencode',
  'antigravity',
  'gemini',
  'copilot',
  'kiro',
  'acp',
]);

const VALID_CWD_SCOPES = new Set<AcpCwdScope>(['shared-multi-cwd', 'per-cwd', 'per-turn']);

/** Rejects shell metacharacters and control characters in `command`. */
const SHELL_METACHAR_PATTERN = /[;&|`$<>()\n\r\u0000]/;

export type LoadedCustomAcpDialect = {
  dialect: AcpDialect;
  fingerprint: string;
};

export type LoadCustomAcpDialectsResult = {
  dialects: LoadedCustomAcpDialect[];
  warnings: string[];
  configPath: string;
};

export type CustomAcpAgentsLoadOptions = {
  configPath?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
};

/**
 * Resolves the active path to the user custom ACP agents config file,
 * honoring `CODEY_ACP_AGENTS_CONFIG` when set.
 */
export function resolveCustomAcpAgentsConfigPath(
  options: CustomAcpAgentsLoadOptions = {},
): string {
  if (options.configPath?.trim()) {
    return path.resolve(options.configPath.trim());
  }
  const env = options.env ?? process.env;
  const override = readOptionalString(env.CODEY_ACP_AGENTS_CONFIG);
  if (override) {
    return path.resolve(override);
  }
  const homeDir = options.homeDir || env.HOME || env.USERPROFILE || os.homedir();
  return path.join(homeDir, '.codey', 'acp-agents.json');
}

function capitalizeId(baseId: string): string {
  return baseId
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join(' ');
}

function fingerprintEntry(canonical: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/**
 * Parses and validates the JSON contents of `~/.codey/acp-agents.json`.
 * Malformed entries produce warnings and are skipped without throwing.
 */
export function parseCustomAcpAgentsConfig(rawText: string): {
  dialects: LoadedCustomAcpDialect[];
  warnings: string[];
} {
  const warnings: string[] = [];
  const dialects: LoadedCustomAcpDialect[] = [];

  if (Buffer.byteLength(rawText, 'utf8') > MAX_ACP_AGENTS_CONFIG_BYTES) {
    warnings.push(
      `Custom ACP agents config exceeds maximum allowed size (${MAX_ACP_AGENTS_CONFIG_BYTES} bytes).`,
    );
    return { dialects, warnings };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    warnings.push(
      `Failed to parse custom ACP agents config JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
    return { dialects, warnings };
  }

  const root = readObjectRecord(parsed);
  if (!root) {
    warnings.push('Custom ACP agents config root must be a JSON object.');
    return { dialects, warnings };
  }

  if (root.version !== undefined && root.version !== 1) {
    warnings.push(`Unsupported custom ACP agents config version: ${String(root.version)}.`);
    return { dialects, warnings };
  }

  if (!Array.isArray(root.agents)) {
    warnings.push('Custom ACP agents config must contain an "agents" array.');
    return { dialects, warnings };
  }

  const seenIds = new Set<string>();

  for (let index = 0; index < root.agents.length; index += 1) {
    const entry = readObjectRecord(root.agents[index]);
    if (!entry) {
      warnings.push(`agents[${index}]: entry must be an object.`);
      continue;
    }

    if (entry.enabled === false) {
      continue;
    }

    const rawId = typeof entry.id === 'string' ? entry.id.trim() : '';
    if (!rawId) {
      warnings.push(`agents[${index}]: missing non-empty "id".`);
      continue;
    }

    const baseId = rawId.startsWith('acp-') ? rawId.slice(4) : rawId;
    if (RESERVED_BUILTIN_PROVIDER_IDS.has(rawId) || RESERVED_BUILTIN_PROVIDER_IDS.has(baseId)) {
      warnings.push(`agents[${index}]: id "${rawId}" conflicts with a reserved built-in provider.`);
      continue;
    }
    if (!CUSTOM_ACP_AGENT_ID_PATTERN.test(baseId)) {
      warnings.push(
        `agents[${index}]: id "${rawId}" must match ${CUSTOM_ACP_AGENT_ID_PATTERN.source}.`,
      );
      continue;
    }

    const registeredId = `acp-${baseId}` as LLMProvider;
    if (!ACP_PROVIDER_ID_PATTERN.test(registeredId)) {
      warnings.push(`agents[${index}]: normalized id "${registeredId}" is invalid.`);
      continue;
    }
    if (seenIds.has(registeredId)) {
      warnings.push(`agents[${index}]: duplicate custom agent id "${registeredId}".`);
      continue;
    }

    const command = typeof entry.command === 'string' ? entry.command.trim() : '';
    if (!command || SHELL_METACHAR_PATTERN.test(command)) {
      warnings.push(
        `agents[${index}] (${registeredId}): "command" must be a non-empty binary path without shell metacharacters.`,
      );
      continue;
    }

    let args: string[] = [];
    if (entry.args !== undefined) {
      if (!Array.isArray(entry.args) || !entry.args.every((item) => typeof item === 'string')) {
        warnings.push(`agents[${index}] (${registeredId}): "args" must be an array of strings.`);
        continue;
      }
      args = [...entry.args];
    }

    let cwdScope: AcpCwdScope = 'shared-multi-cwd';
    if (entry.cwdScope !== undefined) {
      if (typeof entry.cwdScope !== 'string' || !VALID_CWD_SCOPES.has(entry.cwdScope as AcpCwdScope)) {
        warnings.push(
          `agents[${index}] (${registeredId}): "cwdScope" must be one of shared-multi-cwd, per-cwd, per-turn.`,
        );
        continue;
      }
      cwdScope = entry.cwdScope as AcpCwdScope;
    }

    let idleTtlMs = 60_000;
    if (entry.idleTtlMs !== undefined) {
      if (typeof entry.idleTtlMs !== 'number' || !Number.isFinite(entry.idleTtlMs) || entry.idleTtlMs < 1_000) {
        warnings.push(`agents[${index}] (${registeredId}): "idleTtlMs" must be a number >= 1000.`);
        continue;
      }
      idleTtlMs = Math.floor(entry.idleTtlMs);
    }

    let envRecord: Record<string, string> | undefined;
    if (entry.env !== undefined) {
      const rawEnv = readObjectRecord(entry.env);
      if (!rawEnv || !Object.values(rawEnv).every((value) => typeof value === 'string')) {
        warnings.push(`agents[${index}] (${registeredId}): "env" must be an object mapping strings to strings.`);
        continue;
      }
      envRecord = Object.fromEntries(
        Object.entries(rawEnv).sort(([a], [b]) => a.localeCompare(b)),
      ) as Record<string, string>;
    }

    let variantSeparators: string[] | undefined;
    if (entry.modelVariantSeparators !== undefined) {
      if (
        !Array.isArray(entry.modelVariantSeparators)
        || !entry.modelVariantSeparators.every((item) => typeof item === 'string' && item.length > 0)
      ) {
        warnings.push(
          `agents[${index}] (${registeredId}): "modelVariantSeparators" must be an array of non-empty strings.`,
        );
        continue;
      }
      variantSeparators = [...entry.modelVariantSeparators];
    }

    const displayName = readOptionalString(entry.displayName) ?? capitalizeId(baseId);
    const defaultModel = readOptionalString(entry.defaultModel);
    const enableHostFs = entry.enableHostFs === true;
    const enableHostTerminal = entry.enableHostTerminal === true;
    const dropsPromptImages = entry.dropsPromptImages === true;

    const dialect: AcpDialect = {
      id: registeredId,
      displayName,
      source: 'custom',
      command,
      buildArgs: () => [...args],
      ...(envRecord && Object.keys(envRecord).length > 0 ? { env: envRecord } : {}),
      poolPolicy: {
        cwdScope,
        idleTtlMs,
        resolveAccountKey: ({ homeDir }) => homeDir,
      },
      clientCapabilities: {
        elicitationForm: true,
        enableHostFs,
        enableHostTerminal,
      },
      capabilities: {
        ...DEFAULT_ACP_CAPABILITIES,
        permissionModes: [...DEFAULT_ACP_CAPABILITIES.permissionModes],
        effortLevels: [...DEFAULT_ACP_CAPABILITIES.effortLevels],
      },
      ...(defaultModel
        ? {
          predefinedModels: {
            OPTIONS: [{ value: defaultModel, label: defaultModel }],
            DEFAULT: defaultModel,
          },
        }
        : {}),
      ...(variantSeparators && variantSeparators.length > 0
        ? { modelVariantCodec: createSuffixVariantCodec({ separators: variantSeparators }) }
        : {}),
      ...(dropsPromptImages ? { dropsPromptImages: true } : {}),
      historyMode: 'codey-jsonl',
    };

    const fingerprint = fingerprintEntry({
      id: registeredId,
      displayName,
      command,
      args,
      cwdScope,
      idleTtlMs,
      env: envRecord ?? {},
      enableHostFs,
      enableHostTerminal,
      modelVariantSeparators: variantSeparators ?? [],
      defaultModel: defaultModel ?? null,
      dropsPromptImages,
    });

    seenIds.add(registeredId);
    dialects.push({ dialect, fingerprint });
  }

  return { dialects, warnings };
}

/**
 * Loads user-defined ACP dialects from `~/.codey/acp-agents.json` (or
 * `CODEY_ACP_AGENTS_CONFIG`). Missing or malformed files never throw.
 */
export function loadCustomAcpDialects(
  options: CustomAcpAgentsLoadOptions = {},
): LoadCustomAcpDialectsResult {
  const configPath = resolveCustomAcpAgentsConfigPath(options);

  let stats: fsSync.Stats;
  try {
    stats = fsSync.statSync(configPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      return { dialects: [], warnings: [], configPath };
    }
    return {
      dialects: [],
      warnings: [
        `Could not stat custom ACP agents config at "${configPath}": ${error instanceof Error ? error.message : String(error)}`,
      ],
      configPath,
    };
  }

  if (!stats.isFile()) {
    return {
      dialects: [],
      warnings: [`Custom ACP agents config path "${configPath}" is not a regular file.`],
      configPath,
    };
  }

  if (stats.size > MAX_ACP_AGENTS_CONFIG_BYTES) {
    return {
      dialects: [],
      warnings: [
        `Custom ACP agents config at "${configPath}" exceeds ${MAX_ACP_AGENTS_CONFIG_BYTES} bytes (${stats.size} bytes).`,
      ],
      configPath,
    };
  }

  let rawText: string;
  try {
    rawText = fsSync.readFileSync(configPath, 'utf8');
  } catch (error) {
    return {
      dialects: [],
      warnings: [
        `Could not read custom ACP agents config at "${configPath}": ${error instanceof Error ? error.message : String(error)}`,
      ],
      configPath,
    };
  }

  const parsed = parseCustomAcpAgentsConfig(rawText);
  return {
    dialects: parsed.dialects,
    warnings: parsed.warnings,
    configPath,
  };
}

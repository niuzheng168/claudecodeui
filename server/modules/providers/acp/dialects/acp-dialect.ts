import type { IProviderRuntime } from '@/shared/interfaces.js';
import type {
  LLMProvider,
  NormalizedMessage,
  ProviderCapabilities,
  ProviderModelOption,
  ProviderModelsDefinition,
  ProviderPermissionDecision,
  ProviderTokenUsage,
} from '@/shared/types.js';

import type {
  AcpAgentCapabilities,
  AcpClientCapabilities,
  AcpInitializeResult,
  AcpMcpServer,
  AcpPromptBlock,
  AcpPromptResult,
  AcpRawModelInfo,
  AcpSessionConfigOption,
  AcpSessionConfigOptionValue,
  AcpSessionModeInfo,
  AcpSessionOpenResult,
} from '../transport/acp-client.js';
import type { AcpAgentError } from '../transport/acp-errors.js';

export type {
  AcpAgentCapabilities,
  AcpClientCapabilities,
  AcpInitializeResult,
  AcpMcpServer,
  AcpPromptBlock,
  AcpPromptResult,
  AcpRawModelInfo,
  AcpSessionConfigOption,
  AcpSessionConfigOptionValue,
  AcpSessionModeInfo,
  AcpSessionOpenResult,
};

/** Valid provider ID format shared with Portal and Node routes. */
export const ACP_PROVIDER_ID_PATTERN = /^[a-z][a-z0-9_-]{1,31}$/;

/** Valid unprefixed custom agent ID inside `~/.codey/acp-agents.json`. */
export const CUSTOM_ACP_AGENT_ID_PATTERN = /^[a-z][a-z0-9_-]{1,24}$/;

/**
 * Shared-pool process isolation policy for an ACP dialect:
 * - `shared-multi-cwd`: one process spawned in `$HOME`, shared across workspaces.
 * - `per-cwd`: one pooled process per normalized project directory.
 * - `per-turn`: pooling disabled; each turn spawns and tears down its own process.
 */
export type AcpCwdScope = 'shared-multi-cwd' | 'per-cwd' | 'per-turn';

/** Standard ACP diff block emitted inside tool call content or metadata. */
export type AcpToolDiff = {
  path?: string;
  oldText?: string | null;
  newText?: string;
};

/** Normalized mutable view of an ACP `tool_call` or `tool_call_update` payload. */
export type AcpToolCallUpdate = {
  sessionUpdate?: 'tool_call' | 'tool_call_update';
  toolCallId: string;
  title?: string;
  kind?: string;
  status?: 'pending' | 'in_progress' | 'completed' | 'failed' | string;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: Array<Record<string, unknown>>;
  locations?: Array<{ path: string; line?: number }>;
  diff?: AcpToolDiff;
  diffNullOldTextIsNewFile?: boolean;
  _meta?: Record<string, unknown>;
  [key: string]: unknown;
};

/** Structured question item surfaced as Codey's `AskUserQuestion` card. */
export type AcpQuestionItem = {
  question: string;
  header?: string;
  options: Array<{ label: string; description?: string; value?: string }>;
  multiSelect?: boolean;
  custom?: boolean;
  questionId?: string;
};

/** Action returned by `dialect.handleCustomRequest` for non-standard incoming RPCs. */
export type AcpCustomRequestAction =
  | {
    kind: 'ask_user_question';
    questions: AcpQuestionItem[];
    mapAnswer: (decision: ProviderPermissionDecision) => unknown;
  }
  | {
    kind: 'assistant_message_and_reply';
    text: string;
    reply: unknown;
  }
  | {
    kind: 'status_and_reply';
    status: string;
    reply: unknown;
  }
  | {
    kind: 'reply';
    reply: unknown;
  };

/** Output produced by `dialect.handleNotification` for custom extension notifications. */
export type AcpDialectNotificationResult = {
  messages?: NormalizedMessage[];
  usage?: Partial<ProviderTokenUsage>;
  model?: string;
  effort?: string;
  mode?: string;
};

/** Structured error classification produced by `dialect.classifyError`. */
export type AcpClassifiedError = {
  kind:
    | 'auth_required'
    | 'rate_limit'
    | 'quota'
    | 'session_lost'
    | 'session_in_other_folder'
    | 'retryable'
    | 'fatal';
  message?: string;
  retryAfterMs?: number;
  resetsAt?: string;
};

/** Codec folding/splitting flat wire model IDs (e.g. `model:high`) into Codey model + effort. */
export interface AcpModelVariantCodec {
  /** Collapse flat wire model variants into Codey `ProviderModelOption[]` with `effort`. */
  collapseOptions(rawModels: readonly AcpRawModelInfo[]): ProviderModelOption[];
  /** Split an agent-reported wire `modelId` into `{ model, effort }`. */
  splitWireModel(
    wireModelId: string,
    rawModels: readonly AcpRawModelInfo[],
  ): { model: string; effort?: string } | null;
  /** Resolve a user-selected `(model, effort)` back to a concrete wire `modelId`. */
  toWireModelId(
    model: string,
    effort: string | undefined,
    rawModels: readonly AcpRawModelInfo[],
  ): string | null;
}

export type AcpPoolPolicy = {
  cwdScope: AcpCwdScope;
  /** Idle TTL before an unused pooled server exits (ms). Defaults to 60_000. */
  idleTtlMs?: number;
  /** Maximum concurrent leases per shared server process. Defaults to 16. */
  maxSessionsPerServer?: number;
  /** Config/credential file paths hashed into `launchFingerprint` (stat mtime+size only). */
  getConfigFingerprintPaths?: (ctx: {
    homeDir: string;
    env: NodeJS.ProcessEnv;
    cwd: string;
  }) => string[];
  /** Optional extra non-secret fingerprint tokens (e.g. hash of inline config env var). */
  getExtraFingerprintTokens?: (ctx: {
    homeDir: string;
    env: NodeJS.ProcessEnv;
    cwd: string;
  }) => string[];
  /** Account/profile isolation key for pool separation. */
  resolveAccountKey?: (ctx: { homeDir: string; env: NodeJS.ProcessEnv }) => string;
};

export type AcpDialectClientCapabilities = {
  elicitationForm?: boolean;
  enableHostFs?: boolean;
  enableHostTerminal?: boolean;
  meta?: Record<string, unknown>;
};

export type AcpPermissionMapping = {
  /** Orthogonal permission config option (e.g. Copilot `allow_all`). */
  permissionConfig?: {
    category: string;
    id: string;
    values: Partial<Record<string, string>>;
  };
  /** ACP `session/set_mode` mode ID mapping (e.g. `default -> build`, `plan -> plan`). */
  interactionModes?: Partial<Record<string, string>>;
};

export type AcpFallbackConfig = {
  probeAcpSupport: (ctx: { binaryPath: string; version: string | null }) => Promise<boolean>;
  legacyRuntime: IProviderRuntime;
  legacyCapabilities: Omit<ProviderCapabilities, 'provider'>;
  /** Environment variable override such as `CODEY_OPENCODE_TRANSPORT=legacy|acp|auto`. */
  transportOverrideEnv?: string;
};

/**
 * Declarative + lightweight-hook adapter specification for one ACP v1 CLI agent.
 */
export interface AcpDialect {
  /** Unique provider identifier, e.g. `opencode`, `cursor`, `gemini`, `copilot`, `kiro`, `acp-goose`. */
  readonly id: LLMProvider;
  /** Human-readable name shown in UI, notifications and logs. */
  readonly displayName: string;
  /** Distinguishes built-in dialects from `~/.codey/acp-agents.json` entries. */
  readonly source: 'builtin' | 'custom';

  // ---- 1. Launch & discovery ----
  readonly command: string;
  readonly installDirectories?: (ctx: { homeDir: string; env: NodeJS.ProcessEnv }) => string[];
  /** Minimum CLI version supporting ACP; falls back to `fallback.legacyRuntime` when older. */
  readonly minimumAcpVersion?: string;
  buildArgs(ctx: {
    cwd: string;
    additionalDirs?: string[];
    permissionMode?: string;
  }): string[];
  /** Fixed environment variables injected into the spawned ACP child. */
  readonly env?: Readonly<Record<string, string>>;
  /** Removes inherited environment variables that could pollute behavior; returns removed keys. */
  scrubEnvironment?: (env: Record<string, string | undefined>) => string[];

  // ---- 2. Shared server pool policy ----
  readonly poolPolicy: AcpPoolPolicy;

  // ---- 3. Protocol capabilities & auth ----
  readonly clientCapabilities?: AcpDialectClientCapabilities;
  /** Returns a non-interactive auth method ID (never triggers browser OAuth). */
  selectAuthMethod?: (ctx: {
    advertised: readonly string[];
    env: Readonly<Record<string, string | undefined>>;
  }) => string | undefined;
  readonly authenticateBeforeSession?: boolean;

  // ---- 4. Codey capability matrix & permission mapping ----
  readonly capabilities: Omit<ProviderCapabilities, 'provider'>;
  readonly permissionMapping?: AcpPermissionMapping;

  // ---- 5. Models & effort variants ----
  readonly predefinedModels?: ProviderModelsDefinition;
  readonly modelVariantCodec?: AcpModelVariantCodec;
  readonly modelIdAliases?: Readonly<Record<string, string>>;
  readonly effortConfigId?: string;
  readonly effortValueAliases?: Readonly<Record<string, string>>;

  // ---- 6. History & event hooks ----
  readonly historyMode: 'native' | 'codey-jsonl';
  /** Some agents silently ignore ACP image blocks even when advertised; fall back to text tags. */
  readonly dropsPromptImages?: boolean;
  /** Normalize `tool_call` / `tool_call_update` before Codey conversion. */
  normalizeToolUpdate?: (update: AcpToolCallUpdate) => AcpToolCallUpdate;
  /** Intercept custom incoming RPC requests (e.g. `cursor/ask_question`, `elicitation/create`). */
  handleCustomRequest?: (
    method: string,
    params: unknown,
  ) => AcpCustomRequestAction | undefined;
  /** Intercept extension notifications (e.g. OpenCode compaction/retry, Kiro contextUsage). */
  handleNotification?: (
    method: string,
    params: unknown,
    now: number,
  ) => AcpDialectNotificationResult | undefined;
  /** Classify remote agent errors (auth, rate limit, lost session, cross-folder). */
  classifyError?: (error: AcpAgentError) => AcpClassifiedError | undefined;
  /** Extract OAuth URLs or diagnostics from non-JSON stdout banner lines. */
  parseBannerLine?: (line: string) => { authUrl?: string; diagnostic?: string } | undefined;

  // ---- 7. Graceful legacy fallback ----
  readonly fallback?: AcpFallbackConfig;
}

/** Sensible default capability set for standard ACP v1 CLI dialects. */
export const DEFAULT_ACP_CAPABILITIES: Omit<ProviderCapabilities, 'provider'> = {
  permissionModes: ['default', 'acceptEdits', 'bypassPermissions', 'plan'],
  defaultPermissionMode: 'default',
  supportsImages: true,
  supportsFiles: true,
  supportsAbort: true,
  supportsPermissionRequests: true,
  supportsTokenUsage: true,
  supportsEffort: true,
  effortLevels: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  supportsMessageEditing: false,
  supportsSessionForking: false,
  supportsSideQuestions: false,
  supportsSteering: false,
  supportsSendingOverBackgroundWork: false,
  supportsContextClearing: false,
};

export const DEFAULT_VARIANT_SEPARATORS = [':', '#'] as const;
export const DEFAULT_VARIANT_LEVELS = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

/**
 * Generic suffix-variant codec folding flat wire model IDs such as
 * `claude-sonnet-5:low` / `claude-sonnet-5:high` or `model#medium` into
 * single Codey `ProviderModelOption` entries with ordered `effort.values`.
 */
export function createSuffixVariantCodec(options: {
  separators?: readonly string[];
  levels?: readonly string[];
} = {}): AcpModelVariantCodec {
  const separators = options.separators?.length ? options.separators : DEFAULT_VARIANT_SEPARATORS;
  const levels = options.levels?.length ? options.levels : DEFAULT_VARIANT_LEVELS;
  const levelRank = new Map<string, number>();
  levels.forEach((level, idx) => levelRank.set(level.toLowerCase(), idx));

  const parseSuffix = (
    modelId: string,
  ): { family: string; separator: string; level: string } | null => {
    for (const separator of separators) {
      const idx = modelId.lastIndexOf(separator);
      if (idx <= 0 || idx >= modelId.length - separator.length) {
        continue;
      }
      const suffix = modelId.slice(idx + separator.length).toLowerCase();
      if (levelRank.has(suffix)) {
        return {
          family: modelId.slice(0, idx),
          separator,
          level: suffix,
        };
      }
    }
    return null;
  };

  const stripVariantLabel = (rawLabel: string, level: string): string => {
    const escapedLevel = level.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return rawLabel
      .replace(new RegExp(`\\s*\\(${escapedLevel}\\)\\s*$`, 'i'), '')
      .replace(new RegExp(`[:#]${escapedLevel}\\s*$`, 'i'), '')
      .trim() || rawLabel;
  };

  type FamilyGroup = {
    family: string;
    baseEntry?: AcpRawModelInfo;
    variants: Array<{ raw: AcpRawModelInfo; level: string; separator: string }>;
  };

  const analyzeGroups = (rawModels: readonly AcpRawModelInfo[]): {
    collapsedFamilies: Map<string, FamilyGroup>;
    order: string[];
  } => {
    const rawIds = new Set(rawModels.map((m) => m.modelId));
    const groups = new Map<string, FamilyGroup>();
    const order: string[] = [];

    const ensureGroup = (family: string): FamilyGroup => {
      let group = groups.get(family);
      if (!group) {
        group = { family, variants: [] };
        groups.set(family, group);
        order.push(family);
      }
      return group;
    };

    for (const raw of rawModels) {
      const parsed = parseSuffix(raw.modelId);
      if (parsed) {
        const group = ensureGroup(parsed.family);
        group.variants.push({ raw, level: parsed.level, separator: parsed.separator });
      } else {
        const group = ensureGroup(raw.modelId);
        group.baseEntry = raw;
      }
    }

    const collapsedFamilies = new Map<string, FamilyGroup>();
    for (const [family, group] of groups) {
      const hasMultipleVariants = group.variants.length >= 2;
      const hasBaseAndVariant = group.variants.length >= 1 && rawIds.has(family);
      if (hasMultipleVariants || hasBaseAndVariant) {
        collapsedFamilies.set(family, group);
      }
    }

    return { collapsedFamilies, order };
  };

  return {
    collapseOptions(rawModels) {
      const { collapsedFamilies } = analyzeGroups(rawModels);
      const emittedFamilies = new Set<string>();
      const results: ProviderModelOption[] = [];

      for (const raw of rawModels) {
        const parsed = parseSuffix(raw.modelId);
        const family = parsed ? parsed.family : raw.modelId;
        const collapsed = collapsedFamilies.get(family);

        if (!collapsed) {
          results.push({
            value: raw.modelId,
            label: raw.name || raw.modelId,
            ...(raw.description ? { description: raw.description } : {}),
          });
          continue;
        }

        if (emittedFamilies.has(family)) {
          continue;
        }
        emittedFamilies.add(family);

        const sortedVariants = [...collapsed.variants].sort(
          (a, b) => (levelRank.get(a.level) ?? 999) - (levelRank.get(b.level) ?? 999),
        );
        const uniqueLevels: string[] = [];
        for (const variant of sortedVariants) {
          if (!uniqueLevels.includes(variant.level)) {
            uniqueLevels.push(variant.level);
          }
        }

        const primary = collapsed.baseEntry ?? sortedVariants[0].raw;
        const rawLabel = primary.name || family;
        const label = collapsed.baseEntry
          ? rawLabel
          : stripVariantLabel(rawLabel, sortedVariants[0].level);

        results.push({
          value: family,
          label,
          ...(primary.description ? { description: primary.description } : {}),
          effort: {
            ...(uniqueLevels.includes('medium') ? { default: 'medium' } : {}),
            values: uniqueLevels.map((value) => ({ value })),
          },
        });
      }

      return results;
    },

    splitWireModel(wireModelId, rawModels) {
      const { collapsedFamilies } = analyzeGroups(rawModels);
      const parsed = parseSuffix(wireModelId);
      if (parsed && collapsedFamilies.has(parsed.family)) {
        return { model: parsed.family, effort: parsed.level };
      }
      if (collapsedFamilies.has(wireModelId)) {
        return { model: wireModelId };
      }
      const exact = rawModels.find((m) => m.modelId === wireModelId);
      return exact ? { model: exact.modelId } : null;
    },

    toWireModelId(model, effort, rawModels) {
      const { collapsedFamilies } = analyzeGroups(rawModels);
      const group = collapsedFamilies.get(model);
      if (group) {
        if (effort && effort !== 'default') {
          const normalizedEffort = effort.toLowerCase();
          const match = group.variants.find((v) => v.level === normalizedEffort);
          if (match) {
            return match.raw.modelId;
          }
        }
        if (group.baseEntry) {
          return group.baseEntry.modelId;
        }
        const preferred = group.variants.find((v) => v.level === 'medium') ?? group.variants[0];
        return preferred?.raw.modelId ?? null;
      }

      const exact = rawModels.find((m) => m.modelId === model);
      return exact ? exact.modelId : null;
    },
  };
}

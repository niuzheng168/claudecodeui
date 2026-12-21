import {
  acpDialectRegistry,
  AcpDialectRegistry,
  BUILTIN_ACP_DIALECTS,
  type AcpDialectReloadResult,
  type AcpDialectSummary,
} from './dialects/acp-dialect.registry.js';
import {
  loadCustomAcpDialects,
  MAX_ACP_AGENTS_CONFIG_BYTES,
  parseCustomAcpAgentsConfig,
  resolveCustomAcpAgentsConfigPath,
  type CustomAcpAgentsLoadOptions,
  type LoadCustomAcpDialectsResult,
  type LoadedCustomAcpDialect,
} from './dialects/acp-custom-agents.js';
import {
  ACP_PROVIDER_ID_PATTERN,
  CUSTOM_ACP_AGENT_ID_PATTERN,
  DEFAULT_ACP_CAPABILITIES,
  DEFAULT_VARIANT_LEVELS,
  DEFAULT_VARIANT_SEPARATORS,
  createSuffixVariantCodec,
  type AcpClassifiedError,
  type AcpCustomRequestAction,
  type AcpCwdScope,
  type AcpDialect,
  type AcpDialectClientCapabilities,
  type AcpDialectNotificationResult,
  type AcpFallbackConfig,
  type AcpModelVariantCodec,
  type AcpPermissionMapping,
  type AcpPoolPolicy,
  type AcpQuestionItem,
  type AcpToolCallUpdate,
  type AcpToolDiff,
} from './dialects/acp-dialect.js';
import { COPILOT_ACP_DIALECT } from './dialects/copilot.js';
import {
  CURSOR_ACP_CAPABILITIES,
  CURSOR_ACP_DIALECT,
  CURSOR_LEGACY_CAPABILITIES,
  isCursorAcpTransportEnabledSync,
  probeCursorAcpSupportSync,
  resetCursorAcpProbeCache,
} from './dialects/cursor.js';
import { GEMINI_ACP_DIALECT } from './dialects/gemini.js';
import { KIRO_ACP_DIALECT } from './dialects/kiro.js';
import {
  isOpenCodeAcpTransportEnabledSync,
  OPENCODE_ACP_CAPABILITIES,
  OPENCODE_ACP_DIALECT,
  probeOpenCodeAcpSupportSync,
  resetOpenCodeAcpProbeCache,
} from './dialects/opencode.js';
import { reapOrphanedAcpServers } from './pool/acp-orphan-reaper.js';
import {
  AcpSharedServerPool,
  type AcpPoolServerStatus,
  type AcpSharedServerPoolOptions,
} from './pool/acp-shared-server-pool.js';
import {
  createAcpProvider,
  type CreateAcpProviderDependencies,
} from './runtime/acp-provider.factory.js';
import {
  AcpDynamicModelCatalogCache,
  AcpRuntimeProvider,
  type AcpRuntimeProviderOptions,
} from './runtime/acp-runtime.provider.js';
import { AcpTranscriptStore } from './runtime/acp-transcript-store.js';
import { AcpUsageStore } from './runtime/acp-usage-store.js';

/** Process-wide shared ACP server pool reused by all ACP-backed providers. */
export const acpSharedServerPool = new AcpSharedServerPool();

/** Process-wide JSONL transcript store for `codey-jsonl` and hybrid ACP providers. */
export const acpTranscriptStore = new AcpTranscriptStore();

/** Process-wide in-memory + JSONL token usage store for ACP providers. */
export const acpUsageStore = new AcpUsageStore(acpTranscriptStore);

/** Process-wide dynamic model catalog cache populated from ACP session opens. */
export const acpModelCatalogCache = new AcpDynamicModelCatalogCache();

export {
  ACP_PROVIDER_ID_PATTERN,
  CUSTOM_ACP_AGENT_ID_PATTERN,
  DEFAULT_ACP_CAPABILITIES,
  DEFAULT_VARIANT_LEVELS,
  DEFAULT_VARIANT_SEPARATORS,
  MAX_ACP_AGENTS_CONFIG_BYTES,
  BUILTIN_ACP_DIALECTS,
  OPENCODE_ACP_CAPABILITIES,
  OPENCODE_ACP_DIALECT,
  CURSOR_ACP_CAPABILITIES,
  CURSOR_LEGACY_CAPABILITIES,
  CURSOR_ACP_DIALECT,
  GEMINI_ACP_DIALECT,
  COPILOT_ACP_DIALECT,
  KIRO_ACP_DIALECT,
  AcpDialectRegistry,
  acpDialectRegistry,
  AcpSharedServerPool,
  AcpTranscriptStore,
  AcpUsageStore,
  AcpDynamicModelCatalogCache,
  AcpRuntimeProvider,
  createAcpProvider,
  createSuffixVariantCodec,
  isOpenCodeAcpTransportEnabledSync,
  probeOpenCodeAcpSupportSync,
  resetOpenCodeAcpProbeCache,
  isCursorAcpTransportEnabledSync,
  probeCursorAcpSupportSync,
  resetCursorAcpProbeCache,
  loadCustomAcpDialects,
  parseCustomAcpAgentsConfig,
  resolveCustomAcpAgentsConfigPath,
  reapOrphanedAcpServers,
};

export type {
  AcpClassifiedError,
  AcpCustomRequestAction,
  AcpCwdScope,
  AcpDialect,
  AcpDialectClientCapabilities,
  AcpDialectNotificationResult,
  AcpDialectReloadResult,
  AcpDialectSummary,
  AcpFallbackConfig,
  AcpModelVariantCodec,
  AcpPermissionMapping,
  AcpPoolPolicy,
  AcpPoolServerStatus,
  AcpQuestionItem,
  AcpRuntimeProviderOptions,
  AcpSharedServerPoolOptions,
  AcpToolCallUpdate,
  AcpToolDiff,
  CreateAcpProviderDependencies,
  CustomAcpAgentsLoadOptions,
  LoadCustomAcpDialectsResult,
  LoadedCustomAcpDialect,
};

import os from 'node:os';

import {
  acpDialectRegistry,
  acpModelCatalogCache,
  CURSOR_ACP_CAPABILITIES,
  CURSOR_LEGACY_CAPABILITIES,
  isCursorAcpTransportEnabledSync,
  isOpenCodeAcpTransportEnabledSync,
  OPENCODE_ACP_CAPABILITIES,
  OPENCODE_ACP_DIALECT,
} from '@/modules/providers/acp/index.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import {
  claudeCodeRefusesBypassPermissions,
  codeyClaudeGateway,
} from '@/modules/providers/services/codey-claude-gateway.service.js';
import { AppError } from '@/shared/index.js';
import type { LLMProvider, ProviderCapabilities } from '@/shared/types.js';

type NativeProviderId = 'antigravity' | 'claude' | 'codex' | 'copilot';

/**
 * Capability matrix for native (non-ACP) provider integrations:
 * - Claude, Codex, Antigravity, and Copilot keep their static SDK/daemon capability matrices.
 * - OpenCode, Cursor, Gemini, Kiro, and custom `acp-*` providers derive
 *   capabilities dynamically from their ACP dialect and active transport mode.
 */
const NATIVE_PROVIDER_CAPABILITIES: Record<NativeProviderId, ProviderCapabilities> = {
  antigravity: {
    provider: 'antigravity',
    permissionModes: ['default', 'acceptEdits', 'bypassPermissions', 'plan'],
    defaultPermissionMode: 'default',
    supportsImages: true,
    supportsFiles: true,
    supportsAbort: true,
    supportsPermissionRequests: true,
    supportsTokenUsage: true,
    supportsEffort: true,
    effortLevels: ['minimal', 'low', 'medium', 'high', 'extra_high'],
    supportsMessageEditing: false,
    supportsSessionForking: true,
    supportsSideQuestions: false,
    supportsSteering: false,
    supportsSendingOverBackgroundWork: false,
    supportsContextClearing: false,
  },
  claude: {
    provider: 'claude',
    permissionModes: ['default', 'auto', 'acceptEdits', 'bypassPermissions', 'plan'],
    defaultPermissionMode: 'default',
    supportsImages: true,
    supportsFiles: true,
    supportsAbort: true,
    supportsPermissionRequests: true,
    supportsTokenUsage: true,
    supportsEffort: true,
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode'],
    // `resumeSessionAt` re-runs a conversation truncated at a message, and
    // `forkSession` copies a transcript prefix into a new session file.
    supportsMessageEditing: true,
    supportsSessionForking: true,
    supportsSideQuestions: true,
    // Streaming input stays open for the whole run, and a user message written
    // to it with priority `next` joins the running turn.
    supportsSteering: true,
    // The session's resident process takes the next turn over the same input,
    // and the CLI keeps its background tasks across turns.
    supportsSendingOverBackgroundWork: true,
    supportsContextClearing: true,
  },
  codex: {
    provider: 'codex',
    permissionModes: ['default', 'acceptEdits', 'bypassPermissions', 'plan'],
    defaultPermissionMode: 'default',
    supportsImages: true,
    supportsFiles: true,
    supportsAbort: true,
    supportsPermissionRequests: false,
    supportsTokenUsage: true,
    supportsEffort: true,
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
    // Not from the Codex SDK, which only starts and resumes threads: both ride
    // the same CLI's `app-server` protocol, whose `thread/fork` copies a
    // thread up to a chosen turn. Editing is that fork plus a new prompt,
    // which is how Codex's own IDE clients do it.
    supportsMessageEditing: true,
    supportsSessionForking: true,
    supportsSideQuestions: true,
    supportsSteering: true,
    supportsSendingOverBackgroundWork: false,
    supportsContextClearing: false,
  },
  copilot: {
    provider: 'copilot',
    permissionModes: ['default', 'auto', 'acceptEdits', 'bypassPermissions', 'plan'],
    defaultPermissionMode: 'default',
    supportsImages: true,
    supportsFiles: true,
    supportsAbort: true,
    supportsPermissionRequests: true,
    supportsTokenUsage: true,
    supportsEffort: true,
    effortLevels: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
    // Copilot drops the end of a conversation in place, and forks it at any event.
    supportsMessageEditing: true,
    supportsSessionForking: true,
    supportsSideQuestions: true,
    // Its session stays open between turns, takes messages in the middle of
    // one, and keeps background commands and agents running across them.
    supportsSteering: true,
    supportsSendingOverBackgroundWork: true,
    supportsContextClearing: true,
  },
};

function mergeObservedEffortLevels(
  provider: LLMProvider,
  base: ProviderCapabilities,
): ProviderCapabilities {
  const dialect = acpDialectRegistry.get(provider);
  if (!dialect) {
    return base;
  }

  const homeDir = process.env.HOME || process.env.USERPROFILE || os.homedir();
  const accountKey = dialect.poolPolicy.resolveAccountKey?.({ homeDir, env: process.env }) ?? 'default';
  const observed = acpModelCatalogCache.get(provider, accountKey);
  if (!observed) {
    return base;
  }

  const merged = [...base.effortLevels];
  const seen = new Set(merged);
  for (const option of observed.OPTIONS) {
    for (const level of option.effort?.values ?? []) {
      if (level.value && !seen.has(level.value)) {
        seen.add(level.value);
        merged.push(level.value);
      }
    }
  }

  if (merged.length === base.effortLevels.length) {
    return base;
  }

  return {
    ...base,
    supportsEffort: merged.length > 0,
    effortLevels: merged,
  };
}

/**
 * Application service exposing the provider capability matrix. Used by the
 * Providers routes (the capabilities endpoints), Agent API, and the Providers
 * model service, which reads `effortLevels` to validate custom-model effort.
 */
export const providerCapabilitiesService = {
  getProviderCapabilities(provider: LLMProvider): ProviderCapabilities {
    if (provider === 'claude' || provider === 'codex' || provider === 'antigravity' || provider === 'copilot') {
      const value = NATIVE_PROVIDER_CAPABILITIES[provider];
      if (provider === 'codex' && process.platform === 'win32' && process.env.CODEY_CODEX_RUNTIME_TRANSPORT === 'stdio') {
        return { ...value, supportsPermissionRequests: true };
      }
      // Managed nodes run Codex with full access by default, and a Claude chat
      // left on `default` stalls on every tool call while nobody is watching.
      // Questions and plan approvals still reach the UI in this mode. Root
      // nodes keep `default`, because Claude Code refuses full access there.
      if (provider === 'claude' && codeyClaudeGateway.isManaged()
        && !claudeCodeRefusesBypassPermissions(process.env)) {
        return { ...value, defaultPermissionMode: 'bypassPermissions' };
      }
      // For the same reason; Copilot has no rule against it on root nodes.
      if (provider === 'copilot' && process.env.CODEY_MANAGED === 'true') {
        return { ...value, defaultPermissionMode: 'bypassPermissions' };
      }
      return value;
    }

    if (provider === 'opencode') {
      const raw = isOpenCodeAcpTransportEnabledSync()
        ? OPENCODE_ACP_CAPABILITIES
        : (OPENCODE_ACP_DIALECT.fallback?.legacyCapabilities ?? OPENCODE_ACP_CAPABILITIES);
      return mergeObservedEffortLevels('opencode', {
        provider: 'opencode',
        ...raw,
        permissionModes: [...raw.permissionModes],
        effortLevels: [...raw.effortLevels],
      });
    }

    if (provider === 'cursor') {
      const raw = isCursorAcpTransportEnabledSync()
        ? CURSOR_ACP_CAPABILITIES
        : CURSOR_LEGACY_CAPABILITIES;
      const base: ProviderCapabilities = {
        provider: 'cursor',
        ...raw,
        permissionModes: [...raw.permissionModes],
        effortLevels: [...raw.effortLevels],
      };
      return isCursorAcpTransportEnabledSync()
        ? mergeObservedEffortLevels('cursor', base)
        : base;
    }

    const dialect = acpDialectRegistry.get(provider);
    if (dialect) {
      return mergeObservedEffortLevels(provider, {
        provider: dialect.id,
        ...dialect.capabilities,
        permissionModes: [...dialect.capabilities.permissionModes],
        effortLevels: [...dialect.capabilities.effortLevels],
      });
    }

    throw new AppError(`Unsupported provider "${provider}".`, {
      code: 'UNSUPPORTED_PROVIDER',
      statusCode: 400,
    });
  },

  listAllProviderCapabilities(): ProviderCapabilities[] {
    return providerRegistry.listProviderIds().map((provider) =>
      this.getProviderCapabilities(provider));
  },
};

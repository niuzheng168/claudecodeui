import { setProviderDisplayNameResolver } from '@/modules/notifications/index.js';
import {
  acpDialectRegistry,
  acpModelCatalogCache,
  acpSharedServerPool,
  acpTranscriptStore,
  acpUsageStore,
  createAcpProvider,
  type AcpDialect,
  type AcpDialectReloadResult,
  type CustomAcpAgentsLoadOptions,
} from '@/modules/providers/acp/index.js';
import { AntigravityProvider } from '@/modules/providers/list/antigravity/antigravity.provider.js';
import { ClaudeProvider } from '@/modules/providers/list/claude/claude.provider.js';
import { CodexProvider } from '@/modules/providers/list/codex/codex.provider.js';
import { CopilotProvider } from '@/modules/providers/list/copilot/copilot.provider.js';
import { CursorProvider } from '@/modules/providers/list/cursor/cursor.provider.js';
import { OpenCodeProvider } from '@/modules/providers/list/opencode/opencode.provider.js';
import type { IProvider } from '@/shared/interfaces.js';
import type { CoreLLMProvider, LLMProvider } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

const CORE_PROVIDER_DISPLAY_NAMES: Readonly<Record<CoreLLMProvider, string>> = {
  claude: 'Claude',
  codex: 'Codex',
  cursor: 'Cursor',
  opencode: 'OpenCode',
  antigravity: 'Google Antigravity',
  copilot: 'GitHub Copilot',
};

const CORE_PROVIDER_IDS = new Set<string>(Object.keys(CORE_PROVIDER_DISPLAY_NAMES));

const providers = new Map<string, IProvider>([
  ['claude', new ClaudeProvider()],
  ['codex', new CodexProvider()],
  ['cursor', new CursorProvider()],
  ['opencode', new OpenCodeProvider()],
  ['antigravity', new AntigravityProvider()],
  ['copilot', new CopilotProvider()],
]);

function buildDialectProvider(dialect: AcpDialect): IProvider {
  return createAcpProvider(dialect, {
    pool: acpSharedServerPool,
    transcriptStore: acpTranscriptStore,
    usageStore: acpUsageStore,
    modelCatalogCache: acpModelCatalogCache,
  });
}

function registerNonCoreDialects(): void {
  for (const dialect of acpDialectRegistry.list()) {
    if (!CORE_PROVIDER_IDS.has(dialect.id)) {
      providers.set(dialect.id, buildDialectProvider(dialect));
    }
  }
}

registerNonCoreDialects();

function capitalizeProviderId(provider: string): string {
  const trimmed = provider.trim();
  if (!trimmed) {
    return 'Assistant';
  }
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

/**
 * Central registry for resolving concrete provider implementations by id.
 * Supports core providers, built-in ACP dialects (`gemini`, `kiro`),
 * and hot-reloadable custom ACP dialects (`acp-*`).
 */
export const providerRegistry = {
  listProviders(): IProvider[] {
    return [...providers.values()];
  },

  listProviderIds(): LLMProvider[] {
    return [...providers.keys()] as LLMProvider[];
  },

  hasProvider(provider: string): boolean {
    return providers.has(provider);
  },

  resolveProvider(provider: string): IProvider {
    const resolvedProvider = providers.get(provider);
    if (!resolvedProvider) {
      throw new AppError(`Unsupported provider "${provider}".`, {
        code: 'UNSUPPORTED_PROVIDER',
        statusCode: 400,
      });
    }

    return resolvedProvider;
  },

  getDisplayName(provider: string): string {
    if (provider in CORE_PROVIDER_DISPLAY_NAMES) {
      return CORE_PROVIDER_DISPLAY_NAMES[provider as CoreLLMProvider];
    }
    const dialect = acpDialectRegistry.get(provider);
    if (dialect?.displayName) {
      return dialect.displayName;
    }
    return capitalizeProviderId(provider);
  },

  /**
   * Reloads custom ACP dialects from disk, incrementally updates provider
   * registrations, invalidates stale model catalogs, and drains pooled servers
   * belonging to modified or removed dialects.
   */
  async reloadAcpDialects(options?: CustomAcpAgentsLoadOptions): Promise<AcpDialectReloadResult> {
    const result = acpDialectRegistry.reloadCustom(options);

    for (const id of [...result.added, ...result.updated]) {
      if (CORE_PROVIDER_IDS.has(id)) {
        continue;
      }
      const dialect = acpDialectRegistry.get(id);
      if (dialect) {
        providers.set(id, buildDialectProvider(dialect));
      }
    }

    for (const id of result.removed) {
      if (!CORE_PROVIDER_IDS.has(id)) {
        providers.delete(id);
      }
    }

    const changedIds = new Set([...result.updated, ...result.removed]);
    for (const id of changedIds) {
      acpModelCatalogCache.invalidate(id);
    }

    if (changedIds.size > 0) {
      await acpSharedServerPool.retireMatching(
        (server) => changedIds.has(server.dialectId),
        'drain',
      );
    }

    return result;
  },
};

setProviderDisplayNameResolver((provider) => providerRegistry.getDisplayName(provider));

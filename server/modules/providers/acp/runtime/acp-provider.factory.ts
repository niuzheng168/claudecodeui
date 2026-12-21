import os from 'node:os';

import type {
  IProvider,
  IProviderAuth,
  IProviderMcp,
  IProviderModels,
  IProviderSessionSynchronizer,
  IProviderSessions,
  IProviderSkills,
} from '@/shared/interfaces.js';
import type {
  CliVersionProbe,
  FetchHistoryOptions,
  FetchHistoryResult,
  LLMProvider,
  McpScope,
  NormalizedMessage,
  ProviderAuthStatus,
  ProviderCurrentActiveModel,
  ProviderMcpServer,
  ProviderModelsDefinition,
  ProviderSkill,
} from '@/shared/types.js';
import {
  buildDefaultProviderCurrentActiveModel,
  probeCliVersion,
} from '@/shared/utils.js';

import type { AcpDialect } from '../dialects/acp-dialect.js';
import type { AcpSharedServerPool } from '../pool/acp-shared-server-pool.js';

import {
  AcpDynamicModelCatalogCache,
  AcpRuntimeProvider,
  type AcpRuntimeProviderOptions,
} from './acp-runtime.provider.js';
import { AcpTranscriptStore } from './acp-transcript-store.js';
import { AcpUsageStore } from './acp-usage-store.js';

export type CreateAcpProviderDependencies = {
  pool: AcpSharedServerPool;
  transcriptStore?: AcpTranscriptStore;
  usageStore?: AcpUsageStore;
  modelCatalogCache?: AcpDynamicModelCatalogCache;
  runtimeOptions?: AcpRuntimeProviderOptions;
  /** Optional overrides for dialects that keep native facets (e.g. OpenCode/Cursor). */
  overrides?: Partial<Omit<IProvider, 'id' | 'runtime'>>;
};

/**
 * Assembles a complete Codey `IProvider` (all 7 facets) from a declarative
 * `AcpDialect`, with JSONL history persistence, dynamic model catalog caching,
 * and CLI version probing out of the box.
 */
export function createAcpProvider(
  dialect: AcpDialect,
  deps: CreateAcpProviderDependencies,
): IProvider & { readonly runtime: AcpRuntimeProvider } {
  const transcriptStore = deps.transcriptStore ?? new AcpTranscriptStore();
  const usageStore = deps.usageStore ?? new AcpUsageStore(transcriptStore);
  const modelCatalogCache = deps.modelCatalogCache ?? new AcpDynamicModelCatalogCache();

  const runtime = new AcpRuntimeProvider(dialect, deps.pool, transcriptStore, usageStore, {
    ...deps.runtimeOptions,
    modelCatalogCache,
  });

  const models: IProviderModels = deps.overrides?.models ?? createDefaultAcpModels(dialect, runtime);
  const auth: IProviderAuth = deps.overrides?.auth ?? createDefaultAcpAuth(dialect);
  const sessions: IProviderSessions = deps.overrides?.sessions
    ?? createDefaultAcpSessions(dialect, transcriptStore);
  const sessionSynchronizer: IProviderSessionSynchronizer = deps.overrides?.sessionSynchronizer ?? {
    async synchronize(): Promise<number> {
      return 0;
    },
    async synchronizeFile(): Promise<string | null> {
      return null;
    },
  };
  const mcp: IProviderMcp = deps.overrides?.mcp ?? createNoopAcpMcp(dialect.id);
  const skills: IProviderSkills = deps.overrides?.skills ?? createNoopAcpSkills(dialect.id);

  return {
    id: dialect.id,
    runtime,
    models,
    auth,
    sessions,
    sessionSynchronizer,
    mcp,
    skills,
    ...(deps.overrides?.fork ? { fork: deps.overrides.fork } : {}),
  };
}

function createDefaultAcpModels(
  dialect: AcpDialect,
  runtime: AcpRuntimeProvider,
): IProviderModels {
  const fallbackCatalog: ProviderModelsDefinition = dialect.predefinedModels ?? {
    OPTIONS: [{ value: 'default', label: 'Default' }],
    DEFAULT: 'default',
  };

  return {
    async getSupportedModels(): Promise<ProviderModelsDefinition> {
      const homeDir = process.env.HOME || process.env.USERPROFILE || os.homedir();
      const accountKey = dialect.poolPolicy.resolveAccountKey?.({ homeDir, env: process.env }) ?? 'default';
      return runtime.getObservedModels(accountKey) ?? fallbackCatalog;
    },
    async getCurrentActiveModel(): Promise<ProviderCurrentActiveModel> {
      const catalog = await this.getSupportedModels();
      return buildDefaultProviderCurrentActiveModel(catalog);
    },
  };
}

function createDefaultAcpAuth(dialect: AcpDialect): IProviderAuth {
  const checkInstalled = (): CliVersionProbe => probeCliVersion(dialect.command);

  return {
    checkInstalled,
    async getStatus(): Promise<ProviderAuthStatus> {
      const probe = checkInstalled();
      return {
        installed: probe.installed,
        provider: dialect.id,
        installedVersion: probe.installed ? probe.version : null,
        authenticated: probe.installed,
        email: null,
        method: probe.installed ? 'cli' : null,
      };
    },
  };
}

function createDefaultAcpSessions(
  dialect: AcpDialect,
  transcriptStore: AcpTranscriptStore,
): IProviderSessions {
  return {
    normalizeMessage(raw: unknown): NormalizedMessage[] {
      if (raw && typeof raw === 'object' && 'kind' in raw && 'provider' in raw) {
        return [raw as NormalizedMessage];
      }
      return [];
    },
    fetchHistory(sessionId: string, options?: FetchHistoryOptions): Promise<FetchHistoryResult> {
      return transcriptStore.fetchHistory(dialect.id, sessionId, options);
    },
    deletePersistedSession(providerSessionId: string): Promise<boolean> {
      return transcriptStore.deleteSession(dialect.id, providerSessionId);
    },
  };
}

function createNoopAcpMcp(provider: LLMProvider): IProviderMcp {
  return {
    supportsManagedConfig: false,
    async listServers(): Promise<Record<McpScope, ProviderMcpServer[]>> {
      return { user: [], local: [], project: [] };
    },
    async listServersForScope(): Promise<ProviderMcpServer[]> {
      return [];
    },
    async upsertServer(): Promise<ProviderMcpServer> {
      throw new Error(`Provider "${provider}" does not support managed MCP editing via CloudCLI.`);
    },
    async removeServer(input): Promise<{ removed: boolean; provider: LLMProvider; name: string; scope: McpScope }> {
      return { removed: false, provider, name: input.name, scope: input.scope ?? 'user' };
    },
  };
}

function createNoopAcpSkills(provider: LLMProvider): IProviderSkills {
  return {
    async listSkills(): Promise<ProviderSkill[]> {
      return [];
    },
    async addSkills(): Promise<ProviderSkill[]> {
      throw new Error(`Provider "${provider}" does not support managed skill installation via CloudCLI.`);
    },
    async removeSkill(input): Promise<{ removed: boolean; provider: LLMProvider; directoryName: string }> {
      return { removed: false, provider, directoryName: input.directoryName };
    },
  };
}

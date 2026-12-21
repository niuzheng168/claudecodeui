import os from 'node:os';

import {
  acpModelCatalogCache,
  acpSharedServerPool,
  acpTranscriptStore,
  acpUsageStore,
  AcpRuntimeProvider,
  CURSOR_ACP_DIALECT,
  isCursorAcpTransportEnabledSync,
} from '@/modules/providers/acp/index.js';
import { AbstractProvider } from '@/modules/providers/shared/base/abstract.provider.js';
import { CursorProviderAuth } from '@/modules/providers/list/cursor/cursor-auth.provider.js';
import { CursorProviderModels } from '@/modules/providers/list/cursor/cursor-models.provider.js';
import { CursorMcpProvider } from '@/modules/providers/list/cursor/cursor-mcp.provider.js';
import { CursorSessionSynchronizer } from '@/modules/providers/list/cursor/cursor-session-synchronizer.provider.js';
import { CursorSessionsProvider } from '@/modules/providers/list/cursor/cursor-sessions.provider.js';
import { CursorSkillsProvider } from '@/modules/providers/list/cursor/cursor-skills.provider.js';
import type {
  IProviderAuth,
  IProviderModels,
  IProviderRuntime,
  IProviderSessionSynchronizer,
  IProviderSkills,
  IProviderSessions,
} from '@/shared/interfaces.js';
import type {
  FetchHistoryOptions,
  FetchHistoryResult,
  NormalizedMessage,
  ProviderCurrentActiveModel,
  ProviderModelsDefinition,
} from '@/shared/types.js';
import { buildDefaultProviderCurrentActiveModel } from '@/shared/utils.js';

function createHybridCursorModels(nativeModels: CursorProviderModels): IProviderModels {
  const resolveAccountKey = (): string => {
    const homeDir = process.env.HOME || process.env.USERPROFILE || os.homedir();
    return CURSOR_ACP_DIALECT.poolPolicy.resolveAccountKey?.({ homeDir, env: process.env }) ?? 'default';
  };

  return {
    async getSupportedModels(): Promise<ProviderModelsDefinition> {
      if (isCursorAcpTransportEnabledSync()) {
        const observed = acpModelCatalogCache.get('cursor', resolveAccountKey());
        if (observed && observed.OPTIONS.length > 0) {
          return observed;
        }
      }
      return nativeModels.getSupportedModels();
    },

    async getCurrentActiveModel(sessionId?: string): Promise<ProviderCurrentActiveModel> {
      if (!sessionId?.trim() && isCursorAcpTransportEnabledSync()) {
        const observed = acpModelCatalogCache.get('cursor', resolveAccountKey());
        if (observed && observed.OPTIONS.length > 0) {
          return buildDefaultProviderCurrentActiveModel(observed);
        }
      }
      return nativeModels.getCurrentActiveModel(sessionId);
    },
  };
}

function createHybridCursorSessions(nativeSessions: CursorSessionsProvider): IProviderSessions {
  return {
    normalizeMessage(rawMessage: unknown, sessionId: string | null): NormalizedMessage[] {
      return nativeSessions.normalizeMessage(rawMessage, sessionId);
    },

    async fetchHistory(
      sessionId: string,
      options: FetchHistoryOptions = {},
    ): Promise<FetchHistoryResult> {
      const nativeResult = await nativeSessions.fetchHistory(sessionId, options);
      if (nativeResult.messages.length > 0 || nativeResult.total > 0) {
        return nativeResult;
      }

      const acpResult = await acpTranscriptStore.fetchHistory('cursor', sessionId, options);
      if (acpResult.messages.length > 0 || acpResult.total > 0) {
        return acpResult;
      }

      return nativeResult;
    },

    async deletePersistedSession(providerSessionId: string): Promise<boolean> {
      return acpTranscriptStore.deleteSession('cursor', providerSessionId);
    },
  };
}

export class CursorProvider extends AbstractProvider {
  private readonly nativeModels = new CursorProviderModels();
  private readonly nativeSessions = new CursorSessionsProvider();

  readonly runtime: IProviderRuntime = new AcpRuntimeProvider(
    CURSOR_ACP_DIALECT,
    acpSharedServerPool,
    acpTranscriptStore,
    acpUsageStore,
    { modelCatalogCache: acpModelCatalogCache },
  );
  readonly models: IProviderModels = createHybridCursorModels(this.nativeModels);
  readonly mcp = new CursorMcpProvider();
  readonly auth: IProviderAuth = new CursorProviderAuth();
  readonly skills: IProviderSkills = new CursorSkillsProvider();
  readonly sessions: IProviderSessions = createHybridCursorSessions(this.nativeSessions);
  readonly sessionSynchronizer: IProviderSessionSynchronizer = new CursorSessionSynchronizer();

  constructor() {
    super('cursor');
  }
}

import type { LLMProvider, ProviderTokenUsage } from '@/shared/types.js';

import type { AcpTranscriptStore } from './acp-transcript-store.js';

const MAX_CACHED_SESSIONS = 1000;

/**
 * In-memory LRU + JSONL-backed token usage store shared by `AcpRuntimeProvider`
 * and `providerTokenUsageService`.
 */
export class AcpUsageStore {
  private readonly transcriptStore: AcpTranscriptStore | null;
  private readonly cache = new Map<string, ProviderTokenUsage>();

  constructor(transcriptStore?: AcpTranscriptStore | null) {
    this.transcriptStore = transcriptStore ?? null;
  }

  recordUsage(
    provider: LLMProvider,
    appSessionId: string,
    providerSessionId: string | null,
    usage: ProviderTokenUsage,
    persistToJsonl = true,
  ): void {
    this.setInCache(appSessionId, usage);
    if (providerSessionId && providerSessionId !== appSessionId) {
      this.setInCache(providerSessionId, usage);
    }

    if (persistToJsonl && this.transcriptStore) {
      void this.transcriptStore.appendUsage(provider, appSessionId, usage).catch(() => {});
    }
  }

  async readSessionUsage(
    provider: LLMProvider,
    appSessionId: string,
    providerSessionId?: string | null,
    transcriptPath?: string,
  ): Promise<ProviderTokenUsage | null> {
    const cached = this.cache.get(appSessionId)
      ?? (providerSessionId ? this.cache.get(providerSessionId) : undefined);
    if (cached) {
      return cached;
    }

    if (!this.transcriptStore) {
      return null;
    }

    const fromDisk = (await this.transcriptStore.readLatestUsage(provider, appSessionId, transcriptPath))
      ?? (providerSessionId
        ? await this.transcriptStore.readLatestUsage(provider, providerSessionId, transcriptPath)
        : null);

    if (fromDisk) {
      this.setInCache(appSessionId, fromDisk);
    }
    return fromDisk;
  }

  clearSession(sessionId: string): void {
    this.cache.delete(sessionId);
  }

  private setInCache(key: string, usage: ProviderTokenUsage): void {
    this.cache.delete(key);
    this.cache.set(key, usage);
    while (this.cache.size > MAX_CACHED_SESSIONS) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.cache.delete(oldest);
    }
  }
}

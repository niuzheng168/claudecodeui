import { appendFile, mkdir, readFile, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  isPathInsideDirectory,
  readObjectRecord,
  sliceTailPage,
} from '@/shared/utils.js';
import type {
  FetchHistoryOptions,
  FetchHistoryResult,
  LLMProvider,
  NormalizedMessage,
  ProviderTokenUsage,
} from '@/shared/types.js';

type StoredTranscriptRow =
  | { type: 'message'; message: NormalizedMessage }
  | { type: 'usage'; usage: ProviderTokenUsage; timestamp: string };

/**
 * JSONL transcript & usage store for ACP dialects with `historyMode: 'codey-jsonl'`
 * (and fallback reads for hybrid providers such as Cursor ACP).
 *
 * Persists normalized messages under `~/.cloudcli/acp-sessions/<provider>/<sessionId>.jsonl`.
 */
export class AcpTranscriptStore {
  private readonly baseDir: string;

  constructor(options: { baseDir?: string } = {}) {
    this.baseDir = path.resolve(
      options.baseDir
        ?? process.env.CODEY_ACP_SESSIONS_DIR
        ?? path.join(os.homedir(), '.cloudcli', 'acp-sessions'),
    );
  }

  get rootDirectory(): string {
    return this.baseDir;
  }

  getTranscriptPath(provider: LLMProvider, sessionId: string): string {
    const safeProvider = sanitizeSegment(provider, 'provider');
    const safeSession = sanitizeSegment(sessionId, 'session');
    const providerDir = path.join(this.baseDir, safeProvider);
    const targetPath = path.join(providerDir, `${safeSession}.jsonl`);
    if (!isPathInsideDirectory(this.baseDir, targetPath, false)) {
      throw new Error(`Invalid ACP transcript path for ${provider}/${sessionId}`);
    }
    return targetPath;
  }

  async appendMessages(
    provider: LLMProvider,
    sessionId: string,
    messages: readonly NormalizedMessage[],
  ): Promise<string> {
    const targetPath = this.getTranscriptPath(provider, sessionId);
    if (messages.length === 0) {
      return targetPath;
    }

    await mkdir(path.dirname(targetPath), { recursive: true });
    const lines = `${messages
      .map((message) => JSON.stringify({ type: 'message', message } satisfies StoredTranscriptRow))
      .join('\n')}\n`;
    await appendFile(targetPath, lines, 'utf8');
    return targetPath;
  }

  async appendUsage(
    provider: LLMProvider,
    sessionId: string,
    usage: ProviderTokenUsage,
  ): Promise<string> {
    const targetPath = this.getTranscriptPath(provider, sessionId);
    await mkdir(path.dirname(targetPath), { recursive: true });
    const row: StoredTranscriptRow = {
      type: 'usage',
      usage,
      timestamp: new Date().toISOString(),
    };
    await appendFile(targetPath, `${JSON.stringify(row)}\n`, 'utf8');
    return targetPath;
  }

  async readMessages(
    provider: LLMProvider,
    sessionId: string,
    explicitPath?: string,
  ): Promise<NormalizedMessage[]> {
    const rows = await this.readRows(provider, sessionId, explicitPath);
    const messages: NormalizedMessage[] = [];
    for (const row of rows) {
      if (row.type === 'message' && row.message) {
        messages.push(row.message);
      }
    }
    return messages;
  }

  async readLatestUsage(
    provider: LLMProvider,
    sessionId: string,
    explicitPath?: string,
  ): Promise<ProviderTokenUsage | null> {
    const rows = await this.readRows(provider, sessionId, explicitPath);
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const row = rows[i];
      if (row.type === 'usage' && row.usage) {
        return row.usage;
      }
    }
    return null;
  }

  async fetchHistory(
    provider: LLMProvider,
    sessionId: string,
    options: FetchHistoryOptions = {},
  ): Promise<FetchHistoryResult> {
    const lookupId = options.providerSessionId || sessionId;
    const rows = await this.readRows(provider, lookupId, options.transcriptPath);

    // Fallback to app sessionId if providerSessionId file does not exist yet.
    const effectiveRows = rows.length > 0 || lookupId === sessionId
      ? rows
      : await this.readRows(provider, sessionId, options.transcriptPath);

    const allMessages: NormalizedMessage[] = [];
    let latestUsage: ProviderTokenUsage | undefined;

    for (const row of effectiveRows) {
      if (row.type === 'message' && row.message) {
        allMessages.push(row.message);
      } else if (row.type === 'usage' && row.usage) {
        latestUsage = row.usage;
      }
    }

    const limit = options.limit ?? null;
    const offset = Math.max(0, options.offset ?? 0);
    const { page, hasMore } = sliceTailPage(allMessages, limit, offset);

    return {
      messages: page,
      total: allMessages.length,
      hasMore,
      offset,
      limit,
      ...(latestUsage ? { tokenUsage: latestUsage } : {}),
    };
  }

  async deleteSession(provider: LLMProvider, sessionId: string): Promise<boolean> {
    const targetPath = this.getTranscriptPath(provider, sessionId);
    try {
      await unlink(targetPath);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return false;
      }
      throw error;
    }
  }

  private async readRows(
    provider: LLMProvider,
    sessionId: string,
    explicitPath?: string,
  ): Promise<StoredTranscriptRow[]> {
    const filePath = explicitPath || this.getTranscriptPath(provider, sessionId);
    let raw: string;
    try {
      raw = await readFile(filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw error;
    }

    const rows: StoredTranscriptRow[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      try {
        const parsed = readObjectRecord(JSON.parse(trimmed));
        if (!parsed) {
          continue;
        }
        if (parsed.type === 'message' && parsed.message && typeof parsed.message === 'object') {
          rows.push({ type: 'message', message: parsed.message as NormalizedMessage });
        } else if (parsed.type === 'usage' && parsed.usage && typeof parsed.usage === 'object') {
          rows.push({
            type: 'usage',
            usage: parsed.usage as ProviderTokenUsage,
            timestamp: typeof parsed.timestamp === 'string' ? parsed.timestamp : '',
          });
        } else if (typeof parsed.kind === 'string' && typeof parsed.provider === 'string') {
          // Tolerate bare NormalizedMessage rows as well.
          rows.push({ type: 'message', message: parsed as unknown as NormalizedMessage });
        }
      } catch {
        // Ignore truncated trailing JSONL lines.
      }
    }
    return rows;
  }
}

function sanitizeSegment(raw: string, label: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9._-]/g, '_');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error(`Invalid ACP transcript ${label}: "${raw}"`);
  }
  return cleaned;
}

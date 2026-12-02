import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  antigravityDesktopHome,
  antigravityDesktopProjectsDir,
} from '@/modules/providers/list/antigravity/antigravity-settings.service.js';
import { readBoundedJsonResponse, readObjectRecord, readOptionalString } from '@/shared/index.js';
import type { AnyRecord } from '@/shared/index.js';

export type AntigravityDesktopConversation = {
  id: string;
  metadata?: {
    createTime?: string;
    projectId?: string;
    environmentId?: string;
    parentConversationId?: string;
    rootConversationId?: string;
    tags?: string[];
  };
  annotations?: {
    title?: string;
    archived?: boolean;
    pinned?: boolean;
    starred?: boolean;
    tags?: string[];
    conversationGroupId?: string;
  };
  state?: {
    summary?: string;
    runState?: string;
    updateTime?: string;
  };
};

export type AntigravityDesktopEndpoint = {
  pid: number;
  httpPort: number;
  csrfToken: string;
  lsVersion?: string;
};

type FetchLike = typeof globalThis.fetch;

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 5_000;
const DISCOVERY_FILE_RE = /^ls_[A-Za-z0-9_-]+\.json$/;

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function isPrivateDiscoveryFile(stats: { isFile(): boolean; isSymbolicLink(): boolean; uid?: number; mode?: number }): boolean {
  if (!stats.isFile() || stats.isSymbolicLink()) return false;
  if (process.platform !== 'win32') {
    const uid = process.getuid?.();
    if (uid !== undefined && stats.uid !== uid) return false;
    if (typeof stats.mode === 'number' && (stats.mode & 0o077) !== 0) return false;
  }
  return true;
}

/**
 * Discovers the active local Antigravity Desktop / SSH Hub `language_server`
 * from `~/.gemini/antigravity/daemon/ls_*.json`.
 *
 * Returns null when no Antigravity Desktop server is running locally. Never
 * spawns or stops the server.
 */
export async function discoverAntigravityDesktopEndpoint(
  desktopHome = antigravityDesktopHome(),
): Promise<AntigravityDesktopEndpoint | null> {
  const daemonDir = path.join(desktopHome, 'daemon');
  let entries: string[];
  try {
    entries = await readdir(daemonDir);
  } catch {
    return null;
  }

  const candidates: Array<{ endpoint: AntigravityDesktopEndpoint; mtimeMs: number }> = [];
  for (const name of entries) {
    if (!DISCOVERY_FILE_RE.test(name)) continue;
    const filePath = path.join(daemonDir, name);
    try {
      const info = await lstat(filePath);
      if (!isPrivateDiscoveryFile(info)) continue;
      const parsed = readObjectRecord(JSON.parse(await readFile(filePath, 'utf8')));
      if (!parsed) continue;
      const pid = Number(parsed.pid);
      const httpPort = Number(parsed.httpPort);
      const csrfToken = readOptionalString(parsed.csrfToken);
      if (!Number.isSafeInteger(httpPort) || httpPort < 1 || httpPort > 65535 || !csrfToken) continue;
      if (!isPidAlive(pid)) continue;
      candidates.push({
        endpoint: {
          pid,
          httpPort,
          csrfToken,
          lsVersion: readOptionalString(parsed.lsVersion),
        },
        mtimeMs: info.mtimeMs,
      });
    } catch {
      // Stale or concurrently rewritten discovery file.
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0].endpoint;
}

/**
 * Resolves Antigravity Desktop project configurations (`~/.gemini/config/projects/*.json`)
 * into a bidirectional map between `projectId` and filesystem workspace paths.
 */
export async function readAntigravityDesktopProjectMap(
  projectsDir = antigravityDesktopProjectsDir(),
): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  let entries: string[];
  try {
    entries = await readdir(projectsDir);
  } catch {
    return map;
  }

  for (const name of entries) {
    if (!name.endsWith('.json')) continue;
    try {
      const parsed = readObjectRecord(JSON.parse(await readFile(path.join(projectsDir, name), 'utf8')));
      const id = readOptionalString(parsed?.id);
      if (!id) continue;
      const resources = readObjectRecord(parsed?.projectResources)?.resources;
      const folders: string[] = [];
      if (Array.isArray(resources)) {
        for (const item of resources) {
          const record = readObjectRecord(item);
          const gitFolder = readObjectRecord(record?.gitFolder);
          const localFolder = readObjectRecord(record?.localFolder);
          const uri = readOptionalString(gitFolder?.folderUri)
            ?? readOptionalString(localFolder?.folderUri)
            ?? readOptionalString(record?.folderUri);
          const resolved = parseFileUriToPath(uri);
          if (resolved && !folders.includes(resolved)) folders.push(resolved);
        }
      }
      if (folders.length > 0) map.set(id, folders);
    } catch {
      // Ignore malformed project entry.
    }
  }
  return map;
}

/** Converts a `file://...` URI or raw absolute path to a normalized local path. */
export function parseFileUriToPath(raw: string | undefined | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('file://')) {
    try {
      return path.resolve(fileURLToPath(trimmed));
    } catch {
      return null;
    }
  }
  return path.isAbsolute(trimmed) ? path.resolve(trimmed) : null;
}

export async function findDesktopProjectIdForPath(
  projectPath: string,
  projectsDir = antigravityDesktopProjectsDir(),
): Promise<string | null> {
  const target = path.resolve(projectPath);
  const projectMap = await readAntigravityDesktopProjectMap(projectsDir);
  for (const [projectId, folders] of projectMap) {
    if (folders.some((folder) => path.resolve(folder) === target)) {
      return projectId;
    }
  }
  return null;
}

export type AntigravityDesktopClientOptions = {
  desktopHome?: string;
  fetch?: FetchLike;
  timeoutMs?: number;
};

/**
 * Client for Antigravity Desktop's documented public `product.v1.ConversationService`
 * Connect HTTP+JSON API over loopback (`127.0.0.1:<httpPort>`).
 *
 * Uses only documented CRUD methods (`ListConversations`, `GetConversation`,
 * `CreateConversation`, `UpdateConversation`, `DeleteConversation`) and fails
 * softly (returning null / false) when the local Desktop server is absent.
 */
export class AntigravityDesktopClient {
  private readonly desktopHome: () => string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;

  constructor(options: AntigravityDesktopClientOptions = {}) {
    this.desktopHome = () => options.desktopHome ?? antigravityDesktopHome();
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async discover(): Promise<AntigravityDesktopEndpoint | null> {
    return discoverAntigravityDesktopEndpoint(this.desktopHome());
  }

  private async call(method: string, body: AnyRecord): Promise<AnyRecord | null> {
    const endpoint = await this.discover();
    if (!endpoint) return null;
    const url = `http://127.0.0.1:${endpoint.httpPort}/product.v1.ConversationService/${method}`;
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': endpoint.csrfToken,
        },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      return null;
    }
    if (!response.ok) {
      return null;
    }
    return readBoundedJsonResponse(response, MAX_RESPONSE_BYTES).catch(() => null);
  }

  async listConversations(options: { includeArchived?: boolean; pageSize?: number } = {}): Promise<AntigravityDesktopConversation[] | null> {
    const results: AntigravityDesktopConversation[] = [];
    const seenTokens = new Set<string>();
    let pageToken: string | undefined;
    const pageSize = Math.min(Math.max(options.pageSize ?? 100, 1), 100);

    for (let page = 0; page < 50; page += 1) {
      const response = await this.call('ListConversations', {
        pageSize,
        includeArchived: Boolean(options.includeArchived),
        ...(pageToken ? { pageToken } : {}),
      });
      if (!response) return page === 0 ? null : results;
      const items = Array.isArray(response.conversations) ? response.conversations : [];
      for (const item of items) {
        const record = readObjectRecord(item);
        if (record && typeof record.id === 'string' && record.id) {
          results.push(record as unknown as AntigravityDesktopConversation);
        }
      }
      const next = readOptionalString(response.nextPageToken);
      if (!next || seenTokens.has(next)) break;
      seenTokens.add(next);
      pageToken = next;
    }
    return results;
  }

  async getConversation(conversationId: string): Promise<AntigravityDesktopConversation | null> {
    const response = await this.call('GetConversation', { conversationId });
    if (!response) return null;
    const direct = readObjectRecord(response.conversation) ?? response;
    return typeof direct.id === 'string' && direct.id
      ? (direct as unknown as AntigravityDesktopConversation)
      : null;
  }

  async updateConversation(
    conversationId: string,
    annotations: { title?: string; archived?: boolean; pinned?: boolean; starred?: boolean },
  ): Promise<AntigravityDesktopConversation | null> {
    const response = await this.call('UpdateConversation', { conversationId, annotations });
    if (!response) return null;
    const direct = readObjectRecord(response.conversation) ?? response;
    return typeof direct.id === 'string' && direct.id
      ? (direct as unknown as AntigravityDesktopConversation)
      : null;
  }

  async deleteConversation(conversationId: string): Promise<boolean> {
    const response = await this.call('DeleteConversation', { conversationId });
    return response !== null;
  }

  async createConversation(input: {
    projectId?: string;
    title?: string;
    model?: string;
    prompt?: string;
    tags?: string[];
  }): Promise<AntigravityDesktopConversation | null> {
    const body: AnyRecord = {};
    if (input.projectId) body.projectId = input.projectId;
    if (input.title) body.title = input.title;
    if (input.model) body.model = input.model;
    if (input.tags?.length) body.tags = input.tags;
    if (input.prompt) body.prompt = [{ text: input.prompt }];
    const response = await this.call('CreateConversation', body);
    if (!response) return null;
    const conv = readObjectRecord(response.conversation) ?? response;
    return typeof conv.id === 'string' && conv.id
      ? (conv as unknown as AntigravityDesktopConversation)
      : null;
  }
}

export const antigravityDesktopClient = new AntigravityDesktopClient();

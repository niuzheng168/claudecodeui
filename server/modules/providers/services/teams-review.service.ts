import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';

import { userPreferencesDb } from '@/modules/database/index.js';
import type { PrReviewChat, PullRequestPlatform } from '@/shared/index.js';
import { stripServerInternalEnv } from '@/shared/index.js';

/**
 * Posts a ready PR to the user's Teams review chat through Agency's Teams MCP
 * server (`agency mcp teams`), which owns the Teams sign-in; the message goes
 * out as the signed-in user, like one they post themselves.
 */

const REVIEW_CHAT_PREFERENCE = 'prReviewChat';
const TOOL_TIMEOUT_MS = 60_000;
const MISSING_AGENCY_RECHECK_MS = 10 * 60_000;
const RECENT_MESSAGES_CHECKED = 50;
/** Only these tools are ever called; Agency offers many more that change Teams. */
const ALLOWED_TOOLS = new Set(['ListChats', 'ListChatMessages', 'SendMessageToChat']);

export type ReviewRequestPr = {
  url: string;
  platform: PullRequestPlatform;
  number: number;
  title?: string | null;
  /** Asked before for an earlier commit; the new `headSha` needs approval again. */
  again?: boolean;
  headSha?: string | null;
};

export type ReviewRequestResult =
  | { state: 'sent'; messageId: string | null; messageUrl: string | null }
  | { state: 'already_posted' };

export type TeamsToolCaller = (name: string, args: Record<string, unknown>) => Promise<unknown>;

export function agencyExecutableCandidates(
  { env = process.env, platform = process.platform, home = os.homedir() }: {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    home?: string;
  } = {},
): string[] {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const binary = platform === 'win32' ? 'agency.exe' : 'agency';
  const directories: string[] = [];
  if (platform === 'win32') {
    directories.push(paths.join(env.APPDATA || paths.join(home, 'AppData', 'Roaming'), 'agency', 'CurrentVersion'));
  } else if (platform === 'linux') {
    // Agency's per-user install is often not on a service's PATH.
    directories.push(paths.join(home, '.config', 'agency', 'CurrentVersion'));
  }
  const pathValue = Object.entries(env).find(([key]) => key.toLowerCase() === 'path')?.[1] ?? '';
  directories.push(...pathValue.split(platform === 'win32' ? ';' : ':'));
  if (platform !== 'win32') {
    directories.push(paths.join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin');
  }
  const candidates = directories
    .map((dir) => dir.replace(/^"(.*)"$/, '$1'))
    .filter((dir) => dir && paths.isAbsolute(dir))
    .map((dir) => paths.join(dir, binary));
  const explicit = env.CODEY_AGENCY_PATH?.trim();
  return [...new Set([...(explicit ? [explicit] : []), ...candidates])];
}

let agencyLookup: { path: string | null; at: number } | null = null;

export async function findAgencyExecutable(now = Date.now()): Promise<string | null> {
  if (agencyLookup && (agencyLookup.path || now - agencyLookup.at < MISSING_AGENCY_RECHECK_MS)) {
    return agencyLookup.path;
  }
  let found: string | null = null;
  for (const candidate of agencyExecutableCandidates()) {
    try {
      await access(candidate, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
      found = candidate;
      break;
    } catch {
      // Not installed there.
    }
  }
  agencyLookup = { path: found, at: now };
  return found;
}

function agencyEnvironment(): NodeJS.ProcessEnv {
  const env = stripServerInternalEnv(process.env);
  env.AGENCY_AEC_ENABLED = '0';
  // On headless Linux Agency would otherwise fall back to Azure CLI, whose
  // token lacks the Teams scopes; it must use its own sign-in cache and never
  // try to open a browser from a background process.
  if (process.platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY) {
    env.BROWSER = '/bin/false';
  }
  return env;
}

function redact(text: string): string {
  return text
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[REDACTED JWT]')
    .slice(0, 400);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Agency answers with Graph JSON as text, sometimes wrapped in `rawResponse` or followed by a correlation line. */
export function readToolData(name: string, result: unknown): Record<string, unknown> {
  const record = (result && typeof result === 'object' ? result : {}) as {
    content?: Array<{ type?: string; text?: string }>;
    structuredContent?: unknown;
    isError?: boolean;
  };
  const texts = (record.content ?? []).filter((item) => item?.type === 'text' && typeof item.text === 'string').map((item) => item.text!);
  if (!result || record.isError) {
    throw new Error(`${name} failed: ${redact(texts.join(' ') || 'tool error')}`);
  }
  let data: unknown = record.structuredContent;
  for (const text of texts) {
    if (data !== undefined) break;
    data = parseJson(text) ?? parseJson(text.slice(0, text.lastIndexOf('}') + 1));
  }
  for (let depth = 0; depth < 5 && data && typeof (data as { rawResponse?: unknown }).rawResponse === 'string'; depth += 1) {
    data = parseJson((data as { rawResponse: string }).rawResponse);
  }
  if (!data || typeof data !== 'object' || (data as { error?: unknown }).error) {
    const error = data && typeof data === 'object' ? (data as { error?: unknown }).error : undefined;
    throw new Error(`${name} failed: ${redact(error ? JSON.stringify(error) : texts.join(' ') || 'unexpected response')}`);
  }
  return data as Record<string, unknown>;
}

/** Runs one Teams tool in a fresh `agency mcp teams` process. */
export async function callAgencyTeamsTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (!ALLOWED_TOOLS.has(name)) {
    throw new Error(`Teams tool "${name}" is not allowed.`);
  }
  const agency = await findAgencyExecutable();
  if (!agency) {
    throw new Error('Agency is not installed on this machine, so Codey cannot post to Teams.');
  }

  const child = spawn(agency, ['mcp', 'teams'], {
    env: agencyEnvironment(),
    shell: false,
    windowsHide: true,
    // Agency's stderr can carry sign-in diagnostics; it is never read.
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }>();
  let sequence = 0;
  let failure: Error | null = null;
  const fail = (error: Error) => {
    failure ??= error;
    for (const entry of pending.values()) entry.reject(failure);
    pending.clear();
  };
  child.once('error', (error) => fail(new Error(`Could not start Agency: ${(error as NodeJS.ErrnoException).code ?? error.message}`)));
  child.once('close', (code) => fail(new Error(`Agency exited (${code}). Check its Teams sign-in on this machine.`)));
  child.stdin.on('error', () => undefined);
  createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
    const message = parseJson(line) as {
      id?: number | string;
      method?: string;
      result?: Record<string, unknown>;
      error?: { message?: string };
    } | undefined;
    if (!message || message.id === undefined) return;
    if (message.method) {
      // Never grant sampling, roots or elicitation to the server.
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Unsupported.' } })}\n`);
      return;
    }
    if (typeof message.id !== 'number') return;
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(`${name} failed: ${redact(message.error.message ?? 'MCP error')}`));
    else entry.resolve(message.result ?? {});
  });
  const request = (method: string, params: Record<string, unknown>) => new Promise<Record<string, unknown>>((resolve, reject) => {
    if (failure) {
      reject(failure);
      return;
    }
    sequence += 1;
    pending.set(sequence, { resolve, reject });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: sequence, method, params })}\n`);
  });

  const timer = setTimeout(() => {
    fail(new Error(`Teams did not answer within ${TOOL_TIMEOUT_MS / 1000} s.`));
    child.kill();
  }, TOOL_TIMEOUT_MS);
  timer.unref();
  try {
    await request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'codey-pr-review', version: '1.0.0' },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    return readToolData(name, await request('tools/call', { name, arguments: args }));
  } finally {
    clearTimeout(timer);
    child.kill();
  }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * The same message Teams makes of a pasted PR link: "Pull Request 123: title", linked.
 * Asking again after new commits says so, as approvals may have been reset.
 */
export function buildReviewRequestHtml(pr: ReviewRequestPr): string {
  const title = pr.title?.trim();
  const link = `<p><a href="${escapeHtml(pr.url)}">Pull Request ${pr.number}</a>${title ? `: ${escapeHtml(title)}` : ''}</p>`;
  if (!pr.again) return link;
  const commit = pr.headSha && /^[0-9a-f]{7,64}$/i.test(pr.headSha) ? ` (${pr.headSha.slice(0, 8)})` : '';
  return `${link}<p>Updated with new commits${commit}; approval needed again.</p>`;
}

/** The part of a PR URL a message about the same PR must contain, lower-cased. */
function prUrlNeedle(pr: ReviewRequestPr): string {
  const match = pr.platform === 'ado'
    ? pr.url.match(/\/_git\/([^/?#]+)\/pullrequest\/(\d+)/i)
    : pr.url.match(/\/([^/]+\/[^/]+)\/pull\/(\d+)/i);
  if (!match) return pr.url.toLowerCase();
  return pr.platform === 'ado'
    ? `/_git/${decodeURIComponentSafe(match[1]!).toLowerCase()}/pullrequest/${match[2]}`
    : `/${match[1]!.toLowerCase()}/pull/${match[2]}`;
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function messagesMentionPr(messages: unknown, pr: ReviewRequestPr): boolean {
  if (!Array.isArray(messages)) return false;
  const needle = prUrlNeedle(pr);
  return messages.some((message) => {
    const content = (message as { body?: { content?: unknown } })?.body?.content;
    if (typeof content !== 'string') return false;
    const text = decodeURIComponentSafe(content.replace(/&amp;/g, '&')).toLowerCase();
    // A PR number alone could match a longer one; the next character must end it.
    const at = text.indexOf(needle);
    return at >= 0 && !/\d/.test(text.charAt(at + needle.length));
  });
}

export function teamsMessageUrl(chatId: string, messageId: string): string {
  return `https://teams.microsoft.com/l/message/${encodeURIComponent(chatId)}/${encodeURIComponent(messageId)}?context=${encodeURIComponent('{"contextType":"chat"}')}`;
}

function readChats(data: Record<string, unknown>): PrReviewChat[] {
  const chats = Array.isArray(data.chats) ? data.chats : Array.isArray(data.value) ? data.value : [];
  return chats
    .map((chat) => chat as { id?: unknown; topic?: unknown })
    .filter((chat) => typeof chat.id === 'string' && /@thread\.(?:v2|skype)$/.test(chat.id))
    .map((chat) => ({ chatId: chat.id as string, topic: typeof chat.topic === 'string' ? chat.topic : '' }));
}

export const teamsReviewService = {
  isAvailable: async (): Promise<boolean> => Boolean(await findAgencyExecutable()),

  getReviewChat(userId: number): PrReviewChat | null {
    const value = userPreferencesDb.getPreferences(userId)[REVIEW_CHAT_PREFERENCE] as Partial<PrReviewChat> | undefined;
    if (!value || typeof value.chatId !== 'string' || !value.chatId.trim()) return null;
    return { chatId: value.chatId, topic: typeof value.topic === 'string' ? value.topic : '' };
  },

  setReviewChat(userId: number, chat: PrReviewChat | null): void {
    userPreferencesDb.savePreferences(userId, { [REVIEW_CHAT_PREFERENCE]: chat ?? undefined });
  },

  /** The user's group chats whose name contains `topic`, exact (case-insensitive) matches first. */
  async findChats(topic: string, callTool: TeamsToolCaller = callAgencyTeamsTool): Promise<PrReviewChat[]> {
    const wanted = topic.trim();
    if (!wanted) return [];
    const data = await callTool('ListChats', { topic: wanted }) as Record<string, unknown>;
    const chats = readChats(data);
    const exact = chats.filter((chat) => chat.topic.trim().toLowerCase() === wanted.toLowerCase());
    return exact.length > 0 ? exact : chats;
  },

  /**
   * Posts the PR to the chat. A first request is skipped when one of the
   * chat's recent messages already links the PR (the user may have posted it
   * by hand); asking again after new commits always posts. Throws when Teams
   * can't be reached.
   */
  async requestReview(
    chat: PrReviewChat,
    pr: ReviewRequestPr,
    callTool: TeamsToolCaller = callAgencyTeamsTool,
  ): Promise<ReviewRequestResult> {
    if (!pr.again) {
      try {
        const recent = await callTool('ListChatMessages', { chatId: chat.chatId, top: RECENT_MESSAGES_CHECKED }) as Record<string, unknown>;
        if (messagesMentionPr(recent.messages ?? recent.value, pr)) {
          return { state: 'already_posted' };
        }
      } catch (error) {
        // Reading the chat is throttled at times; posting still works then.
        console.warn('[TeamsReview] Could not read the review chat before posting:', error instanceof Error ? error.message : String(error));
      }
    }
    const sent = await callTool('SendMessageToChat', {
      chatId: chat.chatId,
      content: buildReviewRequestHtml(pr),
      contentType: 'html',
    }) as Record<string, unknown>;
    const nested = sent.message && typeof sent.message === 'object' ? sent.message as Record<string, unknown> : {};
    const rawId = sent.id ?? sent.messageId ?? nested.id;
    const messageId = typeof rawId === 'string' || typeof rawId === 'number' ? String(rawId) : null;
    const webUrl = typeof sent.webUrl === 'string' && /^https:\/\//.test(sent.webUrl) ? sent.webUrl : null;
    return {
      state: 'sent',
      messageId,
      messageUrl: webUrl ?? (messageId ? teamsMessageUrl(chat.chatId, messageId) : null),
    };
  },
};

/** Tests reset the cached Agency lookup. */
export function resetAgencyLookup(): void {
  agencyLookup = null;
}

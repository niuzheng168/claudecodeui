import { spawn } from 'node:child_process';
import path from 'node:path';

import { userPreferencesDb } from '@/modules/database/index.js';
import type { PrReviewChat, PullRequestPlatform } from '@/shared/index.js';
import { stripServerInternalEnv } from '@/shared/index.js';

/**
 * Asks for a review of a ready PR in the user's review chat, through a program
 * of the operator's: `CODEY_REVIEW_NOTIFIER` is the absolute path of a Node.js
 * script, started once per request as `node <script> info|find|request|tell`
 * with JSON on its standard input and output. It owns the sign-in to the chat;
 * without the variable this node offers no review requests. `tell` leaves the
 * user themselves a note there, for a session that waits for them.
 */

const REVIEW_CHAT_PREFERENCE = 'prReviewChat';
/** A request may read the chat before it posts. */
const NOTIFIER_TIMEOUT_MS = 150_000;
const MAX_OUTPUT = 1024 * 1024;
const UNAVAILABLE_RECHECK_MS = 10 * 60_000;

export type ReviewRequestPr = {
  url: string;
  platform: PullRequestPlatform;
  number: number;
  title?: string | null;
  /** Asked before for an earlier commit; the new `headSha` needs approval again. */
  again?: boolean;
  headSha?: string | null;
  /** Asked before for this very commit, `waitedMinutes` ago, and still without approval. */
  remind?: boolean;
  waitedMinutes?: number;
};

/** A note to the user themselves; `url` opens what it is about. */
export type OwnerNote = { title: string; text: string; url: string | null };

export type ReviewRequestResult =
  | { state: 'sent'; messageId: string | null; messageUrl: string | null }
  | { state: 'already_posted' };

function notifierScript(): string | null {
  const script = process.env.CODEY_REVIEW_NOTIFIER?.trim();
  return script && path.isAbsolute(script) ? script : null;
}

/** Runs one action of the notifier; throws with what it says went wrong. */
async function runNotifier(action: 'info' | 'find' | 'request' | 'tell', input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const script = notifierScript();
  if (!script) throw new Error('This machine has no way to ask for a review.');
  const child = spawn(process.execPath, [script, action], {
    env: stripServerInternalEnv(process.env),
    shell: false,
    windowsHide: true,
    // Its stderr can carry sign-in diagnostics; it is never read.
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    output += chunk;
    if (output.length > MAX_OUTPUT) child.kill();
  });
  child.stdin.on('error', () => undefined);
  child.stdin.end(JSON.stringify(input));
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill();
  }, NOTIFIER_TIMEOUT_MS);
  timer.unref();
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  }).finally(() => clearTimeout(timer));
  let answer: Record<string, unknown> | null = null;
  try {
    const value: unknown = JSON.parse(output);
    if (value && typeof value === 'object' && !Array.isArray(value)) answer = value as Record<string, unknown>;
  } catch {
    // Reported below.
  }
  if (timedOut) throw new Error(`The review chat did not answer within ${NOTIFIER_TIMEOUT_MS / 1000} s.`);
  if (code !== 0 || !answer) {
    throw new Error(typeof answer?.error === 'string' ? answer.error.slice(0, 400) : `The review notifier exited (${code}).`);
  }
  return answer;
}

let availability: { script: string; available: boolean; at: number } | null = null;

export const reviewNotifierService = {
  /** Whether this node has a notifier at all. */
  isConfigured: (): boolean => Boolean(notifierScript()),

  /** Whether the notifier can work on this machine; a no is asked again after a while. */
  async isAvailable(now = Date.now()): Promise<boolean> {
    const script = notifierScript();
    if (!script) return false;
    if (availability?.script === script && (availability.available || now - availability.at < UNAVAILABLE_RECHECK_MS)) {
      return availability.available;
    }
    const available = await runNotifier('info', {}).then((info) => info.available === true, () => false);
    availability = { script, available, at: now };
    return available;
  },

  getReviewChat(userId: number): PrReviewChat | null {
    const value = userPreferencesDb.getPreferences(userId)[REVIEW_CHAT_PREFERENCE] as Partial<PrReviewChat> | undefined;
    if (!value || typeof value.chatId !== 'string' || !value.chatId.trim()) return null;
    return { chatId: value.chatId, topic: typeof value.topic === 'string' ? value.topic : '' };
  },

  setReviewChat(userId: number, chat: PrReviewChat | null): void {
    userPreferencesDb.savePreferences(userId, { [REVIEW_CHAT_PREFERENCE]: chat ?? undefined });
  },

  /** The user's chats with that name. */
  async findChats(topic: string): Promise<PrReviewChat[]> {
    const wanted = topic.trim();
    if (!wanted) return [];
    const { chats } = await runNotifier('find', { topic: wanted });
    return (Array.isArray(chats) ? chats : [])
      .filter((chat): chat is PrReviewChat => Boolean(chat) && typeof chat.chatId === 'string' && Boolean(chat.chatId))
      .map((chat) => ({ chatId: chat.chatId, topic: typeof chat.topic === 'string' ? chat.topic : '' }));
  },

  /** Leaves the user a note in their own chat; false when the notifier has no such place. */
  async tell(note: OwnerNote): Promise<boolean> {
    const answer = await runNotifier('tell', { note });
    return answer.state === 'sent';
  },

  /**
   * Posts the PR to the chat, unless it is a first request and the chat links
   * the PR already (the user may have posted it by hand). Throws when the chat
   * can't be reached.
   */
  async requestReview(chat: PrReviewChat, pr: ReviewRequestPr): Promise<ReviewRequestResult> {
    const answer = await runNotifier('request', { chat, pullRequest: pr });
    if (answer.state === 'already_posted') return { state: 'already_posted' };
    if (answer.state !== 'sent') throw new Error('The review notifier gave no result.');
    return {
      state: 'sent',
      messageId: typeof answer.messageId === 'string' ? answer.messageId : null,
      messageUrl: typeof answer.messageUrl === 'string' && answer.messageUrl.startsWith('https://') ? answer.messageUrl : null,
    };
  },
};

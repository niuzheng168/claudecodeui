import { sessionsDb } from '@/modules/database/index.js';
import { sessionsService } from '@/modules/providers/index.js';
import type { NormalizedMessage } from '@/shared/types.js';
import { AppError, readObjectRecord } from '@/shared/index.js';

/**
 * Finds what the user really said in a session, for a message that session
 * sends to another one on the user's word (codey/docs/codey-session-messages.md):
 * the agent there cannot see this conversation, and an agent's claim that "the
 * user agreed" is not the user's agreement. Looked for are the user's own
 * messages and their answers to questions; not what another session, Codey or
 * a background task put into the conversation.
 */

const HISTORY_LIMIT = 1_000;
const MAX_SAID = 1_000;
const MAX_BEFORE = 800;
const QUESTION_TOOLS = new Set(['AskUserQuestion', 'request_user_input']);

export type UserWords = {
  found: boolean;
  /** The whole message or answer the quote is from, and when it was sent. */
  text?: string;
  at?: string | null;
  /** What the agent had just said or asked: a short "yes" means nothing without it. */
  before?: string;
};

const flat = (value: string): string => value.replace(/\s+/g, ' ').trim();
const tail = (value: string, max: number): string => (value.length > max ? `…${value.slice(1 - max)}` : value);

/** The user's own words in a message, and for an answer the question; null for anything else. */
function wordsOf(message: NormalizedMessage): { text: string; asked?: string } | null {
  if (message.role === 'user' && message.kind === 'text') {
    const text = (message.displayText ?? message.content ?? '').trim();
    // Codey, other sessions and background tasks write in tags of their own.
    return !text || /^<[a-z][a-z-]*[\s>]/i.test(text) || message.isCompactSummary || message.isLocalCommand || message.isLocalCommandStdout ? null : { text };
  }
  if (message.kind !== 'tool_use' || !QUESTION_TOOLS.has(message.toolName ?? '') || !message.toolResult?.content || message.toolResult.isError) return null;
  const questions = readObjectRecord(message.toolInput)?.questions;
  const asked = (Array.isArray(questions) ? questions : []).map((entry) => readObjectRecord(entry)?.question).filter((entry): entry is string => typeof entry === 'string').join('\n');
  // The question itself is the agent's, so a quote of it alone is nobody's answer.
  let text = message.toolResult.content;
  for (const question of asked.split('\n').filter(Boolean)) text = text.replaceAll(question, ' ');
  return { text, asked };
}

export async function findUserWords(
  sessionId: string, quote: string,
  history: (id: string) => Promise<{ messages: NormalizedMessage[] }> = (id) => sessionsService.fetchHistory(id, { limit: HISTORY_LIMIT, offset: 0 }),
): Promise<UserWords> {
  const session = sessionsDb.getSessionById(sessionId) ?? sessionsDb.getSessionByProviderSessionId(sessionId);
  if (!session) throw new AppError('No such session on this machine.', { code: 'SESSION_MESSAGE_NO_SESSION', statusCode: 404 });
  const wanted = flat(quote);
  const { messages } = await history(session.session_id);
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const words = wordsOf(messages[index]);
    if (!words || !flat(words.text).includes(wanted)) continue;
    let before = words.asked ?? '';
    for (let earlier = index - 1; !before && earlier >= 0 && messages[earlier].role !== 'user'; earlier -= 1) {
      if (messages[earlier].role === 'assistant' && messages[earlier].kind === 'text') before = (messages[earlier].content ?? '').trim();
    }
    return { found: true, text: tail(flat(words.text), MAX_SAID), at: messages[index].timestamp ?? null, before: tail(before, MAX_BEFORE) };
  }
  return { found: false };
}

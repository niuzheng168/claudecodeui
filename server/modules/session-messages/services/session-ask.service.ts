import { sessionsDb } from '@/modules/database/index.js';
import { providerCapabilitiesService } from '@/modules/providers/index.js';
import type { LLMProvider, SideQuestionOutcome, SideQuestionRuntime } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

/**
 * A question to a session on the side of its own work, for what the Portal
 * needs its conversation for: how a plan it made is best carried out
 * (codey/docs/codey-delivery-map.md §7). It is answered on a read-only copy,
 * as a side question of the chat is, but shows nowhere and leaves the session
 * as it was.
 *
 * An answer takes a minute or so, longer than a request should stay open. So
 * the question runs here under the asker's ID, and each look waits for it a
 * while: asking again by the same ID is such a look too. In memory only; a
 * restart loses a question, and the asker asks anew.
 */

/** A look at an answer waits this long for it. */
const LOOK_MS = 20_000;
/** A question not answered by then is given up. */
const LIMIT_MS = 5 * 60_000;
const KEEP_MS = 30 * 60_000;
const MAX_RUNNING_PER_SESSION = 2;

export type SessionAnswer = { state: 'running' } | { state: 'done'; answer: string } | { state: 'failed'; error: string };
type Ask = { sessionId: string; at: number; settled: Promise<void>; result: SessionAnswer };

const asks = new Map<string, Ask>();

async function look(ask: Ask, waitMs: number): Promise<SessionAnswer> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([ask.settled, new Promise<void>((resolve) => { timer = setTimeout(resolve, waitMs); })]);
  clearTimeout(timer);
  return ask.result;
}

/** Asks a session once per `askId` and answers where that stands. Used by the Codey v1 routes. */
export async function askSession(
  { sessionId, askId, question }: { sessionId: string; askId: string; question: string },
  runtime: SideQuestionRuntime,
  { waitMs = LOOK_MS, limitMs = LIMIT_MS }: { waitMs?: number; limitMs?: number } = {},
): Promise<SessionAnswer> {
  const session = sessionsDb.getSessionById(sessionId) ?? sessionsDb.getSessionByProviderSessionId(sessionId);
  if (!session) throw new AppError('No such session on this machine.', { code: 'SESSION_ASK_NO_SESSION', statusCode: 404 });
  const now = Date.now();
  for (const [id, entry] of asks) if (entry.result.state !== 'running' && now - entry.at > KEEP_MS) asks.delete(id);
  const known = asks.get(askId);
  if (known) return known.sessionId === session.session_id ? look(known, waitMs) : { state: 'failed', error: 'This ID was used for another session.' };

  const provider = session.provider as LLMProvider;
  if (!providerCapabilitiesService.getProviderCapabilities(provider)?.supportsSideQuestions) {
    return { state: 'failed', error: `${provider} sessions cannot be asked on the side.` };
  }
  if ([...asks.values()].filter((entry) => entry.sessionId === session.session_id && entry.result.state === 'running').length >= MAX_RUNNING_PER_SESSION) {
    throw new AppError('This session is already being asked.', { code: 'SESSION_ASK_BUSY', statusCode: 409 });
  }

  const controller = new AbortController();
  const ask: Ask = { sessionId: session.session_id, at: now, settled: Promise.resolve(), result: { state: 'running' } };
  const answered = runtime.askSideQuestion(provider, {
    appSessionId: session.session_id, providerSessionId: session.provider_session_id, projectPath: session.project_path,
    question, model: session.model, signal: controller.signal,
  }, { delta: () => undefined }).catch((error: unknown): SideQuestionOutcome => ({ status: 'error', error: error instanceof Error ? error.message : String(error), answer: '' }));
  let timer: NodeJS.Timeout | undefined;
  // A runtime that does not react to the signal must not keep the asker waiting.
  const givenUp = new Promise<SideQuestionOutcome>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ status: 'error', error: 'The session took too long to answer.', answer: '' });
    }, limitMs);
  });
  ask.settled = Promise.race([answered, givenUp]).then((outcome) => {
    clearTimeout(timer);
    ask.at = Date.now();
    ask.result = outcome.status === 'done' ? { state: 'done', answer: outcome.answer } : { state: 'failed', error: outcome.error };
  });
  asks.set(askId, ask);
  return look(ask, waitMs);
}

/** Where a question asked before stands. Used by the Codey v1 routes. */
export async function readSessionAnswer(sessionId: string, askId: string, waitMs = LOOK_MS): Promise<SessionAnswer> {
  const ask = asks.get(askId);
  const session = sessionsDb.getSessionById(sessionId) ?? sessionsDb.getSessionByProviderSessionId(sessionId);
  if (!ask || !session || ask.sessionId !== session.session_id) {
    throw new AppError('No such question; this machine may have restarted since.', { code: 'SESSION_ASK_UNKNOWN', statusCode: 404 });
  }
  return look(ask, waitMs);
}

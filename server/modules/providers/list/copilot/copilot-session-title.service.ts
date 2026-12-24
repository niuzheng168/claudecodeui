import { sessionsDb } from '@/modules/database/index.js';
import { findCopilotProcessByNativeId } from '@/modules/providers/list/copilot/copilot-process.service.js';
import { broadcastSessionUpserted } from '@/modules/websocket/index.js';
import { SESSION_TITLE_INSTRUCTIONS, parseSessionTitle } from '@/shared/index.js';
import type { NewSessionTitleRequest } from '@/shared/index.js';

type TitleDependencies = {
  findProcess: (nativeId: string) => { askAside(question: string): Promise<string>; setAutomaticName(name: string): Promise<void> } | undefined;
  getSession: (sessionId: string) => ReturnType<typeof sessionsDb.getSessionById>;
  updateTitle: typeof sessionsDb.updateSessionSyncedName;
  notify: (sessionId: string) => Promise<void>;
  warn: (message: string) => void;
};

const MAX_TITLE_MESSAGE_LENGTH = 4_000;

/**
 * Quotes the message. The question is asked inside the conversation, where a
 * bare "first user message" may not have arrived yet or may be taken for the
 * question itself.
 */
const titleQuestion = (message: string): string => `${SESSION_TITLE_INSTRUCTIONS}

The first user message, as a JSON string:
${JSON.stringify(message.trim().slice(0, MAX_TITLE_MESSAGE_LENGTH))}`;

/**
 * Used by the provider runtime dispatcher to name new Copilot sessions while
 * their first turn runs. The session's own process answers, so nothing leaves
 * for the model gateway. Best effort: without a title the first words of the
 * message stay.
 */
export function createCopilotSessionTitleService(overrides: Partial<TitleDependencies> = {}) {
  const dependencies: TitleDependencies = {
    findProcess: findCopilotProcessByNativeId,
    getSession: (id) => sessionsDb.getSessionById(id),
    updateTitle: (id, name, nativeId) => sessionsDb.updateSessionSyncedName(id, name, nativeId),
    notify: broadcastSessionUpserted,
    warn: (message) => console.warn(message),
    ...overrides,
  };

  const isAutomatic = (input: NewSessionTitleRequest): boolean => {
    const row = dependencies.getSession(input.sessionId);
    return row?.provider === 'copilot' && row.provider_session_id === input.providerSessionId && row.custom_name_source === 'auto'
      && !row.isArchived && !row.is_ephemeral && !row.forked_from_session_id;
  };

  return {
    async schedule(input: NewSessionTitleRequest): Promise<void> {
      const proc = dependencies.findProcess(input.providerSessionId);
      if (!proc || !input.initialMessage.trim() || !isAutomatic(input)) return;
      try {
        const answer = (await proc.askAside(titleQuestion(input.initialMessage))).trim();
        const title = parseSessionTitle(/^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(answer)?.[1] ?? answer);
        // A rename or an archive while the model worked wins.
        if (!title || !isAutomatic(input) || !dependencies.updateTitle(input.sessionId, title, input.providerSessionId)) return;
        await proc.setAutomaticName(title).catch(() => {});
        await dependencies.notify(input.sessionId);
      } catch {
        // Do not log the prompt or the generated text.
        dependencies.warn('[Copilot] Automatic title unavailable; the conversation is unaffected.');
      }
    },
  };
}

/** The provider runtime dispatcher schedules titles here. */
export const copilotSessionTitleService = createCopilotSessionTitleService();

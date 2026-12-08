import { sessionsDb } from '@/modules/database/index.js';
import { isDesktopTranscriptPath } from '@/modules/providers/list/antigravity/antigravity-desktop-store.service.js';
import { antigravitySessionStore } from '@/modules/providers/list/antigravity/antigravity-sessions.provider.js';
import { generateAntigravitySessionTitle } from '@/modules/providers/list/antigravity/antigravity-title-generator.service.js';
import { broadcastSessionUpserted } from '@/modules/websocket/index.js';
import type { NewSessionTitleRequest } from '@/shared/index.js';

type TitleSession = Pick<NonNullable<ReturnType<typeof sessionsDb.getSessionById>>,
  'session_id' | 'provider' | 'provider_session_id' | 'jsonl_path' | 'custom_name' | 'custom_name_source'
  | 'forked_from_session_id' | 'isArchived' | 'is_ephemeral' | 'model'>;

type TitleDependencies = {
  generate: typeof generateAntigravitySessionTitle;
  getSession: (sessionId: string) => TitleSession | null;
  readMetadata: (providerSessionId: string) => Promise<{ model?: string } | null>;
  updateTitle: typeof sessionsDb.updateSessionSyncedName;
  persistTitle: (providerSessionId: string, title: string) => Promise<void>;
  notify: (sessionId: string) => Promise<void>;
  isDesktopTranscript: (filePath: string | null | undefined) => boolean;
  warn: (message: string) => void;
  timeoutMs: number;
};

const UNAVAILABLE = '[Antigravity] Automatic title unavailable; the conversation is unaffected.';

/**
 * Used by the provider runtime dispatcher to name new Codey Antigravity SDK
 * sessions, and by provider tests with injected stores and transports.
 * Work is deduplicated, bounded and best-effort with no retry. The title is
 * cached in Codey's database while the name is still automatic, mirrored into
 * the SDK session's `metadata.json`, and broadcast to connected clients.
 */
export function createAntigravitySessionTitleService(overrides: Partial<TitleDependencies> = {}) {
  const dependencies: TitleDependencies = {
    generate: generateAntigravitySessionTitle,
    getSession: id => sessionsDb.getSessionById(id),
    readMetadata: id => antigravitySessionStore.read(id),
    updateTitle: (id, name, providerId) => sessionsDb.updateSessionSyncedName(id, name, providerId),
    persistTitle: (providerId, title) => antigravitySessionStore.setTitle(providerId, title),
    notify: broadcastSessionUpserted,
    isDesktopTranscript: filePath => isDesktopTranscriptPath(filePath),
    warn: message => console.warn(message),
    timeoutMs: 30_000,
    ...overrides,
  };
  const jobs = new Map<string, Promise<void>>();
  const pending: Array<() => void> = [];
  let active = 0;

  function eligible(input: NewSessionTitleRequest): TitleSession | null {
    const row = dependencies.getSession(input.sessionId);
    return row?.provider === 'antigravity' && row.session_id !== input.providerSessionId
      && row.provider_session_id === input.providerSessionId
      && !row.isArchived && !row.is_ephemeral && !row.forked_from_session_id
      && row.custom_name_source === 'auto'
      && !dependencies.isDesktopTranscript(row.jsonl_path)
      ? row : null;
  }

  async function generate(input: NewSessionTitleRequest): Promise<void> {
    const row = eligible(input);
    if (!row) return;
    const model = row.model?.trim()
      || (await dependencies.readMetadata(input.providerSessionId).catch(() => null))?.model?.trim()
      || '';
    if (!model) return;
    // The generator's request and body read both stop at this deadline.
    const signal = AbortSignal.timeout(dependencies.timeoutMs);
    try {
      const title = await dependencies.generate({ message: input.initialMessage, model, signal });
      signal.throwIfAborted();
      // A rename, archive or concurrent title change while the model worked wins.
      // The SQL guard repeats the automatic-name check in the same write.
      const latest = eligible(input);
      if (!title || !latest || (row.custom_name !== null && latest.custom_name !== row.custom_name)) return;
      if (dependencies.updateTitle(input.sessionId, title, input.providerSessionId)) {
        await dependencies.persistTitle(input.providerSessionId, title).catch(() => {});
        await dependencies.notify(input.sessionId);
      }
    } catch {
      // Do not log the prompt, generated text, gateway response or credentials.
      dependencies.warn(UNAVAILABLE);
    }
  }

  function drain(): void {
    while (active < 2 && pending.length) pending.shift()!();
  }

  return {
    schedule(input: NewSessionTitleRequest): Promise<void> {
      const existing = jobs.get(input.providerSessionId);
      if (existing) return existing;
      if (!input.initialMessage.trim() || jobs.size >= 32) return Promise.resolve();
      const bounded = { ...input, initialMessage: input.initialMessage.trim().slice(0, 4_000) };
      let finish = () => {};
      const done = new Promise<void>(resolve => { finish = resolve; });
      jobs.set(input.providerSessionId, done);
      pending.push(() => {
        active += 1;
        void generate(bounded).catch(() => dependencies.warn(UNAVAILABLE)).finally(() => {
          active -= 1;
          jobs.delete(input.providerSessionId);
          finish();
          drain();
        });
      });
      drain();
      return done;
    },
  };
}

/** Provider runtime dispatcher shares one bounded background naming queue per node process. */
export const antigravitySessionTitleService = createAntigravitySessionTitleService();

import { sessionsDb } from '@/modules/database/index.js';
import { readCodexAgentThreads } from '@/modules/providers/list/codex/codex-thread-storage.repository.js';

/** The session a provider session's tokens count for. */
type UsageOwner = {
  /** The provider session's id, as the model gateway recorded it. */
  id: string;
  sessionId: string;
  /** Empty for a session without a name. */
  title: string;
  projectPath: string | null;
  createdAt: string | null;
};

/** An agent spawned by an agent spawned by …: how far up the session is looked for. */
const MAX_AGENT_DEPTH = 8;

/**
 * Used by the provider routes for the usage page: which session each provider
 * session id the model gateway recorded belongs to. A Codey session has an id
 * of its own and runs on several provider sessions over time; side chats count
 * for the session they were opened from. Codex runs every spawned agent on a
 * thread of its own, which only Codex's thread state ties to its session.
 * Ids of no session still indexed are left out.
 */
export async function listUsageOwners(ids: string[]): Promise<UsageOwner[]> {
  const sessions = sessionsDb.getSessionsByProviderSessionIds(ids);

  // The id asked about -> the ancestor thread to look at next.
  let agents = new Map(ids.filter((id) => !sessions.has(id)).map((id) => [id, id]));
  for (let depth = 0; depth < MAX_AGENT_DEPTH && agents.size > 0; depth += 1) {
    const threads = await readCodexAgentThreads([...agents.values()]);
    const parents = new Map<string, string>();
    for (const [id, threadId] of agents) {
      const parentThreadId = threads.get(threadId)?.parentThreadId;
      if (parentThreadId) parents.set(id, parentThreadId);
    }
    const known = sessionsDb.getSessionsByProviderSessionIds([...new Set(parents.values())]);
    agents = new Map();
    for (const [id, parentThreadId] of parents) {
      const session = known.get(parentThreadId);
      if (session) sessions.set(id, session);
      else agents.set(id, parentThreadId);
    }
  }

  return [...sessions].flatMap(([id, session]) => {
    const owner = session.is_ephemeral && session.forked_from_session_id
      ? sessionsDb.getSessionById(session.forked_from_session_id)
      : session;
    return owner ? [{
      id,
      sessionId: owner.session_id,
      title: owner.custom_name?.trim() ?? '',
      projectPath: owner.project_path,
      createdAt: owner.created_at ?? null,
    }] : [];
  });
}

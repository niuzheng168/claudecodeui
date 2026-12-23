import { useCallback, useEffect, useRef, useState } from 'react';

import type { PlanRunApi } from '@/modules/delivery-map/hooks/usePlanRunApi';
import { readPlanDraft, type PlanDraft, type PlanSession } from '@/modules/delivery-map/utils/planRunOffer';

/** A dialog closed and opened again soon gets the answer it had, not the session asked twice. */
const FRESH_MS = 5 * 60_000;
/** Longer than the machine gives the session. */
const GIVE_UP_MS = 6 * 60_000;
const RETRY_MS = 3_000;
const MAX_FAILURES = 3;

const asked = new Map<string, { id: string; at: number }>();
const pause = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });

type PlanDraftInput = {
  api: PlanRunApi;
  projectId: string;
  plan: { organization: string; root: number };
  /** Null when there is no session to ask. */
  session: PlanSession | null;
};

/**
 * Used by PlanRunDialog: has the session fill in how its plan is carried out,
 * from what was said in it. The session answers on the side of its own work,
 * which takes a minute or so; `start(true)` asks it anew.
 */
export function usePlanDraft({ api, projectId, plan, session }: PlanDraftInput) {
  // Where the session is with it; null while it was not asked.
  const [draft, setDraft] = useState<PlanDraft | null>(null);
  // The asking that counts: a later one, or closing the dialog, drops the answers of an earlier one.
  const turn = useRef(0);
  const { organization, root } = plan;

  const start = useCallback(async (again = false) => {
    if (!session) return;
    const mine = ++turn.current;
    const key = `${organization}/${root}\n${session.nodeId}\n${session.sessionId}`;
    const known = asked.get(key);
    const resumed = !again && known && Date.now() - known.at < FRESH_MS;
    const id = resumed ? known.id : `draft-${crypto.randomUUID()}`;
    asked.set(key, { id, at: resumed ? known.at : Date.now() });
    setDraft({ state: 'running' });
    const settle = (result: PlanDraft) => {
      if (result.state === 'failed') asked.delete(key);
      if (turn.current === mine) setDraft(result);
    };
    const until = Date.now() + GIVE_UP_MS;
    let failures = 0;
    for (let first = true; turn.current === mine; ) {
      try {
        const answer = readPlanDraft(first
          ? await api.startDraft(projectId, { organization, root, session, id })
          : await api.readDraft(projectId, { node: session.nodeId, session: session.sessionId, id }));
        first = false;
        failures = 0;
        if (answer.state !== 'running') return settle(answer);
      } catch (error) {
        failures += 1;
        if (failures >= MAX_FAILURES) return settle({ state: 'failed', error: error instanceof Error ? error.message : String(error) });
        await pause(RETRY_MS);
      }
      if (Date.now() > until) return settle({ state: 'failed', error: '' });
    }
  }, [api, organization, projectId, root, session]);

  /** The user goes on without the answer. */
  const skip = useCallback(() => {
    turn.current += 1;
    setDraft(null);
  }, []);

  useEffect(() => () => { turn.current += 1; }, []);
  return { draft, start, skip };
}

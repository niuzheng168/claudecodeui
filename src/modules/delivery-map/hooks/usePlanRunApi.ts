import { useMemo } from 'react';

import type { PlanRunAction } from '@/modules/delivery-map/utils/deliveryPlans';
import { useNodeTransport } from '@/shared/transport';

/** The Portal's side of 一键全面贯彻: every call answers its JSON and throws with the reason when it fails. The new Workbench passes its own Portal client. */
export type PlanRunApi = {
  options: (projectId: string, params: { organization: string; root: number; node?: string; session?: string }) => Promise<unknown>;
  machine: (projectId: string, nodeId: string) => Promise<unknown>;
  startDraft: (projectId: string, body: Record<string, unknown>) => Promise<unknown>;
  readDraft: (projectId: string, params: { node: string; session: string; id: string }) => Promise<unknown>;
  save: (projectId: string, body: Record<string, unknown>) => Promise<unknown>;
  stop: (projectId: string, runId: string, body: { work: boolean }) => Promise<unknown>;
  act: (projectId: string, runId: string, itemId: number, action: PlanRunAction) => Promise<unknown>;
};

async function answerOf(response: Response): Promise<unknown> {
  const body = await response.json().catch(() => null) as { error?: unknown } | null;
  if (!response.ok || body === null) throw new Error(typeof body?.error === 'string' && body.error ? body.error : `HTTP ${response.status}`);
  return body;
}

/** Used on a session's own page and in its chat, where the Portal is asked with the page's own sign-in. */
export function usePlanRunApi(): PlanRunApi {
  const { api } = useNodeTransport();
  return useMemo(() => {
    const { planRuns } = api;
    return {
      options: async (...args) => answerOf(await planRuns.options(...args)),
      machine: async (...args) => answerOf(await planRuns.machine(...args)),
      startDraft: async (...args) => answerOf(await planRuns.startDraft(...args)),
      readDraft: async (...args) => answerOf(await planRuns.readDraft(...args)),
      save: async (...args) => answerOf(await planRuns.save(...args)),
      stop: async (...args) => answerOf(await planRuns.stop(...args)),
      act: async (...args) => answerOf(await planRuns.act(...args)),
    };
  }, [api]);
}

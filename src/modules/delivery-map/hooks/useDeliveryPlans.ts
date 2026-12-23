import { useCallback, useEffect, useRef, useState } from 'react';

import { readDeliveryPlans, type DeliveryPlans } from '@/modules/delivery-map/utils/deliveryPlans';
import { useNodeTransport } from '@/shared/transport';
import { getCodeySessionAddress, isCodeyPortalSso } from '@/shared/utils';

const REFRESH_MS = 60_000;
/** The first answer may take a while when the Portal has to ask every machine; the PRs are shown without it meanwhile. */
const PATIENCE_MS = 3_000;
const KEPT_SESSIONS = 20;

/** The latest answers, so going back to a session's map shows its graph at once. */
const answers = new Map<string, DeliveryPlans>();

function keep(sessionId: string, plans: DeliveryPlans) {
  answers.delete(sessionId);
  answers.set(sessionId, plans);
  while (answers.size > KEPT_SESSIONS) answers.delete(answers.keys().next().value!);
}

/**
 * The plans in Azure DevOps this session's project works on, read by the
 * Portal through the account's main node; null outside the Portal and until
 * it answered. `revision` changes when the session's PRs do; `made` are the
 * keys of the plans the session made, which the Portal reads even when the
 * project has no part in them yet.
 */
export function useDeliveryPlans(sessionId: string, revision: string, made: string[]) {
  const transport = useNodeTransport();
  const nodeApi = transport.api;
  const fallbackNodeId = isCodeyPortalSso()
    ? getCodeySessionAddress(sessionId)?.slice('codey://'.length).split('/')[0] ?? null
    : null;
  const nodeId = transport.nodeId !== 'standalone' && transport.isPortalSso
    ? transport.nodeId
    : fallbackNodeId;
  // The answer with the session it was about; `error` is why the last read failed.
  const [state, setState] = useState<{ sessionId: string; plans: DeliveryPlans | null; error: string; settled: boolean }>(
    () => ({ sessionId, plans: answers.get(sessionId) ?? null, error: '', settled: false }),
  );
  const madeKeys = made.join(',');
  const loadRef = useRef<(refresh?: boolean) => Promise<void>>(async () => undefined);

  useEffect(() => {
    if (!nodeId) return undefined;
    let disposed = false;
    const load = async (refresh = false) => {
      let plans: DeliveryPlans | null = null;
      let error = '';
      try {
        const response = await nodeApi.deliveryPlans(nodeId, sessionId, refresh, madeKeys ? madeKeys.split(',') : []);
        const body = await response.json().catch(() => null) as { error?: unknown } | null;
        // An older Portal answers with a page or a 404, which is no news.
        if (response.ok) plans = readDeliveryPlans(body);
        else if (response.status !== 404 && typeof body?.error === 'string') error = body.error;
      } catch {
        // Offline: keep what is shown.
      }
      if (disposed) return;
      if (plans) keep(sessionId, plans);
      setState({ sessionId, plans: plans ?? answers.get(sessionId) ?? null, error, settled: true });
    };
    loadRef.current = load;
    void load();
    const patience = setTimeout(() => {
      if (!disposed) setState((current) => (current.sessionId === sessionId ? { ...current, settled: true } : { sessionId, plans: null, error: '', settled: true }));
    }, PATIENCE_MS);
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, REFRESH_MS);
    return () => {
      disposed = true;
      clearTimeout(patience);
      clearInterval(timer);
      loadRef.current = async () => undefined;
    };
  }, [madeKeys, nodeApi, nodeId, revision, sessionId]);

  const refresh = useCallback(() => { void loadRef.current(true); }, []);
  const current = state.sessionId === sessionId ? state : { plans: answers.get(sessionId) ?? null, error: '', settled: false };
  return { plans: current.plans, error: current.error, settled: !nodeId || current.settled || current.plans !== null, refresh };
}

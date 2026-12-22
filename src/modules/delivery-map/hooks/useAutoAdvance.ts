import { useCallback, useEffect, useRef, useState } from 'react';

import { normalizePrUrlKey } from '@/modules/delivery-map/hooks/useSessionPullRequests';
import { useNodeTransport } from '@/shared/transport';
import type { AutoAdvanceGoal } from '@/shared/types';
import { getCodeySessionAddress, isCodeyPortalSso } from '@/shared/utils';

const REFRESH_MS = 60_000;
const GOALS = new Set<unknown>(['off', 'merge', 'rollout']);

/** What the Portal does by itself with the PRs of this session. */
export type AutoAdvanceState = {
  /** The account's setting, for every session on every machine. */
  goal: AutoAdvanceGoal;
  since: string | null;
  /** Since when the session's project drives its PRs to the merge, whatever the account's setting says. */
  projectSince: string | null;
  /** PRs of this session waiting to be driven, or that could not be, by normalized URL. */
  pending: Map<string, { state: 'pending' | 'failed'; detail?: string }>;
};

function parseState(value: unknown): AutoAdvanceState | null {
  const data = value as { goal?: unknown; since?: unknown; session?: { projectSince?: unknown; pullRequests?: unknown } } | null;
  if (!data || !GOALS.has(data.goal)) return null;
  const pullRequests = Array.isArray(data.session?.pullRequests) ? data.session.pullRequests as Array<Record<string, unknown>> : [];
  return {
    goal: data.goal as AutoAdvanceGoal,
    since: typeof data.since === 'string' ? data.since : null,
    projectSince: typeof data.session?.projectSince === 'string' ? data.session.projectSince : null,
    pending: new Map(pullRequests.flatMap((pr) => (typeof pr?.url === 'string' && (pr.state === 'pending' || pr.state === 'failed')
      ? [[normalizePrUrlKey(pr.url), { state: pr.state, ...(typeof pr.detail === 'string' ? { detail: pr.detail } : {}) }] as const]
      : []))),
  };
}

/**
 * 自动推进, which the Portal does and this app only shows and sets: null
 * outside the Portal, and on one too old to have it. `revision` changes when
 * the session's PRs or drives do, which is when its answer may have too.
 */
export function useAutoAdvance(sessionId: string | null, revision: string) {
  const transport = useNodeTransport();
  const nodeApi = transport.api;
  const fallbackAddress = sessionId && isCodeyPortalSso() ? getCodeySessionAddress(sessionId) : null;
  const nodeId = sessionId
    ? (transport.nodeId !== 'standalone' && transport.isPortalSso
      ? transport.nodeId
      : (fallbackAddress?.slice('codey://'.length).split('/')[0] ?? null))
    : null;
  // The Portal's latest answer, with the session it was about so a switch never shows another session's.
  const [answer, setAnswer] = useState<{ sessionId: string; state: AutoAdvanceState | null } | null>(null);
  // The goal being saved, so its button can show progress.
  const [saving, setSaving] = useState<AutoAdvanceGoal | null>(null);
  // Whether the last change was refused, until the next one.
  const [failed, setFailed] = useState(false);
  const loadRef = useRef<() => Promise<void>>(async () => undefined);

  useEffect(() => {
    if (!nodeId || !sessionId) return undefined;
    let disposed = false;
    const load = async () => {
      try {
        const response = await nodeApi.autoAdvance.get(nodeId, sessionId);
        // An older Portal answers with a page or a 404.
        const state = response.ok ? parseState(await response.json().catch(() => null)) : null;
        if (!disposed && (response.ok || response.status === 404)) setAnswer({ sessionId, state });
      } catch {
        // Offline: keep what is shown.
      }
    };
    loadRef.current = load;
    void load();
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, REFRESH_MS);
    return () => {
      disposed = true;
      clearInterval(timer);
      loadRef.current = async () => undefined;
    };
  }, [nodeApi, nodeId, revision, sessionId]);

  const setGoal = useCallback(async (goal: AutoAdvanceGoal) => {
    setSaving(goal);
    setFailed(false);
    try {
      const response = await nodeApi.autoAdvance.set(goal);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      await loadRef.current();
    } catch {
      setFailed(true);
    } finally {
      setSaving(null);
    }
  }, [nodeApi]);

  return { state: answer?.sessionId === sessionId ? answer?.state ?? null : null, saving, failed, setGoal };
}

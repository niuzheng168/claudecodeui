import { useCallback, useEffect, useState } from 'react';

import { useNodeApi } from '@/shared/transport';
import type { PullRequestDetail } from '@/shared/types';

type DetailAnswer = { prUrl: string; detail: PullRequestDetail | null; error: string | null };

function parseDetail(value: unknown): PullRequestDetail | null {
  const data = value as Partial<PullRequestDetail> | null;
  if (!data || typeof data.url !== 'string') return null;
  return {
    url: data.url,
    ...(data.sourceBranch ? { sourceBranch: data.sourceBranch } : {}),
    ...(data.targetBranch ? { targetBranch: data.targetBranch } : {}),
    canMergeNow: data.canMergeNow === true,
    checks: Array.isArray(data.checks) ? data.checks : [],
    threads: Array.isArray(data.threads) ? data.threads : [],
    reviewers: Array.isArray(data.reviewers) ? data.reviewers : [],
  };
}

/**
 * The checks, open threads and reviewers of the PR open in the delivery map's
 * panel. Reads when the panel opens and again when `revision` (the PR's own
 * state) changes; `prUrl` null reads nothing.
 */
export function usePullRequestDetail(sessionId: string, prUrl: string | null, revision: string) {
  const nodeApi = useNodeApi();
  // The last answer with the PR it is about: another PR's never shows, and a re-read keeps this one's on screen.
  const [answer, setAnswer] = useState<DetailAnswer | null>(null);
  // Whether a read is under way, for the refresh button.
  const [loading, setLoading] = useState(false);
  // Counts the refreshes asked for by hand.
  const [refreshes, setRefreshes] = useState(0);

  useEffect(() => {
    if (!prUrl) return undefined;
    const controller = new AbortController();
    setLoading(true);
    void (async () => {
      try {
        const response = await nodeApi.providers.pullRequestDetail(sessionId, prUrl, { signal: controller.signal });
        const payload = await response.json().catch(() => null);
        const detail = response.ok ? parseDetail(payload?.data?.detail ?? payload?.detail) : null;
        if (controller.signal.aborted) return;
        setAnswer((previous) => (detail
          ? { prUrl, detail, error: null }
          : {
            prUrl,
            detail: previous?.prUrl === prUrl ? previous.detail : null,
            error: String(payload?.error?.message ?? payload?.error ?? `HTTP ${response.status}`),
          }));
      } catch (error) {
        if (controller.signal.aborted) return;
        setAnswer((previous) => ({
          prUrl,
          detail: previous?.prUrl === prUrl ? previous.detail : null,
          error: error instanceof Error ? error.message : String(error),
        }));
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();
    return () => controller.abort();
  }, [nodeApi, prUrl, refreshes, revision, sessionId]);

  const refresh = useCallback(() => setRefreshes((count) => count + 1), []);
  const current = answer && answer.prUrl === prUrl ? answer : null;
  return { detail: current?.detail ?? null, error: current?.error ?? null, loading, refresh };
}

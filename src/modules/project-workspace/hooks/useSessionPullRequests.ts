import { useCallback, useEffect, useRef, useState } from 'react';

import { api } from '@/shared/api';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import type { SessionPullRequest } from '@/shared/types';

type PullRequestsSnapshot = {
  sessionId: string;
  pullRequests: SessionPullRequest[];
  loading: boolean;
  error: boolean;
};

const MIN_REFRESH_MS = 1_000;
const REQUEST_TIMEOUT_MS = 15_000;
const PR_RESULT_SIGNAL = /\/pull\/[1-9]\d*|\/pullrequest\/[1-9]\d*|"pullRequestId"|"html_url"/i;

function isSafeHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function parsePullRequests(value: unknown): SessionPullRequest[] {
  if (!Array.isArray(value)) return [];
  const parsed: SessionPullRequest[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    if (
      !isSafeHttpUrl(record.url)
      || (record.platform !== 'github' && record.platform !== 'ado')
      || typeof record.number !== 'number'
      || !Number.isInteger(record.number)
      || record.number <= 0
    ) {
      continue;
    }
    parsed.push({
      url: record.url,
      platform: record.platform,
      number: record.number,
      ...(typeof record.title === 'string' && record.title.trim() ? { title: record.title } : {}),
      ...(typeof record.repository === 'string' && record.repository.trim() ? { repository: record.repository } : {}),
      ...(typeof record.isDraft === 'boolean' ? { isDraft: record.isDraft } : {}),
      ...(typeof record.createdAt === 'string' && record.createdAt.trim() ? { createdAt: record.createdAt } : {}),
    });
  }
  return parsed;
}

function hasPrResultSignal(event: Record<string, unknown>): boolean {
  const direct = typeof event.content === 'string' ? event.content : '';
  const nested = event.toolResult && typeof event.toolResult === 'object'
    ? String((event.toolResult as Record<string, unknown>).content ?? '')
    : '';
  return PR_RESULT_SIGNAL.test(direct) || PR_RESULT_SIGNAL.test(nested);
}

/**
 * Used by SessionPullRequestsMenu in project-workspace to load and refresh
 * GitHub and Azure DevOps pull requests created by the active session.
 */
export function useSessionPullRequests(sessionId: string | null) {
  const { subscribe } = useWebSocket();
  // Holds the latest fetched PR list keyed by sessionId so switching sessions never displays another session's PRs.
  const [snapshot, setSnapshot] = useState<PullRequestsSnapshot | null>(null);
  const refreshRef = useRef<() => void>(() => {});

  useEffect(() => {
    if (!sessionId) return;
    const targetSessionId = sessionId;
    let disposed = false;
    let request: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let refreshPending = false;
    let lastRequestAt = -Infinity;

    async function load() {
      const controller = new AbortController();
      request = controller;
      lastRequestAt = Date.now();
      const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

      setSnapshot((previous) => ({
        sessionId: targetSessionId,
        pullRequests: previous?.sessionId === targetSessionId ? previous.pullRequests : [],
        loading: true,
        error: false,
      }));

      try {
        const response = await api.providers.sessionPullRequests(targetSessionId, { signal: controller.signal });
        const payload = await response.json().catch(() => null);
        if (disposed) return;

        if (!response.ok) {
          // Older nodes without this endpoint return 404/405/501 (or HTML); treat as empty rather than an error banner.
          const isUnsupported = [404, 405, 501].includes(response.status)
            && payload?.error?.code !== 'SESSION_NOT_FOUND'
            && payload?.code !== 'SESSION_NOT_FOUND';
          if (isUnsupported || response.status === 404) {
            setSnapshot({ sessionId: targetSessionId, pullRequests: [], loading: false, error: false });
            return;
          }
          throw new Error('Failed to load session pull requests');
        }

        const pullRequests = parsePullRequests(payload?.data?.pullRequests ?? payload?.pullRequests);
        setSnapshot({ sessionId: targetSessionId, pullRequests, loading: false, error: false });
      } catch (err) {
        if (disposed || (err instanceof DOMException && err.name === 'AbortError')) return;
        setSnapshot((previous) => ({
          sessionId: targetSessionId,
          pullRequests: previous?.sessionId === targetSessionId ? previous.pullRequests : [],
          loading: false,
          error: true,
        }));
      } finally {
        clearTimeout(timeout);
        request = null;
        if (!disposed && refreshPending) {
          refreshPending = false;
          timer = setTimeout(() => {
            void load();
          }, MIN_REFRESH_MS);
        }
      }
    }

    function refresh(immediate = false) {
      if (disposed) return;
      if (request) {
        refreshPending = true;
        return;
      }
      clearTimeout(timer);
      const wait = immediate ? 0 : Math.max(0, MIN_REFRESH_MS - (Date.now() - lastRequestAt));
      if (wait > 0) {
        timer = setTimeout(() => {
          void load();
        }, wait);
      } else {
        void load();
      }
    }

    const unsubscribe = subscribe((event) => {
      if (event.kind === 'websocket_reconnected') {
        refresh();
        return;
      }
      if (event.sessionId !== targetSessionId) return;
      if (['chat_subscribed', 'complete', 'session_upserted', 'history_truncated'].includes(event.kind ?? '')) {
        refresh();
        return;
      }
      if (event.kind === 'tool_result' && hasPrResultSignal(event as Record<string, unknown>)) {
        refresh();
      }
    });

    refreshRef.current = () => refresh(true);
    refresh(true);

    return () => {
      disposed = true;
      clearTimeout(timer);
      request?.abort();
      unsubscribe();
      refreshRef.current = () => {};
    };
  }, [sessionId, subscribe]);

  const refresh = useCallback(() => refreshRef.current(), []);
  const current = sessionId && snapshot?.sessionId === sessionId ? snapshot : null;

  return {
    pullRequests: current?.pullRequests ?? [],
    loading: current?.loading ?? false,
    error: current?.error ?? false,
    refresh,
  };
}

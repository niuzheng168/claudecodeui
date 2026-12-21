import { useEffect, useMemo, useState } from 'react';

import { useNodeApi } from '@/shared/transport';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import type { ChildSessionSummary, LLMProvider, ProjectSession } from '@/shared/types';

/** Coalesces a burst of upserts (a worker's every turn announces it) into one request. */
const REFRESH_DELAY_MS = 1_000;

function parseChildSessions(value: unknown): ChildSessionSummary[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') {
      return [];
    }
    const { sessionId, provider, summary, createdAt, lastActivity } = entry as Record<string, unknown>;
    if (typeof sessionId !== 'string' || !sessionId) {
      return [];
    }
    return [{
      sessionId,
      provider: (typeof provider === 'string' ? provider : 'claude') as LLMProvider,
      summary: typeof summary === 'string' ? summary : '',
      createdAt: typeof createdAt === 'string' ? createdAt : null,
      lastActivity: typeof lastActivity === 'string' ? lastActivity : null,
    }];
  });
}

/** The children the sidebar already holds, for a node too old to list them itself. */
function childrenFromProject(sessionId: string, sessions: ProjectSession[] | undefined): ChildSessionSummary[] {
  return (sessions ?? [])
    .filter((session) => session.parentSessionId === sessionId)
    .map((session) => ({
      sessionId: session.id,
      provider: (session.provider ?? session.__provider ?? 'claude') as LLMProvider,
      summary: String(session.summary || session.title || ''),
      createdAt: session.createdAt ?? session.created_at ?? null,
      lastActivity: session.lastActivity ?? session.updated_at ?? null,
    }));
}

/**
 * Used by the workspace header's background-work menu: the sessions started
 * under the open one — a PR drive's worker, a session another one created —
 * newest activity first. Reloaded when one of them is announced or archived.
 */
export function useChildSessions(sessionId: string | null, projectSessions: ProjectSession[] | undefined) {
  const nodeApi = useNodeApi();
  const { subscribe } = useWebSocket();
  // `null` children: the node has no such endpoint (before 0.4.15).
  const [state, setState] = useState<{ sessionId: string; children: ChildSessionSummary[] | null } | null>(null);

  useEffect(() => {
    if (!sessionId) {
      return undefined;
    }
    const targetSessionId = sessionId;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let known = new Set<string>();

    async function load() {
      try {
        const response = await nodeApi.providers.sessionChildren(targetSessionId);
        const payload = await response.json().catch(() => null);
        if (disposed) return;
        const children = response.ok ? parseChildSessions(payload?.data?.sessions) : null;
        known = new Set((children ?? []).map((child) => child.sessionId));
        setState({ sessionId: targetSessionId, children });
      } catch {
        if (!disposed) {
          setState((previous) => (previous?.sessionId === targetSessionId ? previous : { sessionId: targetSessionId, children: null }));
        }
      }
    }

    const scheduleLoad = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void load(), REFRESH_DELAY_MS);
    };

    const unsubscribe = subscribe((event) => {
      if (event.kind === 'websocket_reconnected') {
        scheduleLoad();
        return;
      }
      if (event.kind === 'session_upserted') {
        const session = event.session as { parentSessionId?: unknown } | undefined;
        if (session?.parentSessionId === targetSessionId || (event.sessionId && known.has(event.sessionId))) {
          scheduleLoad();
        }
        return;
      }
      if (event.kind === 'session_archived' && event.sessionId && known.has(event.sessionId)) {
        scheduleLoad();
      }
    });

    void load();
    return () => {
      disposed = true;
      clearTimeout(timer);
      unsubscribe();
    };
  }, [nodeApi, sessionId, subscribe]);

  return useMemo(() => {
    if (!sessionId) {
      return [];
    }
    const fetched = state?.sessionId === sessionId ? state.children : null;
    return fetched ?? childrenFromProject(sessionId, projectSessions);
  }, [projectSessions, sessionId, state]);
}

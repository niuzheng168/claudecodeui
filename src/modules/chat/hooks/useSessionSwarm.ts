import { useCallback, useEffect, useRef, useState } from 'react';

import { useNodeApi } from '@/shared/transport';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import type {
  AntigravitySwarmMemberMessage,
  AntigravitySwarmSnapshot,
  LLMProvider,
} from '@/shared/types';

type SwarmState = {
  sessionId: string;
  swarm: AntigravitySwarmSnapshot | null;
  loading: boolean;
};

const ACTIVE_POLL_MS = 2_500;
const IDLE_SWARM_POLL_MS = 20_000;
const MIN_REFRESH_MS = 800;
const REQUEST_TIMEOUT_MS = 10_000;
const SWARM_TOOL_NAMES = new Set(['swarm', 'post_message', 'read_board', 'swarm_wait']);

function readSwarmSnapshot(value: unknown): AntigravitySwarmSnapshot | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Partial<AntigravitySwarmSnapshot>;
  if (!Array.isArray(record.members) || !Array.isArray(record.posts)) return null;
  return {
    title: typeof record.title === 'string' ? record.title : '',
    source: record.source === 'desktop' ? 'desktop' : 'sdk',
    boardHead: typeof record.boardHead === 'number' && Number.isFinite(record.boardHead) ? record.boardHead : 0,
    channels: Array.isArray(record.channels) ? record.channels.filter((ch): ch is string => typeof ch === 'string') : [],
    members: record.members,
    posts: record.posts,
    overview: record.overview ?? null,
  };
}

/**
 * Watches native Antigravity swarm state (`members.json`, `board.jsonl`, and
 * member transcripts) for the active Antigravity session. Refreshes immediately
 * on live WebSocket swarm/tool/completion events and polls quickly while any
 * worker is active.
 */
export function useSessionSwarm(
  sessionId: string | null,
  provider: LLMProvider,
  isActive: boolean,
  isProcessing = false,
) {
  const api = useNodeApi();
  const { subscribe } = useWebSocket();
  const [state, setState] = useState<SwarmState | null>(null);
  const refreshRef = useRef<() => void>(() => {});
  const isProcessingRef = useRef(isProcessing);
  isProcessingRef.current = isProcessing;

  const enabled = provider === 'antigravity' && Boolean(sessionId) && isActive;

  useEffect(() => {
    if (!enabled || !sessionId) return;
    const targetSessionId = sessionId;
    let disposed = false;
    let request: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let refreshPending = false;
    let lastRequestAt = -Infinity;
    let hasSwarm = false;
    let hasWorkingMember = false;

    const visible = () => typeof document === 'undefined' || document.visibilityState !== 'hidden';
    const schedule = (delay: number) => {
      clearTimeout(timer);
      if (!disposed && visible()) timer = setTimeout(refresh, delay);
    };

    async function load() {
      const controller = new AbortController();
      request = controller;
      lastRequestAt = Date.now();
      const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      setState((previous) => ({
        sessionId: targetSessionId,
        swarm: previous?.sessionId === targetSessionId ? previous.swarm : null,
        loading: true,
      }));
      try {
        const response = await api.commands.swarm(targetSessionId, undefined, { signal: controller.signal });
        const result = await response.json().catch(() => null);
        if (!response.ok) {
          throw new Error('Swarm status unavailable');
        }
        const swarm = readSwarmSnapshot(result?.swarm);
        if (disposed) return;
        hasSwarm = Boolean(swarm);
        hasWorkingMember = Boolean(swarm?.members.some((member) => member.status === 'working'));
        setState({ sessionId: targetSessionId, swarm, loading: false });
      } catch {
        if (!disposed) {
          setState((previous) => ({
            sessionId: targetSessionId,
            swarm: previous?.sessionId === targetSessionId ? previous.swarm : null,
            loading: false,
          }));
        }
      } finally {
        clearTimeout(timeout);
        request = null;
        if (!disposed) {
          if (refreshPending) {
            refreshPending = false;
            schedule(MIN_REFRESH_MS);
          } else if (hasWorkingMember || (hasSwarm && isProcessingRef.current)) {
            schedule(ACTIVE_POLL_MS);
          } else if (hasSwarm) {
            schedule(IDLE_SWARM_POLL_MS);
          }
        }
      }
    }

    function refresh() {
      if (disposed || !visible()) return;
      if (request) {
        refreshPending = true;
        return;
      }
      clearTimeout(timer);
      const wait = Math.min(MIN_REFRESH_MS, MIN_REFRESH_MS - (Date.now() - lastRequestAt));
      if (wait > 0) schedule(wait);
      else void load();
    }

    refreshRef.current = refresh;
    void load();

    const unsubscribe = subscribe((event) => {
      if (event.type === 'ws:open') {
        refresh();
        return;
      }
      if ('sessionId' in event && event.sessionId && event.sessionId !== targetSessionId) return;
      if (event.type === 'chat.event') {
        const data = event.data as { kind?: string; text?: string; toolName?: string } | undefined;
        if (data?.kind === 'status' && data.text === 'swarm_update') {
          refresh();
        } else if (
          (data?.kind === 'tool_use' || data?.kind === 'tool_result')
          && typeof data.toolName === 'string'
          && SWARM_TOOL_NAMES.has(data.toolName)
        ) {
          refresh();
        } else if (data?.kind === 'complete') {
          refresh();
        }
      } else if (event.type === 'chat.done') {
        refresh();
      }
    });

    const onVisibility = () => {
      if (visible() && hasSwarm) refresh();
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
    }

    return () => {
      disposed = true;
      clearTimeout(timer);
      request?.abort();
      unsubscribe();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
    };
  }, [api, enabled, sessionId, subscribe]);

  // Trigger a refresh whenever a turn starts/finishes in an active Antigravity session.
  useEffect(() => {
    if (enabled) {
      refreshRef.current();
    }
  }, [enabled, isProcessing]);

  const refresh = useCallback(() => {
    refreshRef.current();
  }, []);

  const loadMemberMessages = useCallback(async (memberName: string): Promise<AntigravitySwarmMemberMessage[]> => {
    if (!sessionId || provider !== 'antigravity') return [];
    const response = await api.commands.swarm(sessionId, memberName);
    if (!response.ok) return [];
    const result = await response.json().catch(() => null);
    return Array.isArray(result?.memberMessages) ? result.memberMessages : [];
  }, [api, provider, sessionId]);

  const matchesSession = enabled && state?.sessionId === sessionId;
  return {
    swarm: matchesSession ? state.swarm : null,
    loading: matchesSession ? state.loading : false,
    refresh,
    loadMemberMessages,
  };
}

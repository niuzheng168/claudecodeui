import type { ServerEvent } from '@/shared/types';
import type {
  NodeId,
  NodeSessionActivityUpdate,
  NodeSessionRunBuffer,
  NodeSessionRunSnapshot,
  NodeSessionRunStatus,
  NodeWebSocketHandle,
} from '@/shared/transport/types';

const MAX_BUFFERED_EVENTS_PER_SESSION = 2_000;
const NO_EVENTS: readonly ServerEvent[] = [];

export type CreateNodeSessionRunBufferOptions = {
  nodeId: NodeId;
  chatSocket?: Pick<NodeWebSocketHandle, 'subscribe'>;
  maxEventsPerSession?: number;
  onActivityUpdate?: (update: NodeSessionActivityUpdate) => void;
  onActiveRunsChange?: (hasRunningOrWaiting: boolean) => void;
};

function createEmptySnapshot(sessionId: string): NodeSessionRunSnapshot {
  return {
    sessionId,
    revision: 0,
    status: 'idle',
    waitingForUser: false,
    lastActivityAt: 0,
    events: [],
  };
}

function extractSessionId(event: ServerEvent): string | null {
  const record = event as Record<string, unknown>;
  if (typeof record.sessionId === 'string' && record.sessionId) return record.sessionId;
  if (typeof record.session_id === 'string' && record.session_id) return record.session_id;
  const session = record.session;
  if (session && typeof session === 'object' && typeof (session as Record<string, unknown>).id === 'string') {
    return (session as Record<string, unknown>).id as string;
  }
  return null;
}

function extractEventKind(event: ServerEvent): string {
  const record = event as Record<string, unknown>;
  if (typeof record.kind === 'string') return record.kind;
  if (typeof record.type === 'string') return record.type;
  return '';
}

function deriveTransition(
  current: NodeSessionRunSnapshot,
  event: ServerEvent,
  now: number,
): {
  status: NodeSessionRunStatus;
  waitingForUser: boolean;
  waitingKind?: string;
  outcome?: string;
  turnEndedAt?: number;
  activityChanged: boolean;
} {
  const record = event as Record<string, unknown>;
  const kind = extractEventKind(event);

  let status = current.status;
  let waitingForUser = current.waitingForUser;
  let waitingKind = current.waitingKind;
  let outcome = current.outcome;
  let turnEndedAt = current.turnEndedAt;

  if (kind === 'permission_request' || kind === 'ask_user_question' || kind === 'chat.permission_request') {
    status = 'waiting';
    waitingForUser = true;
    waitingKind = kind === 'ask_user_question' ? 'question' : 'permission';
  } else if (kind === 'permission_resolved' || kind === 'permission_cancelled' || kind === 'chat.permission_resolved') {
    waitingForUser = false;
    waitingKind = undefined;
    if (status === 'waiting') status = 'running';
  } else if (kind === 'complete' || kind === 'run_completed' || kind === 'claude-complete' || kind === 'chat.complete' || kind === 'turn_completed') {
    const rawOutcome = typeof record.outcome === 'string'
      ? record.outcome
      : record.error || record.failed || record.success === false ? 'failed'
        : record.interrupted || record.aborted ? 'interrupted' : 'completed';
    const hasBackground = Boolean(record.background);
    status = hasBackground ? 'background' : 'idle';
    waitingForUser = false;
    waitingKind = undefined;
    outcome = rawOutcome;
    turnEndedAt = now;
  } else if (kind === 'chat.status' || kind === 'session_status') {
    const rawStatus = typeof record.status === 'string' ? record.status : '';
    if (rawStatus === 'waiting' || record.waitingForUser === true) {
      status = 'waiting';
      waitingForUser = true;
      waitingKind = typeof record.waitingKind === 'string' ? record.waitingKind : waitingKind;
    } else if (rawStatus === 'running') {
      status = 'running';
      waitingForUser = false;
      waitingKind = undefined;
    } else if (rawStatus === 'background') {
      status = 'background';
      waitingForUser = false;
      waitingKind = undefined;
    } else if (rawStatus === 'idle' || rawStatus === 'completed' || rawStatus === 'failed') {
      status = 'idle';
      waitingForUser = false;
      waitingKind = undefined;
      if (rawStatus === 'failed') {
        outcome = 'failed';
        turnEndedAt = now;
      } else if (rawStatus === 'completed') {
        outcome = 'completed';
        turnEndedAt = now;
      }
    }
  } else if (
    kind === 'stream_delta'
    || kind === 'thinking'
    || kind === 'text_delta'
    || kind === 'thinking_delta'
    || kind === 'tool_use'
    || kind === 'tool_result'
    || kind === 'claude-response'
    || kind === 'codex-response'
    || kind === 'chat.delta'
    || kind === 'chat.started'
  ) {
    if (status === 'idle') {
      status = 'running';
      outcome = undefined;
    }
  }

  const activityChanged =
    status !== current.status
    || waitingForUser !== current.waitingForUser
    || waitingKind !== current.waitingKind
    || outcome !== current.outcome
    || turnEndedAt !== current.turnEndedAt;

  return { status, waitingForUser, waitingKind, outcome, turnEndedAt, activityChanged };
}

/**
 * Pure TypeScript operation-owned streaming buffer (zero React dependency).
 * Follows what each session's run is doing from its WebSocket frames, also while
 * a retained workspace view is paused in the background, triggering 0 React
 * renders while paused and a single synchronous catch-up render on resume. The
 * frames themselves are kept only for a session something is subscribed to.
 */
export function createNodeSessionRunBuffer(
  options: CreateNodeSessionRunBufferOptions,
): NodeSessionRunBuffer {
  const { nodeId, onActivityUpdate, onActiveRunsChange } = options;
  const maxEvents = options.maxEventsPerSession ?? MAX_BUFFERED_EVENTS_PER_SESSION;

  const snapshots = new Map<string, NodeSessionRunSnapshot>();
  const emptySnapshots = new Map<string, NodeSessionRunSnapshot>();
  const listenersBySession = new Map<string, Set<() => void>>();
  let lastReportedActive = false;

  const hasRunningOrWaiting = (): boolean => {
    for (const snapshot of snapshots.values()) {
      if (snapshot.status === 'running' || snapshot.status === 'waiting') {
        return true;
      }
    }
    return false;
  };

  const notifyActiveRuns = () => {
    const active = hasRunningOrWaiting();
    if (active !== lastReportedActive) {
      lastReportedActive = active;
      onActiveRunsChange?.(active);
    }
  };

  const getSnapshot = (sessionId: string): NodeSessionRunSnapshot => {
    const existing = snapshots.get(sessionId);
    if (existing) return existing;
    let empty = emptySnapshots.get(sessionId);
    if (!empty) {
      empty = createEmptySnapshot(sessionId);
      emptySnapshots.set(sessionId, empty);
    }
    return empty;
  };

  const notifySession = (sessionId: string) => {
    const bucket = listenersBySession.get(sessionId);
    if (!bucket) return;
    for (const listener of bucket) {
      listener();
    }
  };

  const pushEvent = (event: ServerEvent): void => {
    const sessionId = extractSessionId(event);
    if (!sessionId) return;

    const now = Date.now();
    const current = getSnapshot(sessionId);
    const transition = deriveTransition(current, event, now);

    // Frames are kept only while something reads them: a machine left open would
    // otherwise hold every tool result its sessions ever sent.
    const nextEvents = !listenersBySession.has(sessionId)
      ? NO_EVENTS
      : current.events.length >= maxEvents
        ? [...current.events.slice(current.events.length - maxEvents + 1), event]
        : [...current.events, event];

    const nextSnapshot: NodeSessionRunSnapshot = {
      sessionId,
      revision: current.revision + 1,
      status: transition.status,
      waitingForUser: transition.waitingForUser,
      waitingKind: transition.waitingKind,
      outcome: transition.outcome,
      lastActivityAt: now,
      turnEndedAt: transition.turnEndedAt,
      events: nextEvents,
    };

    snapshots.set(sessionId, nextSnapshot);
    emptySnapshots.delete(sessionId);

    if (transition.activityChanged && onActivityUpdate) {
      onActivityUpdate({
        nodeId,
        sessionId,
        status: nextSnapshot.status,
        waitingForUser: nextSnapshot.waitingForUser,
        waitingKind: nextSnapshot.waitingKind,
        outcome: nextSnapshot.outcome,
        lastActivityAt: nextSnapshot.lastActivityAt,
        turnEndedAt: nextSnapshot.turnEndedAt,
      });
    }

    notifyActiveRuns();
    notifySession(sessionId);
  };

  const unsubscribeSocket = options.chatSocket?.subscribe(pushEvent) ?? null;

  const subscribe = (sessionId: string, listener: () => void): (() => void) => {
    let bucket = listenersBySession.get(sessionId);
    if (!bucket) {
      bucket = new Set();
      listenersBySession.set(sessionId, bucket);
    }
    bucket.add(listener);
    return () => {
      bucket?.delete(listener);
      if (bucket && bucket.size === 0) {
        listenersBySession.delete(sessionId);
      }
    };
  };

  const clear = (sessionId: string): void => {
    if (!snapshots.has(sessionId)) return;
    snapshots.delete(sessionId);
    notifyActiveRuns();
    notifySession(sessionId);
  };

  const getActiveSessionIds = (): readonly string[] => {
    const ids: string[] = [];
    for (const [id, snapshot] of snapshots) {
      if (snapshot.status === 'running' || snapshot.status === 'waiting') {
        ids.push(id);
      }
    }
    return ids;
  };

  const dispose = (): void => {
    unsubscribeSocket?.();
    snapshots.clear();
    emptySnapshots.clear();
    listenersBySession.clear();
    if (lastReportedActive) {
      lastReportedActive = false;
      onActiveRunsChange?.(false);
    }
  };

  return {
    nodeId,
    getSnapshot,
    subscribe,
    pushEvent,
    clear,
    getActiveSessionIds,
    hasRunningOrWaiting,
    dispose,
  };
}

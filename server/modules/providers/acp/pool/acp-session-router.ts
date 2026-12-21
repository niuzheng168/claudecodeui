import { readObjectRecord } from '@/shared/utils.js';

import { AcpRpcError } from '../transport/acp-errors.js';
import type { AcpIncomingRequestContext } from '../transport/acp-json-rpc-peer.js';

export const DEFAULT_MAX_EARLY_SESSIONS = 16;
export const DEFAULT_MAX_EARLY_EVENTS_PER_SESSION = 64;

export type AcpSessionRouteTarget = {
  onNotification(method: string, params: unknown): void;
  onRequest(
    method: string,
    params: unknown,
    context: AcpIncomingRequestContext,
  ): Promise<unknown> | unknown;
};

type BufferedNotification = {
  method: string;
  params: unknown;
};

/**
 * Demultiplexes incoming ACP notifications and server requests across multiple
 * concurrent sessions sharing one stdio server process.
 *
 * - Routes by `params.sessionId` with zero cross-talk between sessions.
 * - Buffers early notifications arriving during in-flight `session/new` or
 *   `session/load` handshakes (bounded to 16 sessions x 64 events FIFO) and
 *   synchronously replays them in order upon `register(sessionId, target)`.
 * - Safely replies `{ outcome: { outcome: 'cancelled' } }` to orphan permission
 *   or question requests for already-closed sessions so the remote agent never
 *   hangs indefinitely.
 */
export class AcpSharedServerSessionRouter {
  private readonly maxEarlySessions: number;
  private readonly maxEarlyEventsPerSession: number;
  private readonly onUnroutedNotification?: (method: string, params: unknown) => void;

  private readonly sessions = new Map<string, AcpSessionRouteTarget>();
  private readonly earlyBySession = new Map<string, BufferedNotification[]>();
  private inFlightSessionCreates = 0;

  constructor(options: {
    maxEarlySessions?: number;
    maxEarlyEventsPerSession?: number;
    onUnroutedNotification?: (method: string, params: unknown) => void;
  } = {}) {
    this.maxEarlySessions = options.maxEarlySessions ?? DEFAULT_MAX_EARLY_SESSIONS;
    this.maxEarlyEventsPerSession = options.maxEarlyEventsPerSession ?? DEFAULT_MAX_EARLY_EVENTS_PER_SESSION;
    this.onUnroutedNotification = options.onUnroutedNotification;
  }

  get activeSessionCount(): number {
    return this.sessions.size;
  }

  get bufferedSessionCount(): number {
    return this.earlyBySession.size;
  }

  /**
   * Marks the start of a `session/new` or `session/load` RPC so notifications
   * emitted before the JSON-RPC response lands are buffered instead of dropped.
   * Call the returned finisher AFTER calling `register(sessionId, target)`.
   */
  beginSessionCreate(): () => void {
    this.inFlightSessionCreates += 1;
    let finished = false;
    return () => {
      if (finished) {
        return;
      }
      finished = true;
      this.inFlightSessionCreates = Math.max(0, this.inFlightSessionCreates - 1);
      if (this.inFlightSessionCreates === 0) {
        this.earlyBySession.clear();
      }
    };
  }

  /** Registers a session target and synchronously replays any early notifications in FIFO order. */
  register(sessionId: string, target: AcpSessionRouteTarget): void {
    this.sessions.set(sessionId, target);
    const early = this.earlyBySession.get(sessionId);
    if (early && early.length > 0) {
      this.earlyBySession.delete(sessionId);
      for (const event of early) {
        try {
          target.onNotification(event.method, event.params);
        } catch {
          // Never let one replayed frame drop subsequent frames.
        }
      }
    }
  }

  unregister(sessionId: string): void {
    this.sessions.delete(sessionId);
    this.earlyBySession.delete(sessionId);
  }

  clear(): void {
    this.sessions.clear();
    this.earlyBySession.clear();
    this.inFlightSessionCreates = 0;
  }

  routeNotification(method: string, params: unknown): boolean {
    const sessionId = extractSessionId(params);
    if (sessionId) {
      const target = this.sessions.get(sessionId);
      if (target) {
        target.onNotification(method, params);
        return true;
      }

      if (this.inFlightSessionCreates > 0) {
        this.bufferEarlyNotification(sessionId, { method, params });
        return true;
      }
    }

    this.onUnroutedNotification?.(method, params);
    return false;
  }

  async routeRequest(
    method: string,
    params: unknown,
    context: AcpIncomingRequestContext,
  ): Promise<unknown> {
    const sessionId = extractSessionId(params);
    if (sessionId) {
      const target = this.sessions.get(sessionId);
      if (target) {
        return target.onRequest(method, params, context);
      }
    }

    // If only one session is active and the agent omitted sessionId on an fs/terminal
    // or extension request, route to that sole active session.
    if (!sessionId && this.sessions.size === 1) {
      const sole = this.sessions.values().next().value;
      if (sole) {
        return sole.onRequest(method, params, context);
      }
    }

    // Orphan permission/question requests for closed sessions must receive a clean
    // cancellation so the remote agent never blocks forever.
    if (isCancellableInteractionMethod(method)) {
      return { outcome: { outcome: 'cancelled' } };
    }

    throw new AcpRpcError(
      -32602,
      sessionId
        ? `No active ACP session registered for sessionId "${sessionId}" (method ${method})`
        : `Cannot route ACP request "${method}" without an active session`,
    );
  }

  private bufferEarlyNotification(sessionId: string, event: BufferedNotification): void {
    let list = this.earlyBySession.get(sessionId);
    if (!list) {
      while (this.earlyBySession.size >= this.maxEarlySessions) {
        const oldestKey = this.earlyBySession.keys().next().value;
        if (oldestKey === undefined) {
          break;
        }
        this.earlyBySession.delete(oldestKey);
      }
      list = [];
      this.earlyBySession.set(sessionId, list);
    }

    if (list.length >= this.maxEarlyEventsPerSession) {
      list.shift();
    }
    list.push(event);
  }
}

function extractSessionId(params: unknown): string | null {
  const record = readObjectRecord(params);
  if (!record) {
    return null;
  }
  if (typeof record.sessionId === 'string' && record.sessionId.length > 0) {
    return record.sessionId;
  }
  if (typeof record.session_id === 'string' && record.session_id.length > 0) {
    return record.session_id;
  }
  return null;
}

function isCancellableInteractionMethod(method: string): boolean {
  return (
    method === 'session/request_permission'
    || method === 'elicitation/create'
    || method.endsWith('/ask_question')
  );
}

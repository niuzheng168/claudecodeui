import type { ServerEvent } from '@/shared/types';
import type {
  NodeConnectionStatus,
  NodeId,
  NodeWebSocketHandle,
} from '@/shared/transport/types';

export const DEFAULT_MAX_POOLED_WS_DESKTOP = 8;
export const DEFAULT_MAX_POOLED_WS_MOBILE = 4;
export const DEFAULT_IDLE_TTL_MS = 60_000;
export const DEFAULT_STAGGER_RECONNECT_MS = 100;
export const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
export const DEFAULT_BACKOFF_INITIAL_MS = 3_000;
export const DEFAULT_BACKOFF_MAX_MS = 30_000;

export type NodeConnectionPoolOptions = {
  maxConnections?: number;
  idleTtlMs?: number;
  staggerReconnectMs?: number;
  connectTimeoutMs?: number;
  backoffInitialMs?: number;
  backoffMaxMs?: number;
  /** Optional custom WebSocket factory (primarily for tests). */
  createWebSocket?: (url: string) => WebSocket;
  /** Optional URL resolver per nodeId when not provided on getHandle. */
  resolveWsUrl?: (nodeId: NodeId) => string | null;
};

type PooledEntry = {
  nodeId: NodeId;
  resolveUrl: () => string | null;
  ws: WebSocket | null;
  status: NodeConnectionStatus;
  refCount: number;
  hasActiveRuns: boolean;
  hasConnectedOnce: boolean;
  lastAccessedAt: number;
  backoffAttempt: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  connectTimer: ReturnType<typeof setTimeout> | null;
  staggerTimer: ReturnType<typeof setTimeout> | null;
  eventListeners: Set<(event: ServerEvent) => void>;
  statusListeners: Set<(status: NodeConnectionStatus, ws: WebSocket | null) => void>;
  handle?: NodeWebSocketHandle;
};

function detectDefaultMaxConnections(): number {
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      if (window.matchMedia('(max-width: 767px)').matches) {
        return DEFAULT_MAX_POOLED_WS_MOBILE;
      }
    } catch {
      // Ignore matchMedia errors in headless environments.
    }
  }
  return DEFAULT_MAX_POOLED_WS_DESKTOP;
}

/**
 * Multi-machine WebSocket connection pool.
 *
 * Enforces:
 * - At most 1 shared `/ws` connection per `nodeId`
 * - Reference-counted leases with 60s idle grace period before closing
 * - Max concurrent connection cap with LRU eviction that NEVER evicts running/waiting nodes
 * - Single global `visibilitychange`/`focus`/`online`/`pageshow` listener set:
 *   active node reconnects at 0ms, other retained nodes stagger by 100ms * index
 * - Per-node fault isolation with exponential backoff (3s -> 6s -> 12s -> 24s -> 30s)
 */
export class NodeConnectionPool {
  private readonly maxConnections: number;
  private readonly idleTtlMs: number;
  private readonly staggerReconnectMs: number;
  private readonly connectTimeoutMs: number;
  private readonly backoffInitialMs: number;
  private readonly backoffMaxMs: number;
  private readonly createWebSocket: (url: string) => WebSocket;
  private readonly defaultResolveWsUrl?: (nodeId: NodeId) => string | null;

  private readonly entries = new Map<NodeId, PooledEntry>();
  private readonly globalEventListeners = new Set<(nodeId: NodeId, event: ServerEvent) => void>();
  private activeNodeId: NodeId | null = null;
  private wasHidden = typeof document !== 'undefined' ? document.visibilityState === 'hidden' : false;
  private disposed = false;
  private accessTick = 0;

  private readonly handleVisibilityBound: () => void;
  private readonly handleFocusBound: () => void;
  private readonly handleOnlineBound: () => void;
  private readonly handlePageShowBound: (event: PageTransitionEvent) => void;

  constructor(options: NodeConnectionPoolOptions = {}) {
    this.maxConnections = options.maxConnections ?? detectDefaultMaxConnections();
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
    this.staggerReconnectMs = options.staggerReconnectMs ?? DEFAULT_STAGGER_RECONNECT_MS;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.backoffInitialMs = options.backoffInitialMs ?? DEFAULT_BACKOFF_INITIAL_MS;
    this.backoffMaxMs = options.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS;
    this.createWebSocket = options.createWebSocket ?? ((url: string) => new WebSocket(url));
    this.defaultResolveWsUrl = options.resolveWsUrl;

    this.handleVisibilityBound = () => this.onVisibilityChange();
    this.handleFocusBound = () => this.onFocus();
    this.handleOnlineBound = () => this.recoverAllConnections();
    this.handlePageShowBound = (event: PageTransitionEvent) => {
      if (event.persisted) this.recoverAllConnections();
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.handleVisibilityBound);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', this.handleFocusBound);
      window.addEventListener('online', this.handleOnlineBound);
      window.addEventListener('pageshow', this.handlePageShowBound);
    }
  }

  /** Subscribes to every ServerEvent across all pooled nodes (used by WorkbenchStore sync). */
  onEvent(listener: (nodeId: NodeId, event: ServerEvent) => void): () => void {
    this.globalEventListeners.add(listener);
    return () => {
      this.globalEventListeners.delete(listener);
    };
  }

  setActiveNode(nodeId: NodeId | null): void {
    this.activeNodeId = nodeId;
    if (nodeId) {
      const entry = this.entries.get(nodeId);
      if (entry) {
        entry.lastAccessedAt = ++this.accessTick;
      }
    }
  }

  getActiveNode(): NodeId | null {
    return this.activeNodeId;
  }

  setNodeActiveRuns(nodeId: NodeId, hasActiveRuns: boolean): void {
    const entry = this.entries.get(nodeId);
    if (!entry) return;
    entry.hasActiveRuns = hasActiveRuns;
    if (hasActiveRuns) {
      this.clearIdleTimer(entry);
    } else if (entry.refCount === 0 && entry.ws) {
      this.scheduleIdleClose(entry);
    }
  }

  /** Number of nodes currently holding an open or connecting WebSocket. */
  getOpenConnectionCount(): number {
    let count = 0;
    for (const entry of this.entries.values()) {
      if (entry.ws !== null) count += 1;
    }
    return count;
  }

  /** Returns the stable handle for `nodeId`. Does not connect until `acquire()` or `reconnect()`. */
  getHandle(nodeId: NodeId, resolveUrl?: () => string | null): NodeWebSocketHandle {
    let entry = this.entries.get(nodeId);
    if (!entry) {
      entry = {
        nodeId,
        resolveUrl: resolveUrl ?? (() => this.defaultResolveWsUrl?.(nodeId) ?? null),
        ws: null,
        status: 'idle',
        refCount: 0,
        hasActiveRuns: false,
        hasConnectedOnce: false,
        lastAccessedAt: ++this.accessTick,
        backoffAttempt: 0,
        idleTimer: null,
        reconnectTimer: null,
        connectTimer: null,
        staggerTimer: null,
        eventListeners: new Set(),
        statusListeners: new Set(),
      };
      this.entries.set(nodeId, entry);
    } else if (resolveUrl) {
      entry.resolveUrl = resolveUrl;
    }

    if (!entry.handle) {
      const target = entry;
      const handle: NodeWebSocketHandle = {
        nodeId,
        getSocket: () => (target.status === 'connected' ? target.ws : null),
        getStatus: () => target.status,
        subscribe: (listener) => {
          target.eventListeners.add(listener);
          return () => {
            target.eventListeners.delete(listener);
          };
        },
        subscribeStatus: (listener) => {
          target.statusListeners.add(listener);
          return () => {
            target.statusListeners.delete(listener);
          };
        },
        send: (message) => {
          if (target.ws && target.ws.readyState === WebSocket.OPEN) {
            target.ws.send(JSON.stringify(message));
            return true;
          }
          return false;
        },
        reconnect: () => {
          if (this.disposed) return;
          target.lastAccessedAt = ++this.accessTick;
          target.backoffAttempt = 0;
          this.connectEntry(target);
        },
        acquire: () => this.acquire(nodeId, target.resolveUrl),
      };
      target.handle = handle;
      return handle;
    }

    return entry.handle;
  }

  /** Acquires a lease on `nodeId`'s shared WebSocket, opening it if not already active. */
  acquire(nodeId: NodeId, resolveUrl?: () => string | null): () => void {
    this.getHandle(nodeId, resolveUrl);
    const entry = this.entries.get(nodeId)!;
    entry.refCount += 1;
    entry.lastAccessedAt = ++this.accessTick;
    this.clearIdleTimer(entry);

    if (!this.disposed && !entry.ws) {
      entry.backoffAttempt = 0;
      this.connectEntry(entry);
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.release(nodeId);
    };
  }

  /** Releases one lease; starts the 60s idle grace timer when refCount reaches 0 and no runs are active. */
  release(nodeId: NodeId): void {
    const entry = this.entries.get(nodeId);
    if (!entry) return;
    entry.refCount = Math.max(0, entry.refCount - 1);
    if (entry.refCount === 0 && !entry.hasActiveRuns) {
      this.scheduleIdleClose(entry);
    }
  }

  /** Gracefully tears down all pooled sockets and removes global lifecycle listeners. */
  dispose(): void {
    this.disposed = true;
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.handleVisibilityBound);
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('focus', this.handleFocusBound);
      window.removeEventListener('online', this.handleOnlineBound);
      window.removeEventListener('pageshow', this.handlePageShowBound);
    }

    for (const entry of this.entries.values()) {
      this.clearAllTimers(entry);
      this.retireSocket(entry);
      entry.eventListeners.clear();
      entry.statusListeners.clear();
    }
    this.entries.clear();
    this.globalEventListeners.clear();
  }

  private clearIdleTimer(entry: PooledEntry): void {
    if (entry.idleTimer !== null) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  private clearAllTimers(entry: PooledEntry): void {
    this.clearIdleTimer(entry);
    if (entry.reconnectTimer !== null) {
      clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = null;
    }
    if (entry.connectTimer !== null) {
      clearTimeout(entry.connectTimer);
      entry.connectTimer = null;
    }
    if (entry.staggerTimer !== null) {
      clearTimeout(entry.staggerTimer);
      entry.staggerTimer = null;
    }
  }

  private setStatus(entry: PooledEntry, status: NodeConnectionStatus): void {
    const prevStatus = entry.status;
    entry.status = status;
    const exposedWs = status === 'connected' ? entry.ws : null;
    if (prevStatus === status && status !== 'connected') return;
    for (const listener of entry.statusListeners) {
      try {
        listener(status, exposedWs);
      } catch (error) {
        console.error(`[NodeConnectionPool] Status listener error (${entry.nodeId}):`, error);
      }
    }
  }

  private dispatchEvent(entry: PooledEntry, event: ServerEvent): void {
    for (const listener of entry.eventListeners) {
      try {
        listener(event);
      } catch (error) {
        console.error(`[NodeConnectionPool] Event listener error (${entry.nodeId}):`, error);
      }
    }
    for (const listener of this.globalEventListeners) {
      try {
        listener(entry.nodeId, event);
      } catch (error) {
        console.error(`[NodeConnectionPool] Global event listener error (${entry.nodeId}):`, error);
      }
    }
  }

  private retireSocket(entry: PooledEntry): void {
    if (entry.connectTimer !== null) {
      clearTimeout(entry.connectTimer);
      entry.connectTimer = null;
    }
    const socket = entry.ws;
    entry.ws = null;
    if (socket) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
      try {
        socket.close();
      } catch {
        // Ignore errors closing an already-closed socket.
      }
    }
  }

  private scheduleIdleClose(entry: PooledEntry): void {
    if (this.disposed || entry.idleTimer !== null) return;
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (this.disposed || entry.refCount > 0 || entry.hasActiveRuns) return;
      this.clearAllTimers(entry);
      this.retireSocket(entry);
      this.setStatus(entry, 'idle');
    }, this.idleTtlMs);
  }

  private evictIfNeeded(forNodeId: NodeId): void {
    if (this.getOpenConnectionCount() < this.maxConnections) return;

    // Prefer evicting the oldest idle (refCount === 0, !hasActiveRuns) entry first;
    // if all are referenced, evict the oldest non-active entry with !hasActiveRuns.
    // NEVER evict an entry with running/waiting sessions!
    const candidates = [...this.entries.values()].filter(
      (candidate) =>
        candidate.nodeId !== forNodeId
        && candidate.ws !== null
        && !candidate.hasActiveRuns
        && candidate.nodeId !== this.activeNodeId,
    );

    if (candidates.length === 0) return;

    candidates.sort((left, right) => {
      const leftZero = left.refCount === 0 ? 0 : 1;
      const rightZero = right.refCount === 0 ? 0 : 1;
      if (leftZero !== rightZero) return leftZero - rightZero;
      return left.lastAccessedAt - right.lastAccessedAt;
    });

    const victim = candidates[0];
    this.clearAllTimers(victim);
    this.retireSocket(victim);
    this.setStatus(victim, 'idle');
  }

  private scheduleRetry(entry: PooledEntry): void {
    this.retireSocket(entry);
    this.setStatus(entry, 'disconnected');
    if (entry.reconnectTimer !== null) {
      clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = null;
    }
    if (this.disposed || (entry.refCount === 0 && !entry.hasActiveRuns)) return;

    const delay = Math.min(
      this.backoffMaxMs,
      this.backoffInitialMs * (2 ** entry.backoffAttempt),
    );
    entry.backoffAttempt += 1;
    entry.reconnectTimer = setTimeout(() => {
      entry.reconnectTimer = null;
      if (!this.disposed && (entry.refCount > 0 || entry.hasActiveRuns)) {
        this.connectEntry(entry);
      }
    }, delay);
  }

  private connectEntry(entry: PooledEntry): void {
    if (this.disposed) return;
    if (entry.reconnectTimer !== null) {
      clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = null;
    }
    if (entry.staggerTimer !== null) {
      clearTimeout(entry.staggerTimer);
      entry.staggerTimer = null;
    }

    const wsUrl = entry.resolveUrl();
    if (!wsUrl) return;

    this.retireSocket(entry);
    this.evictIfNeeded(entry.nodeId);
    this.setStatus(entry, 'connecting');

    try {
      const websocket = this.createWebSocket(wsUrl);
      entry.ws = websocket;
      const isCurrent = () => !this.disposed && entry.ws === websocket;

      entry.connectTimer = setTimeout(() => {
        entry.connectTimer = null;
        if (isCurrent()) {
          this.scheduleRetry(entry);
        }
      }, this.connectTimeoutMs);

      websocket.onopen = () => {
        if (!isCurrent()) return;
        if (entry.connectTimer !== null) {
          clearTimeout(entry.connectTimer);
          entry.connectTimer = null;
        }
        entry.backoffAttempt = 0;
        this.setStatus(entry, 'connected');
        if (entry.hasConnectedOnce) {
          this.dispatchEvent(entry, { kind: 'websocket_reconnected', timestamp: Date.now() } as ServerEvent);
        }
        entry.hasConnectedOnce = true;
      };

      websocket.onmessage = (event) => {
        if (!isCurrent()) return;
        try {
          const parsed = JSON.parse(String(event.data)) as ServerEvent;
          this.dispatchEvent(entry, parsed);
        } catch (error) {
          console.error(`[NodeConnectionPool] Error parsing WebSocket message (${entry.nodeId}):`, error);
        }
      };

      websocket.onclose = () => {
        if (isCurrent()) {
          this.scheduleRetry(entry);
        }
      };

      websocket.onerror = (error) => {
        if (isCurrent()) {
          console.error(`[NodeConnectionPool] WebSocket error (${entry.nodeId}):`, error);
        }
      };
    } catch (error) {
      console.error(`[NodeConnectionPool] Error creating WebSocket (${entry.nodeId}):`, error);
      this.scheduleRetry(entry);
    }
  }

  private onVisibilityChange(): void {
    if (typeof document === 'undefined') return;
    if (document.visibilityState === 'hidden') {
      this.wasHidden = true;
    } else if (this.wasHidden) {
      this.wasHidden = false;
      this.recoverAllConnections();
    }
  }

  private onFocus(): void {
    if (this.wasHidden) {
      this.wasHidden = false;
      this.recoverAllConnections();
      return;
    }
    // Recover any leased/active socket that has closed.
    const active = this.activeNodeId ? this.entries.get(this.activeNodeId) : undefined;
    if (active && (active.refCount > 0 || active.hasActiveRuns) && (!active.ws || active.ws.readyState >= WebSocket.CLOSING)) {
      this.connectEntry(active);
    }
  }

  /**
   * Thundering-herd-safe recovery across all leased or active-run nodes:
   * active node reconnects immediately (0ms), background nodes stagger by 100ms * index.
   */
  recoverAllConnections(): void {
    if (this.disposed) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      this.wasHidden = true;
      return;
    }
    this.wasHidden = false;

    const toRecover: PooledEntry[] = [];
    for (const entry of this.entries.values()) {
      if (entry.refCount > 0 || entry.hasActiveRuns) {
        toRecover.push(entry);
      }
    }

    const active = toRecover.find((entry) => entry.nodeId === this.activeNodeId);
    const others = toRecover.filter((entry) => entry.nodeId !== this.activeNodeId);

    if (active) {
      active.backoffAttempt = 0;
      this.connectEntry(active);
    }

    others.forEach((entry, index) => {
      if (entry.staggerTimer !== null) {
        clearTimeout(entry.staggerTimer);
      }
      const delay = this.staggerReconnectMs * (index + 1);
      entry.staggerTimer = setTimeout(() => {
        entry.staggerTimer = null;
        if (!this.disposed && (entry.refCount > 0 || entry.hasActiveRuns)) {
          entry.backoffAttempt = 0;
          this.connectEntry(entry);
        }
      }, delay);
    });
  }
}

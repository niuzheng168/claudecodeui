import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  NodeConnectionPool,
  createNodeSessionRunBuffer,
  createNodeTransport,
  createNodeTransportRegistry,
  getStandaloneNodeTransport,
  resolveNodeBasePath,
  resolveNodeWsUrl,
} from '@/shared/transport';
import type { NodeConnectionStatus, NodeSessionActivityUpdate } from '@/shared/transport';
import type { ServerEvent } from '@/shared/types';

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly url: string;
  readyState = FakeWebSocket.CONNECTING;
  sent: string[] = [];
  closeCount = 0;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  constructor(url: string) {
    this.url = url;
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closeCount += 1;
    this.readyState = FakeWebSocket.CLOSED;
  }

  emitOpen(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.(new Event('open'));
  }

  emitMessage(payload: unknown): void {
    const data = typeof payload === 'string' ? payload : JSON.stringify(payload);
    this.onmessage?.(new MessageEvent('message', { data }));
  }

  emitClose(): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.(new CloseEvent('close'));
  }
}

class FakeEventSource {
  readonly url: string;
  constructor(url: string) {
    this.url = url;
  }
}

function setDocumentVisibility(state: 'visible' | 'hidden'): void {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: state,
  });
}

describe('NodeConnectionPool', () => {
  let sockets: FakeWebSocket[];
  let pool: NodeConnectionPool;

  beforeEach(() => {
    vi.useFakeTimers();
    setDocumentVisibility('visible');
    sockets = [];
    pool = new NodeConnectionPool({
      maxConnections: 2,
      idleTtlMs: 1_000,
      staggerReconnectMs: 100,
      connectTimeoutMs: 500,
      backoffInitialMs: 200,
      backoffMaxMs: 600,
      resolveWsUrl: (nodeId) => `ws://portal.local/cloudcli/${nodeId}/ws`,
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws as unknown as WebSocket;
      },
    });
  });

  afterEach(() => {
    pool.dispose();
    vi.useRealTimers();
    setDocumentVisibility('visible');
  });

  it('shares a single /ws connection per nodeId across multiple leases and dispatches frames synchronously', () => {
    const handle = pool.getHandle('node-a');
    expect(handle.getStatus()).toBe('idle');
    expect(handle.getSocket()).toBeNull();

    const statuses: NodeConnectionStatus[] = [];
    const nodeEvents: ServerEvent[] = [];
    const globalEvents: Array<{ nodeId: string; event: ServerEvent }> = [];

    handle.subscribeStatus((status) => statuses.push(status));
    handle.subscribe((event) => nodeEvents.push(event));
    pool.onEvent((nodeId, event) => globalEvents.push({ nodeId, event }));

    const release1 = handle.acquire();
    const release2 = pool.acquire('node-a');

    expect(sockets).toHaveLength(1);
    expect(sockets[0].url).toBe('ws://portal.local/cloudcli/node-a/ws');
    expect(pool.getOpenConnectionCount()).toBe(1);
    expect(handle.getStatus()).toBe('connecting');
    expect(handle.send({ kind: 'ping' })).toBe(false);

    sockets[0].emitOpen();
    expect(handle.getStatus()).toBe('connected');
    expect(handle.getSocket()).toBe(sockets[0] as unknown as WebSocket);
    expect(statuses).toEqual(['connecting', 'connected']);
    // First open must NOT emit websocket_reconnected
    expect(nodeEvents).toHaveLength(0);

    expect(handle.send({ kind: 'chat', text: 'hello' })).toBe(true);
    expect(sockets[0].sent).toEqual([JSON.stringify({ kind: 'chat', text: 'hello' })]);

    // Back-to-back frames are dispatched synchronously without coalescing
    sockets[0].emitMessage({ kind: 'text_delta', sessionId: 's1', delta: 'A' });
    sockets[0].emitMessage({ kind: 'text_delta', sessionId: 's1', delta: 'B' });

    expect(nodeEvents).toHaveLength(2);
    expect(globalEvents).toHaveLength(2);
    expect(globalEvents[0].nodeId).toBe('node-a');

    // Reconnect emits synthetic websocket_reconnected once connected again
    handle.reconnect();
    expect(sockets).toHaveLength(2);
    sockets[1].emitOpen();
    expect(nodeEvents).toHaveLength(3);
    expect((nodeEvents[2] as Record<string, unknown>).kind).toBe('websocket_reconnected');

    release1();
    release2();
  });

  it('ref-counts leases, closes after idle TTL, and cancels idle close when re-acquired', () => {
    const handle = pool.getHandle('node-a');
    const release1 = handle.acquire();
    const release2 = handle.acquire();
    sockets[0].emitOpen();

    // Still 1 active lease: must not close after idle TTL
    release1();
    vi.advanceTimersByTime(2_000);
    expect(pool.getOpenConnectionCount()).toBe(1);
    expect(handle.getStatus()).toBe('connected');

    // Release final lease -> grace period starts
    release2();
    vi.advanceTimersByTime(999);
    expect(pool.getOpenConnectionCount()).toBe(1);

    // Re-acquiring before TTL expires cancels the close
    const release3 = handle.acquire();
    vi.advanceTimersByTime(2_000);
    expect(pool.getOpenConnectionCount()).toBe(1);
    expect(sockets[0].closeCount).toBe(0);

    // Release again and let TTL expire
    release3();
    vi.advanceTimersByTime(1_000);
    expect(pool.getOpenConnectionCount()).toBe(0);
    expect(sockets[0].closeCount).toBe(1);
    expect(handle.getStatus()).toBe('idle');
  });

  it('keeps connections alive while hasActiveRuns is true and schedules idle close once runs finish', () => {
    const release = pool.acquire('node-a');
    sockets[0].emitOpen();
    pool.setNodeActiveRuns('node-a', true);

    release();
    vi.advanceTimersByTime(5_000);
    expect(pool.getOpenConnectionCount()).toBe(1);
    expect(sockets[0].closeCount).toBe(0);

    pool.setNodeActiveRuns('node-a', false);
    vi.advanceTimersByTime(1_000);
    expect(pool.getOpenConnectionCount()).toBe(0);
    expect(sockets[0].closeCount).toBe(1);
  });

  it('evicts the oldest idle LRU socket at maxConnections and never evicts active or running/waiting nodes', () => {
    const releaseA = pool.acquire('node-a');
    sockets[0].emitOpen();
    const releaseB = pool.acquire('node-b');
    sockets[1].emitOpen();

    // Release both so both are idle (refCount=0); touch node-b via setActiveNode? No, release order: node-a older than node-b
    releaseA();
    releaseB();

    const releaseC = pool.acquire('node-c');
    sockets[2].emitOpen();
    expect(pool.getHandle('node-a').getStatus()).toBe('idle');
    expect(sockets[0].closeCount).toBe(1);
    expect(pool.getHandle('node-b').getStatus()).toBe('connected');
    expect(pool.getHandle('node-c').getStatus()).toBe('connected');
    expect(pool.getOpenConnectionCount()).toBe(2);

    // Protect node-b with active runs and mark node-c as activeNodeId -> opening node-d must NOT evict either
    pool.setNodeActiveRuns('node-b', true);
    pool.setActiveNode('node-c');
    const releaseD = pool.acquire('node-d');
    sockets[3].emitOpen();

    expect(pool.getHandle('node-b').getStatus()).toBe('connected');
    expect(pool.getHandle('node-c').getStatus()).toBe('connected');
    expect(pool.getHandle('node-d').getStatus()).toBe('connected');
    expect(pool.getOpenConnectionCount()).toBe(3);

    releaseC();
    releaseD();
  });

  it('isolates per-node faults and applies exponential backoff capped at backoffMaxMs', () => {
    const releaseA = pool.acquire('node-a');
    const releaseB = pool.acquire('node-b');
    sockets[0].emitOpen();
    sockets[1].emitOpen();

    const nodeBEvents: ServerEvent[] = [];
    pool.getHandle('node-b').subscribe((event) => nodeBEvents.push(event));

    // node-a drops unexpectedly -> node-b unaffected
    sockets[0].emitClose();
    expect(pool.getHandle('node-a').getStatus()).toBe('disconnected');
    expect(pool.getHandle('node-b').getStatus()).toBe('connected');

    sockets[1].emitMessage({ kind: 'text_delta', sessionId: 's-b', delta: 'ok' });
    expect(nodeBEvents).toHaveLength(1);

    // Retry 1 after 200ms
    vi.advanceTimersByTime(199);
    expect(sockets).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(3);
    expect(sockets[2].url).toBe('ws://portal.local/cloudcli/node-a/ws');

    // Retry 1 fails via close -> Retry 2 after 400ms
    sockets[2].emitClose();
    vi.advanceTimersByTime(399);
    expect(sockets).toHaveLength(3);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(4);

    // Retry 2 times out after connectTimeoutMs (500ms) -> Retry 3 capped at 600ms (not 800ms)
    vi.advanceTimersByTime(500);
    expect(pool.getHandle('node-a').getStatus()).toBe('disconnected');
    vi.advanceTimersByTime(599);
    expect(sockets).toHaveLength(4);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(5);

    // Successful reconnect resets backoff back to initial 200ms
    sockets[4].emitOpen();
    expect(pool.getHandle('node-a').getStatus()).toBe('connected');
    sockets[4].emitClose();
    vi.advanceTimersByTime(200);
    expect(sockets).toHaveLength(6);

    releaseA();
    releaseB();
  });

  it('recovers active node at 0ms and staggers background nodes on visibilitychange and online events', () => {
    const bigPool = new NodeConnectionPool({
      maxConnections: 6,
      staggerReconnectMs: 100,
      resolveWsUrl: (nodeId) => `ws://portal.local/cloudcli/${nodeId}/ws`,
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws as unknown as WebSocket;
      },
    });

    try {
      bigPool.acquire('node-a');
      bigPool.acquire('node-b');
      bigPool.acquire('node-c');
      sockets[0].emitOpen();
      sockets[1].emitOpen();
      sockets[2].emitOpen();
      bigPool.setActiveNode('node-b');

      const beforeCount = sockets.length;

      // Tab goes hidden then visible -> node-b reconnects immediately (0ms), node-a at 100ms, node-c at 200ms
      setDocumentVisibility('hidden');
      document.dispatchEvent(new Event('visibilitychange'));
      setDocumentVisibility('visible');
      document.dispatchEvent(new Event('visibilitychange'));

      expect(sockets.length).toBe(beforeCount + 1);
      expect(sockets[beforeCount].url).toContain('/node-b/ws');

      vi.advanceTimersByTime(99);
      expect(sockets.length).toBe(beforeCount + 1);

      vi.advanceTimersByTime(1);
      expect(sockets.length).toBe(beforeCount + 2);
      expect(sockets[beforeCount + 1].url).toContain('/node-a/ws');

      vi.advanceTimersByTime(100);
      expect(sockets.length).toBe(beforeCount + 3);
      expect(sockets[beforeCount + 2].url).toContain('/node-c/ws');

      // online event triggers the same staggered recovery
      const beforeOnline = sockets.length;
      window.dispatchEvent(new Event('online'));
      expect(sockets.length).toBe(beforeOnline + 1);
      expect(sockets[beforeOnline].url).toContain('/node-b/ws');
    } finally {
      bigPool.dispose();
    }
  });
});

describe('NodeSessionRunBuffer', () => {
  it('tracks streaming status transitions, caps ring buffer, and emits activity/active-runs notifications', () => {
    const activityUpdates: NodeSessionActivityUpdate[] = [];
    const activeFlags: boolean[] = [];
    const socketListenerRef: { current: ((event: ServerEvent) => void) | null } = { current: null };

    const buffer = createNodeSessionRunBuffer({
      nodeId: 'linux-gpu',
      maxEventsPerSession: 4,
      chatSocket: {
        subscribe: (listener) => {
          socketListenerRef.current = listener;
          return () => {
            socketListenerRef.current = null;
          };
        },
      },
      onActivityUpdate: (update) => activityUpdates.push(update),
      onActiveRunsChange: (hasActive) => activeFlags.push(hasActive),
    });

    // Empty snapshot maintains stable identity across reads
    const empty1 = buffer.getSnapshot('s1');
    const empty2 = buffer.getSnapshot('s1');
    expect(empty1).toBe(empty2);
    expect(empty1.status).toBe('idle');
    expect(empty1.events).toEqual([]);
    expect(buffer.hasRunningOrWaiting()).toBe(false);

    const notifyCount = vi.fn();
    const unsub = buffer.subscribe('s1', notifyCount);

    // Events without sessionId are ignored
    buffer.pushEvent({ kind: 'ping' } as unknown as ServerEvent);
    expect(notifyCount).not.toHaveBeenCalled();

    // Streaming delta via chatSocket transitions idle -> running
    socketListenerRef.current?.({ kind: 'text_delta', sessionId: 's1', text: 'hi' } as unknown as ServerEvent);
    expect(buffer.getSnapshot('s1').status).toBe('running');
    expect(buffer.hasRunningOrWaiting()).toBe(true);
    expect(buffer.getActiveSessionIds()).toEqual(['s1']);
    expect(activeFlags).toEqual([true]);

    // Permission request transitions running -> waiting
    buffer.pushEvent({ kind: 'permission_request', session_id: 's1' } as unknown as ServerEvent);
    expect(buffer.getSnapshot('s1')).toMatchObject({
      status: 'waiting',
      waitingForUser: true,
      waitingKind: 'permission',
    });

    // Ask user question sets waitingKind='question'
    buffer.pushEvent({ kind: 'ask_user_question', session: { id: 's1' } } as unknown as ServerEvent);
    expect(buffer.getSnapshot('s1').waitingKind).toBe('question');

    // Permission resolved transitions waiting -> running
    buffer.pushEvent({ kind: 'permission_resolved', sessionId: 's1' } as unknown as ServerEvent);
    expect(buffer.getSnapshot('s1')).toMatchObject({
      status: 'running',
      waitingForUser: false,
      waitingKind: undefined,
    });

    // Pushing 2 more events enforces maxEventsPerSession = 4
    buffer.pushEvent({ kind: 'text_delta', sessionId: 's1', seq: 5 } as unknown as ServerEvent);
    buffer.pushEvent({ kind: 'run_completed', sessionId: 's1', outcome: 'completed' } as unknown as ServerEvent);

    const finalSnap = buffer.getSnapshot('s1');
    expect(finalSnap.revision).toBe(6);
    expect(finalSnap.events).toHaveLength(4);
    expect(finalSnap.status).toBe('idle');
    expect(finalSnap.outcome).toBe('completed');
    expect(typeof finalSnap.turnEndedAt).toBe('number');
    expect(buffer.hasRunningOrWaiting()).toBe(false);
    expect(activeFlags).toEqual([true, false]);
    expect(activityUpdates.length).toBeGreaterThanOrEqual(4);
    expect(notifyCount).toHaveBeenCalledTimes(6);

    // Background completion and chat.status handling
    buffer.pushEvent({ kind: 'run_completed', sessionId: 's2', background: true } as unknown as ServerEvent);
    expect(buffer.getSnapshot('s2').status).toBe('background');

    buffer.pushEvent({ kind: 'chat.status', sessionId: 's2', status: 'running' } as unknown as ServerEvent);
    expect(buffer.hasRunningOrWaiting()).toBe(true);
    buffer.clear('s2');
    expect(buffer.getSnapshot('s2').status).toBe('idle');
    expect(buffer.hasRunningOrWaiting()).toBe(false);

    // Dispose unsubscribes socket and resets active flag
    buffer.pushEvent({ kind: 'text_delta', sessionId: 's3' } as unknown as ServerEvent);
    expect(buffer.hasRunningOrWaiting()).toBe(true);
    unsub();
    buffer.dispose();
    expect(socketListenerRef.current).toBeNull();
    expect(activeFlags[activeFlags.length - 1]).toBe(false);
  });
});

describe('createNodeTransport & createNodeTransportRegistry', () => {
  const originalWebSocket = globalThis.WebSocket;
  const originalEventSource = globalThis.EventSource;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    globalThis.WebSocket = originalWebSocket;
    globalThis.EventSource = originalEventSource;
    globalThis.fetch = originalFetch;
    delete (window as { __CLOUDCLI_BASE_PATH__?: string }).__CLOUDCLI_BASE_PATH__;
    localStorage.clear();
  });

  it('validates nodeIds and builds gateway base paths and WS URLs', () => {
    expect(resolveNodeBasePath('linux-gpu_1')).toBe('/cloudcli/linux-gpu_1/');
    expect(resolveNodeBasePath('mac-1', '/gw/cloudcli/')).toBe('/gw/cloudcli/mac-1/');
    expect(() => resolveNodeBasePath('../escape')).toThrow('Invalid nodeId');
    expect(() => resolveNodeBasePath('a/b')).toThrow('Invalid nodeId');
    expect(() => resolveNodeBasePath('')).toThrow('Invalid nodeId');

    const ssoUrl = resolveNodeWsUrl('/cloudcli/linux-gpu/', '/ws', true);
    expect(ssoUrl).toBe(`ws://${window.location.host}/cloudcli/linux-gpu/ws`);

    // Non-SSO without stored token returns null
    expect(resolveNodeWsUrl('/cloudcli/linux-gpu/', '/ws', false)).toBeNull();
  });

  it('isolates drafts, preferences, storage keys, and runBuffer per node while sharing one connection pool', async () => {
    const createdSockets: FakeWebSocket[] = [];
    const fetchSpy = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const shellSockets: FakeWebSocket[] = [];
    globalThis.WebSocket = class extends FakeWebSocket {
      constructor(url: string) {
        super(url);
        shellSockets.push(this);
      }
    } as unknown as typeof WebSocket;
    globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;

    const registry = createNodeTransportRegistry({
      isPortalSso: true,
      poolOptions: {
        createWebSocket: (url) => {
          const ws = new FakeWebSocket(url);
          createdSockets.push(ws);
          return ws as unknown as WebSocket;
        },
      },
    });

    try {
      const nodeA = registry.getTransport('node-a', { nodeName: 'Linux GPU' });
      const nodeB = registry.getTransport('node-b', { nodeName: 'Mac Studio' });

      // Cached identity per nodeId
      expect(registry.getTransport('node-a')).toBe(nodeA);
      expect(registry.hasTransport('node-a')).toBe(true);
      expect(registry.hasTransport('node-c')).toBe(false);
      expect(registry.listNodeIds()).toEqual(['node-a', 'node-b']);

      // Isolated URLs and storage keys
      expect(nodeA.resolveUrl('/api/projects')).toBe('/cloudcli/node-a/api/projects');
      expect(nodeB.resolveUrl('/api/projects')).toBe('/cloudcli/node-b/api/projects');
      expect(nodeA.storageKey('chat-drafts')).not.toBe(nodeB.storageKey('chat-drafts'));

      // Isolated drafts
      nodeA.drafts.writeDraftText('s1', 'draft on A');
      nodeB.drafts.writeDraftText('s1', 'draft on B');
      expect(nodeA.drafts.readDraftText('s1')).toBe('draft on A');
      expect(nodeB.drafts.readDraftText('s1')).toBe('draft on B');

      // Isolated node-scoped preferences
      nodeA.preferences.write('tasksEnabled', true);
      nodeB.preferences.write('tasksEnabled', false);
      expect(nodeA.preferences.read('tasksEnabled', false)).toBe(true);
      expect(nodeB.preferences.read('tasksEnabled', true)).toBe(false);

      // Node-scoped fetch + cross-node delegation via options.nodeId & apiBasePath
      await nodeA.fetch('/api/sessions');
      expect(fetchSpy.mock.calls[0]?.[0]).toBe('/cloudcli/node-a/api/sessions');
      expect((fetchSpy.mock.calls[0]?.[1] as RequestInit | undefined)?.credentials).toBe('same-origin');

      await nodeA.fetch('/api/files', { nodeId: 'node-b' });
      expect(fetchSpy.mock.calls[1]?.[0]).toBe('/cloudcli/node-b/api/files');

      await nodeA.fetch('/api/files', { apiBasePath: '/cloudcli/node-b/' });
      expect(fetchSpy.mock.calls[2]?.[0]).toBe('/cloudcli/node-b/api/files');

      expect(() => nodeA.fetch('/api/files', { nodeId: '../evil' })).toThrow('Invalid file API scope');
      expect(() => nodeA.fetch('/api/files', { apiBasePath: '/evil/' })).toThrow('Invalid file API scope');

      // Shell socket is independent from pooled chatSocket; EventSource uses node basePath
      const shellWs = nodeA.openShellSocket() as unknown as FakeWebSocket;
      expect(shellWs).not.toBeNull();
      expect(shellWs.url).toBe(`ws://${window.location.host}/cloudcli/node-a/shell`);
      expect(shellSockets).toHaveLength(1);
      expect(createdSockets).toHaveLength(0);

      const sse = nodeA.openEventSource('/api/search/stream') as unknown as FakeEventSource;
      expect(sse.url).toBe('/cloudcli/node-a/api/search/stream');

      // Chat WS events populate ONLY the target node's runBuffer and update pool activeRuns
      const releaseA = nodeA.chatSocket.acquire();
      createdSockets[0].emitOpen();
      createdSockets[0].emitMessage({ kind: 'text_delta', sessionId: 'sess-1', delta: 'hi' });
      expect(nodeA.runBuffer.getSnapshot('sess-1').status).toBe('running');
      expect(nodeB.runBuffer.getSnapshot('sess-1').status).toBe('idle');

      registry.setActiveNode('node-a');
      expect(registry.getActiveNode()).toBe('node-a');
      releaseA();
    } finally {
      registry.dispose();
    }
  });

  it('supports standalone NodeTransport created directly and dynamic standalone fallback singleton', () => {
    const direct = createNodeTransport({ nodeId: 'solo-node', isPortalSso: true });
    expect(direct.basePath).toBe('/cloudcli/solo-node/');
    direct.dispose();

    const s1 = getStandaloneNodeTransport();
    const s2 = getStandaloneNodeTransport();
    expect(s1).toBe(s2);
    expect(s1.nodeId).toBe('standalone');
    (window as { __CLOUDCLI_BASE_PATH__?: string }).__CLOUDCLI_BASE_PATH__ = '/cloudcli/popout/';
    expect(s1.basePath).toBe('/cloudcli/popout/');
  });
});

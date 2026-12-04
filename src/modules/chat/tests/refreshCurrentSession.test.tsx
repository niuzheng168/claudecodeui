import { act, renderHook } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { useChatRealtimeHandlers } from '@/modules/chat/hooks/useChatRealtimeHandlers';
import { useChatSessionState } from '@/modules/chat/hooks/useChatSessionState';
import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import { WebSocketProvider, useWebSocket } from '@/shared/context/WebSocketContext';
import { useSessionProtection } from '@/shared/hooks/useSessionProtection';
import type {
  NormalizedMessage,
  PendingPermissionRequest,
  Project,
  ProjectSession,
  ServerEvent,
} from '@/shared/types';
import type * as SharedUtils from '@/shared/utils';

const historyRequest = vi.fn();
const tokenUsageRequest = vi.fn();
const auth = vi.hoisted(() => ({ isLoading: false, token: null, user: { id: 'owner' } }));

vi.mock('@/modules/auth', () => ({ useAuth: () => auth }));
vi.mock('@/shared/utils', async (importOriginal) => ({
  ...await importOriginal<typeof SharedUtils>(),
  IS_PLATFORM: true,
  playChatCompletionSound: vi.fn(),
  playNotificationSound: vi.fn(),
}));
vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      sessionMessages: (...args: unknown[]) => historyRequest(...args),
      sessionTokenUsage: (...args: unknown[]) => tokenUsageRequest(...args),
    },
  },
}));

class MockSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static sockets: MockSocket[] = [];
  readyState = MockSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: unknown[] = [];

  constructor() {
    MockSocket.sockets.push(this);
  }

  open() {
    this.readyState = MockSocket.OPEN;
    this.onopen?.();
  }

  close() {
    this.readyState = MockSocket.CLOSED;
    this.onclose?.();
  }

  send(data: string) {
    this.sent.push(JSON.parse(data));
  }

  receive(event: ServerEvent) {
    this.onmessage?.({ data: JSON.stringify(event) });
  }
}

const noop = () => {};
const project = {
  projectId: 'project',
  path: '/repo',
  fullPath: '/repo',
  displayName: 'Repo',
  isStarred: false,
} as Project;
const sessionA = { id: 'session-a', __provider: 'codex' } as ProjectSession;
const sessionB = { id: 'session-b', __provider: 'codex' } as ProjectSession;
const permissions: PendingPermissionRequest[] = [];
const wrapper = ({ children }: { children: React.ReactNode }) =>
  React.createElement(WebSocketProvider, null, children);

function textMessage(
  sessionId: string,
  id: string,
  content: string,
  role: 'user' | 'assistant' = 'assistant',
  timestamp = '2026-10-01T10:00:00Z',
): NormalizedMessage {
  return { id, sessionId, provider: 'codex', kind: 'text', role, content, timestamp };
}

function historyResponse(
  messages: NormalizedMessage[],
  extras: { total?: number; hasMore?: boolean; tokenUsage?: Record<string, unknown> | null } = {},
) {
  return {
    ok: true,
    json: async () => ({
      data: {
        messages,
        total: extras.total ?? messages.length,
        hasMore: extras.hasMore ?? false,
        ...(extras.tokenUsage !== undefined ? { tokenUsage: extras.tokenUsage } : {}),
      },
    }),
  };
}

async function setup(initialSession: ProjectSession | null = sessionA) {
  const statusCheckSentAtRef = { current: new Map<string, number>() };
  const lastSeqRef = { current: new Map<string, number>() };
  const watchedRunSessionsRef = { current: new Set<string>() };
  const pendingReplayResetSessionsRef = { current: new Set<string>() };
  const streamTimerRef = { current: null as number | null };
  const accumulatedStreamRef = { current: '' };
  const resetStreamingState = () => {
    if (streamTimerRef.current) {
      clearTimeout(streamTimerRef.current);
      streamTimerRef.current = null;
    }
    accumulatedStreamRef.current = '';
  };

  const view = renderHook(
    ({ isActive, session }: { isActive: boolean; session: ProjectSession | null }) => {
      const socket = useWebSocket();
      const store = useSessionStore();
      const activity = useSessionProtection();
      const state = useChatSessionState({
        isActive,
        selectedProject: project,
        selectedSession: session,
        ws: socket.ws,
        sendMessage: socket.sendMessage,
        resetStreamingState,
        statusCheckSentAtRef,
        lastSeqRef,
        watchedRunSessionsRef,
        pendingReplayResetSessionsRef,
        sessionStore: store,
        processingSessions: activity.processingSessions,
        onSessionIdle: activity.markSessionIdle,
      });
      useChatRealtimeHandlers({
        isActive,
        subscribe: socket.subscribe,
        provider: 'codex',
        selectedSession: session,
        currentSessionId: state.currentSessionId,
        setTokenBudget: state.setTokenBudget,
        pendingPermissionRequests: permissions,
        setPendingPermissionRequests: noop,
        streamTimerRef,
        accumulatedStreamRef,
        lastSeqRef,
        statusCheckSentAtRef,
        watchedRunSessionsRef,
        pendingReplayResetSessionsRef,
        onSessionProcessing: activity.markSessionProcessing,
        onSessionIdle: activity.markSessionIdle,
        requestLatestMessages: state.requestLatestMessages,
        sessionStore: store,
      });
      return { state, socket, store };
    },
    { wrapper, initialProps: { isActive: true, session: initialSession } },
  );

  await act(async () => {
    MockSocket.sockets[0].open();
  });

  return view;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', MockSocket);
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('cancelAnimationFrame', noop);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  MockSocket.sockets = [];
  historyRequest.mockReset().mockResolvedValue(
    historyResponse([textMessage('session-a', 'm1', 'Hello', 'user')]),
  );
  tokenUsageRequest.mockReset().mockResolvedValue({
    ok: true,
    json: async () => ({ data: { used: 120, total: 1000 } }),
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('refreshes only the currently open session, clearing stale realtime rows without touching other sessions', async () => {
  const { result, unmount } = await setup(sessionA);

  // Seed a second cached session (session-b) plus a stale realtime error on session-a.
  await act(async () => {
    historyRequest.mockResolvedValueOnce(
      historyResponse([textMessage('session-b', 'b1', 'Other session message', 'user')]),
    );
    await result.current.store.fetchFromServer(sessionB.id, { limit: 20, offset: 0 });
    result.current.store.appendRealtime(sessionA.id, {
      id: 'stale-err',
      sessionId: sessionA.id,
      provider: 'codex',
      kind: 'error',
      content: 'Stale transient error',
      timestamp: '2026-10-01T10:01:00Z',
    });
  });

  expect(result.current.store.getMessages(sessionA.id).map((m) => m.content)).toEqual([
    'Hello',
    'Stale transient error',
  ]);
  expect(result.current.store.getMessages(sessionB.id).map((m) => m.content)).toEqual([
    'Other session message',
  ]);

  const ws = MockSocket.sockets[0];
  ws.sent = [];
  historyRequest.mockClear();
  historyRequest.mockResolvedValueOnce(
    historyResponse([
      textMessage('session-a', 'm1', 'Hello', 'user', '2026-10-01T10:00:00Z'),
      textMessage('session-a', 'm2', 'Fresh server reply', 'assistant', '2026-10-01T10:02:00Z'),
    ]),
  );

  await act(async () => {
    await result.current.state.refreshCurrentSession();
  });

  // Only session-a was fetched and re-subscribed; session-b remained untouched.
  expect(historyRequest).toHaveBeenCalledTimes(1);
  expect(historyRequest.mock.calls[0].slice(0, 2)).toEqual(['session-a', { limit: 20, offset: 0 }]);
  expect(ws.sent).toEqual([
    { type: 'chat.subscribe', sessions: [{ sessionId: 'session-a', lastSeq: 0 }] },
  ]);
  expect(result.current.store.getMessages(sessionA.id).map((m) => m.content)).toEqual([
    'Hello',
    'Fresh server reply',
  ]);
  expect(result.current.store.getMessages(sessionB.id).map((m) => m.content)).toEqual([
    'Other session message',
  ]);
  // Token usage fell back to sessionTokenUsage when history omitted tokenUsage.
  expect(result.current.state.tokenBudget).toEqual({ used: 120, total: 1000 });
  unmount();
});

test('re-subscribes from lastSeq 0 and resets stream buffer on chat_subscribed so live replay does not duplicate text', async () => {
  const { result, unmount } = await setup(sessionA);
  const ws = MockSocket.sockets[0];

  // Simulate an active stream already buffered at seq 5.
  act(() => {
    ws.receive({ kind: 'chat_subscribed', sessionId: 'session-a', isProcessing: true });
    ws.receive({ kind: 'stream_delta', sessionId: 'session-a', seq: 5, content: 'Partial ' });
    vi.advanceTimersByTime(100);
  });
  expect(result.current.store.getMessages(sessionA.id).some((m) => m.content === 'Partial ')).toBe(true);

  ws.sent = [];
  historyRequest.mockResolvedValueOnce(
    historyResponse([textMessage('session-a', 'm1', 'Hello', 'user')]),
  );

  await act(async () => {
    await result.current.state.refreshCurrentSession();
  });

  expect(ws.sent).toEqual([
    { type: 'chat.subscribe', sessions: [{ sessionId: 'session-a', lastSeq: 0 }] },
  ]);

  // Server acknowledges subscribe and replays the full live stream from seq 1.
  act(() => {
    ws.receive({ kind: 'chat_subscribed', sessionId: 'session-a', isProcessing: true });
    ws.receive({ kind: 'stream_delta', sessionId: 'session-a', seq: 1, content: 'Partial ' });
    ws.receive({ kind: 'stream_delta', sessionId: 'session-a', seq: 2, content: 'replay' });
    vi.advanceTimersByTime(100);
  });

  const streamRows = result.current.store
    .getMessages(sessionA.id)
    .filter((m) => m.kind === 'stream_delta');
  expect(streamRows).toHaveLength(1);
  expect(streamRows[0].content).toBe('Partial replay');
  unmount();
});

test('preserves existing messages and surfaces historyError when manual refresh fails', async () => {
  const { result, unmount } = await setup(sessionA);
  const ws = MockSocket.sockets[0];
  ws.sent = [];

  historyRequest.mockRejectedValueOnce(new Error('HTTP 503'));

  await act(async () => {
    await result.current.state.refreshCurrentSession();
  });

  expect(result.current.state.historyError).toBe('HTTP 503');
  expect(result.current.store.getMessages(sessionA.id).map((m) => m.content)).toEqual(['Hello']);
  expect(ws.sent).toEqual([]);
  unmount();
});

test('uses tokenUsage from the history payload directly without calling sessionTokenUsage', async () => {
  const { result, unmount } = await setup(sessionA);
  tokenUsageRequest.mockClear();

  historyRequest.mockResolvedValueOnce(
    historyResponse(
      [textMessage('session-a', 'm1', 'Hello', 'user')],
      { tokenUsage: { used: 450, total: 2000 } },
    ),
  );

  await act(async () => {
    await result.current.state.refreshCurrentSession();
  });

  expect(tokenUsageRequest).not.toHaveBeenCalled();
  expect(result.current.state.tokenBudget).toEqual({ used: 450, total: 2000 });
  unmount();
});

test('deduplicates concurrent refreshes for the same session and is a no-op with no open session', async () => {
  const noSessionView = await setup(null);
  historyRequest.mockClear();
  await act(async () => {
    await noSessionView.result.current.state.refreshCurrentSession();
  });
  expect(historyRequest).not.toHaveBeenCalled();
  noSessionView.unmount();

  MockSocket.sockets = [];
  historyRequest.mockReset().mockResolvedValue(
    historyResponse([textMessage('session-a', 'm1', 'Hello', 'user')]),
  );
  const { result, unmount } = await setup(sessionA);
  historyRequest.mockClear();

  let resolveFetch!: (value: ReturnType<typeof historyResponse>) => void;
  historyRequest.mockImplementationOnce(
    () => new Promise((resolve) => {
      resolveFetch = resolve;
    }),
  );

  let first!: Promise<void>;
  let second!: Promise<void>;
  await act(async () => {
    first = result.current.state.refreshCurrentSession();
    second = result.current.state.refreshCurrentSession();
    await Promise.resolve();
  });

  expect(historyRequest).toHaveBeenCalledTimes(1);

  await act(async () => {
    resolveFetch(historyResponse([textMessage('session-a', 'm1', 'Hello', 'user')]));
    await Promise.all([first, second]);
  });

  expect(historyRequest).toHaveBeenCalledTimes(1);
  unmount();
});

test('WebSocketContext.reconnect opens a replacement socket when the socket is down', async () => {
  const { result, unmount } = await setup(sessionA);
  expect(MockSocket.sockets).toHaveLength(1);

  act(() => {
    MockSocket.sockets[0].close();
  });
  expect(result.current.socket.isConnected).toBe(false);

  act(() => {
    result.current.socket.reconnect?.();
  });

  expect(MockSocket.sockets).toHaveLength(2);
  await act(async () => {
    MockSocket.sockets[1].open();
  });
  expect(result.current.socket.isConnected).toBe(true);
  unmount();
});

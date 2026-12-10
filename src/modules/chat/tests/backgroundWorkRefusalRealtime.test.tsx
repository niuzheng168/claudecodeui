import assert from 'node:assert/strict';

import { renderHook } from '@testing-library/react';
import { test } from 'vitest';

import { useChatRealtimeHandlers } from '@/modules/chat/hooks/useChatRealtimeHandlers';
import type { ServerEvent, ProjectSession } from '@/shared/types';
import type { SessionStore } from '@/modules/chat/hooks/useSessionStore';

/**
 * A Claude turn the node refused because it needs a new process, which would
 * stop the session's background work, reaches the composer with the id of the
 * refused send, so the composer can offer to resend that send anyway.
 */

const renderHandlers = () => {
  let listener: ((event: ServerEvent) => void) | null = null;
  const refusals: Array<[string, string | null]> = [];

  renderHook(() => useChatRealtimeHandlers({
    isActive: true,
    subscribe: (fn) => {
      listener = fn;
      return () => { listener = null; };
    },
    provider: 'claude',
    selectedSession: { id: 'viewed-session' } as ProjectSession,
    currentSessionId: 'viewed-session',
    setTokenBudget: () => {},
    pendingPermissionRequests: [],
    setPendingPermissionRequests: () => {},
    streamTimerRef: { current: null },
    accumulatedStreamRef: { current: '' },
    lastSeqRef: { current: new Map() },
    statusCheckSentAtRef: { current: new Map() },
    requestLatestMessages: async () => {},
    sessionStore: { appendRealtime: () => {} } as unknown as SessionStore,
    onBackgroundWorkRefusal: (sessionId, messageId) => { refusals.push([sessionId, messageId]); },
  }));

  const dispatch = (event: ServerEvent) => listener?.(event);
  return { dispatch, refusals };
};

const errorEvent = (fields: Record<string, unknown>): ServerEvent => ({
  kind: 'error',
  content: 'This message needs a new Claude Code process. Your message was not sent.',
  sessionId: 'viewed-session',
  ...fields,
} as unknown as ServerEvent);

test('a refusal over background work names the refused send to the composer', () => {
  const { dispatch, refusals } = renderHandlers();

  dispatch(errorEvent({ code: 'CLAUDE_BACKGROUND_WORK_RUNNING', backgroundWork: { messageId: 'send-1' } }));

  assert.deepEqual(refusals, [['viewed-session', 'send-1']]);
});

test('other errors are not taken for one', () => {
  const { dispatch, refusals } = renderHandlers();

  dispatch(errorEvent({ content: 'Something else went wrong' }));
  dispatch(errorEvent({ code: 'CLAUDE_SESSION_OPEN_ELSEWHERE', takeOver: { canTakeOver: true, pid: 1, entrypoint: 'cli', messageId: 'send-2' } }));

  assert.deepEqual(refusals, []);
});

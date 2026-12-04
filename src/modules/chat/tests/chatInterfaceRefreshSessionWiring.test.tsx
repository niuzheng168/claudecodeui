import { act, render } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';

import '@/modules/i18n';
import { PaletteOpsProvider, usePaletteOps } from '@/modules/command-palette';
import type { Project, ProjectSession } from '@/shared/types';

type PaletteOps = ReturnType<typeof usePaletteOps>;

const harness = vi.hoisted(() => ({
  sessionId: 'session-main',
  reconnect: vi.fn(),
  refreshSessionState: vi.fn(async () => {}),
  refreshScheduledMessages: vi.fn(async () => {}),
  refreshSessionGoal: vi.fn(),
  refreshSessionSwarm: vi.fn(),
}));

vi.mock('@/modules/chat/composer/useScheduledMessages', () => ({
  useScheduledMessages: () => ({
    scheduledMessages: [],
    schedule: async () => false,
    cancel: async () => {},
    refresh: harness.refreshScheduledMessages,
  }),
}));
vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => ({
    subscribe: () => () => {},
    isConnected: true,
    reconnect: harness.reconnect,
  }),
}));
vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useProcessingSessions: () => new Map(),
  useSessionProtectionActions: () => ({
    markSessionProcessing: () => {},
    markSessionIdle: () => {},
    markSessionBackground: () => {},
    getSessionActivity: () => null,
  }),
}));
vi.mock('@/modules/auth', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/modules/chat/hooks/useChatSteering', () => ({ useChatSteering: () => ({}) }));
vi.mock('@/modules/chat/hooks/useSessionGoal', () => ({
  useSessionGoal: () => ({
    goal: null,
    loading: false,
    error: null,
    refresh: harness.refreshSessionGoal,
  }),
}));
vi.mock('@/modules/chat/hooks/useSessionSwarm', () => ({
  useSessionSwarm: () => ({
    swarm: null,
    loading: false,
    refresh: harness.refreshSessionSwarm,
    loadMemberMessages: async () => [],
  }),
}));
vi.mock('@/modules/chat/hooks/useNewSessionWorktree', () => ({ useNewSessionWorktree: () => ({}) }));
vi.mock('@/modules/task-master', () => ({
  useTasksSettings: () => ({ tasksEnabled: false, isTaskMasterInstalled: false }),
}));
vi.mock('@/modules/chat/hooks/useChatProviderState', () => ({
  useChatProviderState: () => ({ provider: 'codex', pendingPermissionRequests: [] }),
}));
vi.mock('@/modules/chat/hooks/useChatSessionState', () => ({
  useChatSessionState: () => ({
    chatMessages: [],
    currentSessionId: harness.sessionId,
    setCurrentSessionId: () => {},
    requestLatestMessages: async () => {},
    refreshCurrentSession: harness.refreshSessionState,
  }),
}));
vi.mock('@/modules/chat/hooks/useChatRealtimeHandlers', () => ({ useChatRealtimeHandlers: () => {} }));
vi.mock('@/modules/chat/hooks/useChatComposerState', () => ({
  useChatComposerState: () => ({ input: '', setInput: () => {}, textareaRef: { current: null } }),
}));
vi.mock('@/modules/chat/hooks/useSessionStore', () => ({
  useSessionStore: () => ({ getSessionSlot: () => null }),
}));
vi.mock('@/modules/chat/transcript/ChatMessagesPane', () => ({ default: () => null }));
vi.mock('@/modules/chat/composer/ChatComposer', () => ({ default: () => null }));
vi.mock('@/modules/chat/modals/CommandResultModal', () => ({ default: () => null }));

const { default: ChatInterface } = await import('@/modules/chat/ChatInterface');

const project: Project = { projectId: 'p1', displayName: 'repo', fullPath: '/work/repo', path: '/work/repo' };
const session: ProjectSession = { id: harness.sessionId, provider: 'codex' };

function OpsProbe({ onReady }: { onReady: (ops: PaletteOps) => void }) {
  onReady(usePaletteOps());
  return null;
}

beforeEach(() => {
  harness.reconnect.mockClear();
  harness.refreshSessionState.mockClear();
  harness.refreshScheduledMessages.mockClear();
  harness.refreshSessionGoal.mockClear();
  harness.refreshSessionSwarm.mockClear();
});

test('main ChatInterface registers refreshCurrentSession and avoids reconnect when socket is open', async () => {
  let ops!: PaletteOps;
  const openSocket = { readyState: WebSocket.OPEN } as WebSocket;

  render(
    <PaletteOpsProvider>
      <OpsProbe onReady={(value) => { ops = value; }} />
      <ChatInterface
        isActive
        selectedProject={project}
        selectedSession={session}
        ws={openSocket}
        sendMessage={() => {}}
      />
      {/* Side chat must not overwrite the main session's registered refresh handler. */}
      <ChatInterface
        isActive
        variant="side"
        selectedProject={project}
        selectedSession={{ id: 'side-session', provider: 'codex' }}
        ws={null}
        sendMessage={() => {}}
      />
    </PaletteOpsProvider>,
  );

  await act(async () => {
    await ops.refreshCurrentSession();
  });

  expect(harness.reconnect).not.toHaveBeenCalled();
  expect(harness.refreshSessionState).toHaveBeenCalledTimes(1);
  expect(harness.refreshScheduledMessages).toHaveBeenCalledTimes(1);
  expect(harness.refreshSessionGoal).toHaveBeenCalledTimes(1);
  expect(harness.refreshSessionSwarm).toHaveBeenCalledTimes(1);
});

test('refreshCurrentSession reconnects the WebSocket when the socket is disconnected', async () => {
  let ops!: PaletteOps;

  render(
    <PaletteOpsProvider>
      <OpsProbe onReady={(value) => { ops = value; }} />
      <ChatInterface
        isActive
        selectedProject={project}
        selectedSession={session}
        ws={null}
        sendMessage={() => {}}
      />
    </PaletteOpsProvider>,
  );

  await act(async () => {
    await ops.refreshCurrentSession();
  });

  expect(harness.reconnect).toHaveBeenCalledTimes(1);
  expect(harness.refreshSessionState).toHaveBeenCalledTimes(1);
  expect(harness.refreshScheduledMessages).toHaveBeenCalledTimes(1);
});

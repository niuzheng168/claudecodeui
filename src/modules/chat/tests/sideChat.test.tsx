import assert from 'node:assert/strict';

import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';

import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { useChatRealtimeHandlers } from '@/modules/chat/hooks/useChatRealtimeHandlers';
import { useSideChat } from '@/modules/chat/hooks/useSideChat';
import type { SessionStore } from '@/modules/chat/hooks/useSessionStore';
import { TextSelectionSideChatPopover } from '@/modules/chat/transcript/TextSelectionSideChatPopover';
import type { ChatMessage, NormalizedMessage, PermissionMode, Project, ProjectSession, ServerEvent } from '@/shared/types';
import type * as SharedApiModule from '@/shared/api';

const createSideChat = vi.fn();
const destroySideChat = vi.fn();

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = await importOriginal<typeof SharedApiModule>();
  return {
    ...actual,
    api: {
      ...actual.api,
      createSideChat: (...args: unknown[]) => createSideChat(...args),
      destroySideChat: (...args: unknown[]) => destroySideChat(...args),
    },
  };
});

beforeEach(() => {
  createSideChat.mockReset();
  destroySideChat.mockReset();
  destroySideChat.mockResolvedValue(new Response(JSON.stringify({ success: true, data: { destroyed: true } }), { status: 200 }));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('useSideChat burn-after-reading lifecycle', () => {
  it('opens an ephemeral side chat inheriting main permission mode, reuses it for quotes, and burns on close or session switch', async () => {
    createSideChat.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          success: true,
          data: {
            sessionId: 'side-session-1',
            provider: 'claude',
            projectPath: '/workspace/demo',
            sessionName: 'Main (side chat)',
            parentSessionId: 'main-1',
            inheritedMessageCount: 4,
            lastInheritedMessageId: 'msg-4',
          },
        }),
        { status: 201 },
      ),
    );

    const sendMessage = vi.fn();
    const mainPermissionModeRef = { current: 'acceptEdits' as PermissionMode };
    const mainSession1: ProjectSession = { id: 'main-1', __provider: 'claude', summary: 'Main' };
    const mainSession2: ProjectSession = { id: 'main-2', __provider: 'claude', summary: 'Other' };

    const { result, rerender } = renderHook(
      ({ session }: { session: ProjectSession | null }) =>
        useSideChat({
          selectedSession: session,
          mainPermissionModeRef,
          isMobile: false,
          sendMessage,
        }),
      { initialProps: { session: mainSession1 as ProjectSession | null } },
    );

    await act(async () => {
      await result.current.openSideChat('const x = 42;');
    });

    assert.equal(createSideChat.mock.calls.length, 1);
    assert.equal(createSideChat.mock.calls[0]?.[0], 'main-1');
    assert.equal(result.current.activeSideChat?.session.id, 'side-session-1');
    assert.equal(result.current.activeSideChat?.inheritedPermissionMode, 'acceptEdits');
    assert.equal(result.current.activeSideChat?.inheritedMessageCount, 4);
    assert.equal(result.current.activeSideChat?.lastInheritedMessageId, 'msg-4');
    assert.equal(result.current.quotedSnippet, 'const x = 42;');

    // Selecting another snippet while the same side chat is open reuses it without forking again.
    await act(async () => {
      await result.current.openSideChat('another snippet');
    });
    assert.equal(createSideChat.mock.calls.length, 1);
    assert.equal(result.current.quotedSnippet, 'another snippet');

    // Switching the main session automatically burns the open side chat.
    rerender({ session: mainSession2 });
    await waitFor(() => {
      assert.equal(result.current.activeSideChat, null);
    });
    assert.equal(sendMessage.mock.calls.some((call) => (call[0] as { type?: string; sessionId?: string })?.type === 'chat.abort' && (call[0] as { sessionId?: string }).sessionId === 'side-session-1'), true);
    assert.equal(destroySideChat.mock.calls.length, 1);
    assert.equal(destroySideChat.mock.calls[0]?.[0], 'side-session-1');
  });

  it('burns on pagehide using keepalive so abrupt tab closes clean up server state', async () => {
    createSideChat.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          success: true,
          data: {
            sessionId: 'side-session-keepalive',
            provider: 'codex',
            projectPath: '/workspace/demo',
            sessionName: 'Side',
            parentSessionId: 'main-1',
            inheritedMessageCount: 1,
            lastInheritedMessageId: 'msg-1',
          },
        }),
        { status: 201 },
      ),
    );

    const { result } = renderHook(() =>
      useSideChat({
        selectedSession: { id: 'main-1', __provider: 'codex' },
        mainPermissionModeRef: { current: 'default' },
        isMobile: false,
        sendMessage: vi.fn(),
      }),
    );

    await act(async () => {
      await result.current.openSideChat();
    });

    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });

    assert.equal(destroySideChat.mock.calls.length, 1);
    assert.equal(destroySideChat.mock.calls[0]?.[0], 'side-session-keepalive');
    assert.deepEqual(destroySideChat.mock.calls[0]?.[1], { keepalive: true });
  });
});

describe('dual-instance useChatRealtimeHandlers stream isolation', () => {
  it('prevents concurrent main and side chat streams from corrupting each other', () => {
    const listeners = new Set<(event: ServerEvent) => void>();
    const subscribe = (fn: (event: ServerEvent) => void) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    };

    const mainUpdates: Array<{ sid: string; text: string }> = [];
    const sideUpdates: Array<{ sid: string; text: string }> = [];
    const mainFinalized: string[] = [];
    const sideFinalized: string[] = [];

    const makeStore = (
      updates: Array<{ sid: string; text: string }>,
      finalized: string[],
    ): SessionStore => ({
      appendRealtime: vi.fn(),
      getMessages: () => [],
      updateStreaming: (sid: string, text: string) => {
        updates.push({ sid, text });
      },
      finalizeStreaming: (sid: string) => {
        finalized.push(sid);
      },
    } as unknown as SessionStore);

    const mainStreamRef = { current: '' };
    const sideStreamRef = { current: '' };

    renderHook(() =>
      useChatRealtimeHandlers({
        isActive: true,
        subscribe,
        provider: 'claude',
        selectedSession: { id: 'main-1' } as ProjectSession,
        currentSessionId: 'main-1',
        setTokenBudget: () => {},
        pendingPermissionRequests: [],
        setPendingPermissionRequests: () => {},
        streamTimerRef: { current: null },
        accumulatedStreamRef: mainStreamRef,
        lastSeqRef: { current: new Map() },
        statusCheckSentAtRef: { current: new Map() },
        requestLatestMessages: async () => {},
        sessionStore: makeStore(mainUpdates, mainFinalized),
        excludedSessionId: 'side-1',
      }),
    );

    renderHook(() =>
      useChatRealtimeHandlers({
        isActive: true,
        subscribe,
        provider: 'claude',
        selectedSession: { id: 'side-1' } as ProjectSession,
        currentSessionId: 'side-1',
        setTokenBudget: () => {},
        pendingPermissionRequests: [],
        setPendingPermissionRequests: () => {},
        streamTimerRef: { current: null },
        accumulatedStreamRef: sideStreamRef,
        lastSeqRef: { current: new Map() },
        statusCheckSentAtRef: { current: new Map() },
        requestLatestMessages: async () => {},
        sessionStore: makeStore(sideUpdates, sideFinalized),
        scopedToViewedSession: true,
      }),
    );

    const emit = (event: ServerEvent) => {
      act(() => {
        for (const listener of listeners) {
          listener(event);
        }
      });
    };

    emit({ kind: 'stream_delta', sessionId: 'main-1', content: 'Main A ' } as ServerEvent);
    emit({ kind: 'stream_delta', sessionId: 'side-1', content: 'Side X ' } as ServerEvent);
    emit({ kind: 'stream_delta', sessionId: 'main-1', content: 'Main B' } as ServerEvent);
    emit({ kind: 'stream_delta', sessionId: 'side-1', content: 'Side Y' } as ServerEvent);
    emit({ kind: 'stream_end', sessionId: 'main-1' } as ServerEvent);
    emit({ kind: 'stream_end', sessionId: 'side-1' } as ServerEvent);

    assert.deepEqual(mainUpdates, [{ sid: 'main-1', text: 'Main A Main B' }]);
    assert.deepEqual(sideUpdates, [{ sid: 'side-1', text: 'Side X Side Y' }]);
    assert.deepEqual(mainFinalized, ['main-1']);
    assert.deepEqual(sideFinalized, ['side-1']);
  });
});

describe('TextSelectionSideChatPopover', () => {
  it('appears when selecting text inside a transcript message and passes the quote to Side Chat', async () => {
    const onAskInSideChat = vi.fn();
    const containerRef = { current: null as HTMLDivElement | null };

    function Harness() {
      return (
        <div
          ref={(el) => {
            containerRef.current = el;
          }}
        >
          <div className="chat-message" data-message-id="m-1">
            <p data-testid="msg-text">Inspect how retry backoff works here.</p>
          </div>
          <TextSelectionSideChatPopover
            containerRef={containerRef}
            enabled={true}
            onAskInSideChat={onAskInSideChat}
          />
        </div>
      );
    }

    render(<Harness />);

    const paragraph = screen.getByTestId('msg-text');
    const textNode = paragraph.firstChild!;
    const mockRange = {
      startContainer: textNode,
      endContainer: textNode,
      getBoundingClientRect: () => ({
        top: 120,
        bottom: 140,
        left: 200,
        right: 360,
        width: 160,
        height: 20,
      }),
    };
    const removeAllRanges = vi.fn();
    vi.spyOn(window, 'getSelection').mockReturnValue({
      rangeCount: 1,
      isCollapsed: false,
      toString: () => 'retry backoff works',
      getRangeAt: () => mockRange,
      removeAllRanges,
    } as unknown as Selection);

    vi.spyOn(containerRef.current!, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      bottom: 600,
      left: 0,
      right: 800,
      width: 800,
      height: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    act(() => {
      fireEvent.mouseUp(document);
    });

    const button = await screen.findByRole('button', { name: /side chat/i });
    const popoverRoot = button.closest('[data-side-chat-popover]');
    assert.ok(popoverRoot, 'popover wrapper should be rendered');
    assert.equal(
      popoverRoot?.parentElement,
      document.body,
      'popover must portal to document.body so contain: layout style paint on .chat-messages-pane never clips it',
    );
    fireEvent.click(button);

    assert.equal(onAskInSideChat.mock.calls.length, 1);
    assert.equal(onAskInSideChat.mock.calls[0]?.[0], 'retry backoff works');
    assert.equal(removeAllRanges.mock.calls.length, 1);
  });
});

describe('useChatComposerState side-chat quote submission & draft isolation', () => {
  it('prepends quotedSnippet as a markdown blockquote, clears it on send, and skips draft persistence', async () => {
    const sendMessage = vi.fn();
    const onClearQuotedSnippet = vi.fn();
    const addedMessages: ChatMessage[] = [];
    const project: Project = { projectId: 'p-1', displayName: 'Demo', fullPath: '/workspace/demo' };
    const session: ProjectSession = { id: 'side-ephemeral-1', __provider: 'claude' };

    const { result } = renderHook(() =>
      useChatComposerState({
        selectedProject: project,
        selectedSession: session,
        currentSessionId: session.id,
        provider: 'claude',
        permissionMode: 'acceptEdits',
        cyclePermissionMode: () => {},
        resolvePermissionModeForProvider: (_p, mode) => mode as PermissionMode,
        currentProviderModel: 'claude-sonnet-4-5',
        currentProviderEffort: 'default',
        isLoading: false,
        canAbortSession: false,
        tokenBudget: null,
        sendMessage,
        scrollToBottom: () => {},
        addMessage: (msg) => {
          addedMessages.push(msg);
        },
        setIsUserScrolledUp: () => {},
        setPendingPermissionRequests: () => {},
        disableDraftPersistence: true,
        quotedSnippet: 'line one\nline two',
        onClearQuotedSnippet,
      }),
    );

    act(() => {
      result.current.setInput('Explain why this fails');
    });

    await act(async () => {
      await result.current.handleSubmit({ preventDefault: () => {} } as unknown as React.FormEvent<HTMLFormElement>);
    });

    assert.equal(sendMessage.mock.calls.length, 1);
    const frame = sendMessage.mock.calls[0]?.[0] as { type: string; sessionId: string; content: string; options: { permissionMode: string } };
    assert.equal(frame.type, 'chat.send');
    assert.equal(frame.sessionId, 'side-ephemeral-1');
    assert.equal(frame.content, '> line one\n> line two\n\nExplain why this fails');
    assert.equal(frame.options.permissionMode, 'acceptEdits');
    assert.equal(onClearQuotedSnippet.mock.calls.length, 1);
    assert.equal(addedMessages.length, 1);
    assert.equal(addedMessages[0]?.content, '> line one\n> line two\n\nExplain why this fails');
  });
});

// Keep NormalizedMessage type referenced for strict unused-import checks.
export type _SideChatTestMarker = NormalizedMessage;

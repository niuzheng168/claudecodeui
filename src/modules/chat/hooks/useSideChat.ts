import { useCallback, useEffect, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent } from 'react';

import { useNodeApi } from '@/shared/transport';
import type { LLMProvider, PermissionMode, ProjectSession } from '@/shared/types';

export type ActiveSideChat = {
  session: ProjectSession;
  sourceSessionId: string;
  inheritedPermissionMode: PermissionMode;
  inheritedMessageCount: number;
  lastInheritedMessageId: string | null;
};

type UseSideChatOptions = {
  selectedSession: ProjectSession | null;
  mainPermissionModeRef: React.MutableRefObject<PermissionMode>;
  isMobile: boolean;
  sendMessage: (message: unknown) => void;
  initialWidth?: number;
};

type CreateSideChatApiResponse = {
  success?: boolean;
  data?: {
    sessionId?: string;
    provider?: LLMProvider;
    projectPath?: string;
    sessionName?: string;
    parentSessionId?: string | null;
    inheritedMessageCount?: number;
    lastInheritedMessageId?: string | null;
  };
  error?: { message?: string } | string;
};

const SIDE_CHAT_WIDTH_STORAGE_KEY = 'codey:side-chat-width';
const DEFAULT_SIDE_CHAT_WIDTH = 440;
const MIN_SIDE_CHAT_WIDTH = 340;
const MAX_SIDE_CHAT_RATIO = 0.65;

function readInitialWidth(fallback: number): number {
  if (typeof window === 'undefined') return fallback;
  try {
    const raw = window.localStorage.getItem(SIDE_CHAT_WIDTH_STORAGE_KEY);
    const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
    if (Number.isFinite(parsed) && parsed >= MIN_SIDE_CHAT_WIDTH && parsed <= 1200) {
      return parsed;
    }
  } catch {
    // Ignore storage read errors.
  }
  return fallback;
}

/**
 * Manages the burn-after-reading Side Chat lifecycle for the active main session:
 * - Creates an ephemeral forked session via `POST /api/providers/sessions/:id/side-chat`.
 * - Tracks any quoted snippet attached from text selection in the main transcript.
 * - Destroys the side chat immediately on close, main-session switch, unmount,
 *   or browser tab close (`pagehide` with `keepalive: true`).
 * - Handles desktop drag-to-resize width state.
 */
export function useSideChat({
  selectedSession,
  mainPermissionModeRef,
  isMobile,
  sendMessage,
  initialWidth = DEFAULT_SIDE_CHAT_WIDTH,
}: UseSideChatOptions) {
  const api = useNodeApi();
  const [activeSideChat, setActiveSideChat] = useState<ActiveSideChat | null>(null);
  const [isOpening, setIsOpening] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);
  const [quotedSnippet, setQuotedSnippet] = useState<string | null>(null);
  const [focusRequest, setFocusRequest] = useState(0);
  const [panelWidth, setPanelWidth] = useState<number>(() => readInitialWidth(initialWidth));
  const [isResizing, setIsResizing] = useState(false);

  const resizeHandleRef = useRef<HTMLDivElement | null>(null);
  const activeSideChatRef = useRef<ActiveSideChat | null>(activeSideChat);
  activeSideChatRef.current = activeSideChat;
  const openSequenceRef = useRef(0);
  const selectedSessionIdRef = useRef<string | null>(selectedSession?.id ?? null);
  selectedSessionIdRef.current = selectedSession?.id ?? null;

  const burnSideChat = useCallback((sideChatSessionId: string, options: { keepalive?: boolean } = {}) => {
    if (!sideChatSessionId) return;
    // Best-effort abort over websocket first when still online so any live turn stops immediately.
    if (!options.keepalive) {
      try {
        sendMessage({ type: 'chat.abort', sessionId: sideChatSessionId });
      } catch {
        // Ignore when websocket is closed.
      }
    }
    void api.destroySideChat(sideChatSessionId, options.keepalive ? { keepalive: true } : {}).catch((error) => {
      console.error('Failed to destroy ephemeral side chat:', error);
    });
  }, [api, sendMessage]);

  const closeSideChat = useCallback(() => {
    openSequenceRef.current += 1;
    setIsOpening(false);
    setOpenError(null);
    setQuotedSnippet(null);
    const current = activeSideChatRef.current;
    if (current) {
      activeSideChatRef.current = null;
      setActiveSideChat(null);
      burnSideChat(current.session.id);
    }
  }, [burnSideChat]);

  const openSideChat = useCallback(async (quote?: string) => {
    const sourceSession = selectedSession;
    if (!sourceSession?.id) {
      return;
    }

    const normalizedQuote = typeof quote === 'string' && quote.trim() ? quote.trim() : null;
    if (normalizedQuote) {
      setQuotedSnippet(normalizedQuote);
    }

    // Reuse the currently open side chat for this main session; just focus & update quote.
    const existing = activeSideChatRef.current;
    if (existing && existing.sourceSessionId === sourceSession.id) {
      setOpenError(null);
      setFocusRequest((count) => count + 1);
      return;
    }

    // If a side chat from another session was somehow still open, burn it first.
    if (existing) {
      activeSideChatRef.current = null;
      setActiveSideChat(null);
      burnSideChat(existing.session.id);
    }

    const seq = openSequenceRef.current + 1;
    openSequenceRef.current = seq;
    setIsOpening(true);
    setOpenError(null);

    const inheritedPermissionMode = mainPermissionModeRef.current;

    try {
      const response = await api.createSideChat(sourceSession.id);
      const payload = (await response.json()) as CreateSideChatApiResponse;
      const createdId = payload?.data?.sessionId;
      if (!response.ok || payload?.success === false || !createdId) {
        const errorMessage = typeof payload?.error === 'string'
          ? payload.error
          : payload?.error?.message || `HTTP ${response.status}`;
        throw new Error(errorMessage);
      }

      // If the user closed the drawer or switched main sessions while the fork was in flight,
      // burn the newly created ephemeral session immediately so nothing leaks.
      if (openSequenceRef.current !== seq || selectedSessionIdRef.current !== sourceSession.id) {
        burnSideChat(createdId);
        return;
      }

      const sideProvider = payload.data?.provider ?? sourceSession.__provider ?? sourceSession.provider ?? 'claude';
      const createdSession: ProjectSession = {
        id: createdId,
        summary: payload.data?.sessionName || '',
        provider: sideProvider,
        __provider: sideProvider,
        parentSessionId: sourceSession.id,
        __projectId: sourceSession.__projectId,
      };

      const next: ActiveSideChat = {
        session: createdSession,
        sourceSessionId: sourceSession.id,
        inheritedPermissionMode,
        inheritedMessageCount: typeof payload.data?.inheritedMessageCount === 'number'
          ? payload.data.inheritedMessageCount
          : 0,
        lastInheritedMessageId: typeof payload.data?.lastInheritedMessageId === 'string'
          ? payload.data.lastInheritedMessageId
          : null,
      };
      activeSideChatRef.current = next;
      setActiveSideChat(next);
      setFocusRequest((count) => count + 1);
    } catch (error) {
      if (openSequenceRef.current !== seq) {
        return;
      }
      setOpenError(error instanceof Error ? error.message : 'Could not open side chat.');
    } finally {
      if (openSequenceRef.current === seq) {
        setIsOpening(false);
      }
    }
  }, [api, burnSideChat, mainPermissionModeRef, selectedSession]);

  const toggleSideChat = useCallback(() => {
    if (activeSideChatRef.current || isOpening || openError) {
      closeSideChat();
    } else {
      void openSideChat();
    }
  }, [closeSideChat, isOpening, openError, openSideChat]);

  const clearQuotedSnippet = useCallback(() => {
    setQuotedSnippet(null);
  }, []);

  // Burn whenever the user switches to a different main session (or starts a new session).
  const selectedId = selectedSession?.id ?? null;
  useEffect(() => {
    const current = activeSideChatRef.current;
    if (current && current.sourceSessionId !== selectedId) {
      closeSideChat();
    } else if (!selectedId && (isOpening || openError)) {
      closeSideChat();
    }
  }, [closeSideChat, isOpening, openError, selectedId]);

  // Burn on tab close/navigation (`pagehide` with `keepalive`) and on hook unmount.
  useEffect(() => {
    const handlePageHide = () => {
      const current = activeSideChatRef.current;
      if (current) {
        activeSideChatRef.current = null;
        burnSideChat(current.session.id, { keepalive: true });
      }
    };
    window.addEventListener('pagehide', handlePageHide);
    return () => {
      window.removeEventListener('pagehide', handlePageHide);
      const current = activeSideChatRef.current;
      if (current) {
        activeSideChatRef.current = null;
        burnSideChat(current.session.id, { keepalive: true });
      }
    };
  }, [burnSideChat]);

  const handleResizeStart = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (isMobile) return;
    setIsResizing(true);
    event.preventDefault();
  }, [isMobile]);

  useEffect(() => {
    if (!isResizing) return undefined;

    let pendingWidth: number | null = null;
    let frameHandle: number | null = null;

    const commitPendingWidth = () => {
      frameHandle = null;
      if (pendingWidth !== null) {
        setPanelWidth(pendingWidth);
        try {
          window.localStorage.setItem(SIDE_CHAT_WIDTH_STORAGE_KEY, String(Math.round(pendingWidth)));
        } catch {
          // Ignore storage write errors.
        }
        pendingWidth = null;
      }
    };

    const handleMouseMove = (event: globalThis.MouseEvent) => {
      const panelContainer = resizeHandleRef.current?.parentElement;
      const workspaceContainer = panelContainer?.parentElement;
      if (!workspaceContainer) return;

      const containerRect = workspaceContainer.getBoundingClientRect();
      const newWidth = containerRect.right - event.clientX;
      const maxWidth = Math.max(MIN_SIDE_CHAT_WIDTH, containerRect.width * MAX_SIDE_CHAT_RATIO);

      if (newWidth >= MIN_SIDE_CHAT_WIDTH && newWidth <= maxWidth) {
        pendingWidth = newWidth;
        if (frameHandle === null) {
          frameHandle = window.requestAnimationFrame(commitPendingWidth);
        }
      }
    };

    const handleMouseUp = () => {
      setIsResizing(false);
    };

    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', handleMouseUp);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    return () => {
      if (frameHandle !== null) {
        window.cancelAnimationFrame(frameHandle);
      }
      commitPendingWidth();
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
  }, [isResizing]);

  return {
    activeSideChat,
    isSideChatVisible: Boolean(activeSideChat || isOpening || openError),
    isOpening,
    openError,
    quotedSnippet,
    focusRequest,
    panelWidth,
    resizeHandleRef,
    openSideChat,
    closeSideChat,
    toggleSideChat,
    clearQuotedSnippet,
    handleResizeStart,
  };
}

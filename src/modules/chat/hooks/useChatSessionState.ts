import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import { useTranslation } from 'react-i18next';

import { useNodeTransport } from '@/shared/transport';
import type { MarkSessionIdle, SessionActivityMap, SessionHistoryView,Project,ProjectSession,LLMProvider,NormalizedMessage,ChatMessage,DiffCalculator } from '@/shared/types';
import type { SessionStore } from '@/modules/chat/hooks/useSessionStore';
import { SESSION_MESSAGES_PAGE_SIZE } from '@/modules/chat/utils/sessionMessagePagination';
import { createMessageHistoryRefreshCoordinator } from '@/modules/chat/utils/messageHistoryRefreshCoordinator';
import { anchorTranscriptReflow } from '@/modules/chat/utils/transcriptReflowAnchor';
import { createCachedDiffCalculator } from '@/modules/chat/utils/messageTransforms';
import { normalizedToChatMessages } from '@/modules/chat/hooks/useChatMessages';
import { findSearchTargetIndex, resolveSearchWindowSize } from '@/modules/chat/utils/searchTargetLocator';
import { readSelectedProvider } from '@/shared/selectedProvider';
import type { SearchTarget } from '@/modules/chat/utils/searchTargetLocator';
import { sideQuestionStore, useSideQuestions } from '@/modules/chat/hooks/useSideQuestions';
import { mergeSideQuestions } from '@/modules/chat/utils/sideQuestions';

const INITIAL_VISIBLE_MESSAGES = 100;

/** Messages kept below a search hit so it lands mid-viewport rather than at the edge. */
const SEARCH_TARGET_CONTEXT_MESSAGES = 20;

/**
 * Widening the window can commit thousands of rows on an old hit, each running
 * the markdown pipeline, so the scroll waits about three seconds for that render
 * — the same budget the previous DOM scan used.
 */
const SEARCH_SCROLL_RETRIES = 20;
const SEARCH_SCROLL_RETRY_DELAY_MS = 150;

/**
 * Finds the rendered row for a resolved search target.
 *
 * Only an exact timestamp match counts while retries remain: the widened window
 * may not be committed yet, and accepting the nearest row then would scroll to
 * an arbitrary message and flash the highlight on it — the silent wrong answer
 * this rewrite exists to remove. `allowNearest` is used on the final attempt
 * because a hit on the second or later call of a collapsed tool group has no row
 * of its own; groupConsecutiveTools stamps the group with the run's FIRST
 * timestamp, so the group row is the nearest, not an exact, match.
 */
function findRenderedMessageElement(
  container: HTMLElement,
  timestamp: unknown,
  allowNearest: boolean,
): HTMLElement | null {
  const targetTimestamp = String(timestamp);
  const targetTime = new Date(targetTimestamp).getTime();
  const candidates = container.querySelectorAll<HTMLElement>('[data-message-timestamp]');

  let nearest: HTMLElement | null = null;
  let nearestDistance = Infinity;

  for (const candidate of candidates) {
    const candidateTimestamp = candidate.getAttribute('data-message-timestamp');
    if (!candidateTimestamp) {
      continue;
    }
    if (candidateTimestamp === targetTimestamp) {
      return candidate;
    }

    if (!allowNearest) {
      continue;
    }

    const candidateTime = new Date(candidateTimestamp).getTime();
    if (!Number.isFinite(candidateTime) || !Number.isFinite(targetTime)) {
      continue;
    }

    const distance = Math.abs(candidateTime - targetTime);
    if (distance < nearestDistance) {
      nearestDistance = distance;
      nearest = candidate;
    }
  }

  return nearest;
}
/** Stable empty list so `chatMessages` keeps its identity while no session is selected. */
const NO_MESSAGES: NormalizedMessage[] = [];
/** Reverse-order chunk size for "Load all" on large snapshot-backed sessions. */
const LOAD_ALL_CHUNK_SIZE = 100;
/** Sessions above this row count stream backwards in chunks so progress advances smoothly. */
const LOAD_ALL_CHUNK_THRESHOLD = 200;

/**
 * The visible-window size that shows the row at `index` of `total` rows, with
 * a page of context above it; the current size when the row already shows.
 * The window is a tail slice, so a row is visible when at most `count` rows
 * follow it, itself included.
 */
export function visibleCountToReveal(total: number, index: number, current: number): number {
  const needed = total - index;
  return needed <= current ? current : needed + SESSION_MESSAGES_PAGE_SIZE;
}

type UseChatSessionStateArgs = {
  isActive: boolean;
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  ws: WebSocket | null;
  sendMessage: (message: unknown) => void;
  externalMessageUpdate?: number;
  newSessionTrigger?: number;
  processingSessions?: SessionActivityMap;
  onSessionIdle?: MarkSessionIdle;
  resetStreamingState: () => void;
  /** When each session's `chat.subscribe` was last sent; guards stale idle acks. */
  statusCheckSentAtRef: MutableRefObject<Map<string, number>>;
  /** Highest live seq observed per session; sent as `lastSeq` on subscribe. */
  lastSeqRef: MutableRefObject<Map<string, number>>;
  /** Sessions whose current run already streams to this socket, or has a subscribe in flight. */
  watchedRunSessionsRef?: MutableRefObject<Set<string>>;
  /** Sessions awaiting a fresh `chat_subscribed` replay from `lastSeq: 0` after a manual refresh. */
  pendingReplayResetSessionsRef?: MutableRefObject<Set<string>>;
  sessionStore: SessionStore;
  /** Provider override for this view (used by side chat so optimistic echoes match its provider). */
  provider?: LLMProvider;
};

type ScrollRestoreState = {
  height: number;
  top: number;
  anchor: HTMLElement | null;
  anchorOffset: number | null;
};

function captureScrollRestoreState(container: HTMLDivElement): ScrollRestoreState {
  const containerBounds = container.getBoundingClientRect();
  const anchor = Array.from(container.querySelectorAll<HTMLElement>('.chat-message'))
    .find((element) => element.getBoundingClientRect().bottom >= containerBounds.top)
    ?? null;

  return {
    height: container.scrollHeight,
    top: container.scrollTop,
    anchor,
    anchorOffset: anchor
      ? anchor.getBoundingClientRect().top - containerBounds.top
      : null,
  };
}

function captureHistoryView(container: HTMLDivElement, visibleCount: number, scrolledUp: boolean): SessionHistoryView {
  const bounds = container.getBoundingClientRect();
  const anchor = scrolledUp
    ? Array.from(container.querySelectorAll<HTMLElement>('[data-message-id]'))
      .find(element => element.getBoundingClientRect().bottom > bounds.top) : undefined;
  return {
    visibleCount: Number.isFinite(visibleCount) ? visibleCount : -1,
    scrollTop: Math.max(0, container.scrollTop), scrolledUp,
    ...(anchor ? {
      anchorId: anchor.dataset.messageId, anchorOffset: anchor.getBoundingClientRect().top - bounds.top,
    } : {}),
  };
}

/* ------------------------------------------------------------------ */
/*  Helper: Convert a ChatMessage to a NormalizedMessage for the store */
/* ------------------------------------------------------------------ */

function chatMessageToNormalized(
  msg: ChatMessage,
  sessionId: string,
  provider: LLMProvider,
): NormalizedMessage | null {
  const id = `local_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const ts = msg.timestamp instanceof Date
    ? msg.timestamp.toISOString()
    : typeof msg.timestamp === 'number'
      ? new Date(msg.timestamp).toISOString()
      : String(msg.timestamp);
  const base = { id, sessionId, timestamp: ts, provider };

  if (msg.isToolUse) {
    return {
      ...base,
      kind: 'tool_use',
      toolName: msg.toolName,
      toolInput: msg.toolInput,
      toolId: msg.toolId || id,
    } as NormalizedMessage;
  }
  if (msg.isThinking) {
    return { ...base, kind: 'thinking', content: msg.content || '' } as NormalizedMessage;
  }
  if (msg.isTaskNotification) {
    return {
      ...base,
      kind: 'task_notification',
      status: msg.taskNotificationStatus || 'completed',
      summary: msg.content || '',
    } as NormalizedMessage;
  }
  if (msg.type === 'error') {
    return { ...base, kind: 'error', content: msg.content || '' } as NormalizedMessage;
  }
  return {
    ...base,
    kind: 'text',
    role: msg.type === 'user' ? 'user' : 'assistant',
    content: msg.content || '',
    ...(msg.type === 'user' && msg.clientMessageId ? { clientMessageId: msg.clientMessageId } : {}),
    // Keep attachment references on the local echo so the user bubble shows
    // its files immediately, before the server-backed copy replaces it.
    images: Array.isArray(msg.images) && msg.images.length > 0 ? msg.images : undefined,
    files: Array.isArray(msg.files) && msg.files.length > 0 ? msg.files : undefined,
    // Survives the truncation that follows an edit, which clears every other
    // live row.
    replacesAnchorId: msg.replacesAnchorId,
  } as NormalizedMessage;
}

/* ------------------------------------------------------------------ */
/*  Hook                                                              */
/* ------------------------------------------------------------------ */

export function useChatSessionState({
  isActive,
  selectedProject,
  selectedSession,
  ws,
  sendMessage,
  externalMessageUpdate,
  newSessionTrigger,
  processingSessions,
  onSessionIdle,
  resetStreamingState,
  statusCheckSentAtRef,
  lastSeqRef,
  watchedRunSessionsRef: providedWatchedRunSessionsRef,
  pendingReplayResetSessionsRef,
  sessionStore,
  provider: providedProvider,
}: UseChatSessionStateArgs) {
  const { api, preferences } = useNodeTransport();
  // ChatInterface shares one set between this hook and its sibling; a caller
  // that passes none (a test mounting the hook alone) gets a private one.
  const ownWatchedRunSessionsRef = useRef(new Set<string>());
  const watchedRunSessionsRef = providedWatchedRunSessionsRef ?? ownWatchedRunSessionsRef;
  const { t } = useTranslation('chat');
  const [currentSessionId, setCurrentSessionId] = useState<string | null>(selectedSession?.id || null);
  const [isLoadingSessionMessages, setIsLoadingSessionMessages] = useState(false);
  const [isRefreshingSessionMessages, setIsRefreshingSessionMessages] = useState(false);
  const [isLoadingMoreMessages, setIsLoadingMoreMessages] = useState(false);
  const [hasMoreMessages, setHasMoreMessages] = useState(false);
  const [totalMessages, setTotalMessages] = useState(0);
  const [isUserScrolledUp, setIsUserScrolledUp] = useState(false);
  const [tokenBudget, setTokenBudget] = useState<Record<string, unknown> | null>(null);
  const [visibleMessageCount, setVisibleMessageCount] = useState(INITIAL_VISIBLE_MESSAGES);
  const [allMessagesLoaded, setAllMessagesLoaded] = useState(false);
  const [isLoadingAllMessages, setIsLoadingAllMessages] = useState(false);
  const [loadAllJustFinished, setLoadAllJustFinished] = useState(false);
  const [showLoadAllOverlay, setShowLoadAllOverlay] = useState(false);
  // An unsuccessful page must leave a visible retry path, not a permanent spinner.
  const [historyError, setHistoryError] = useState<string | null>(null);

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const wasNearTopRef = useRef(false);
  // The sidebar-search hit this transcript still owes the user a scroll to.
  // State rather than a ref because resolving it widens the render window,
  // and it is cleared once the row is on screen or the retries run out.
  const [searchTarget, setSearchTarget] = useState<SearchTarget | null>(null);
  const searchScrollActiveRef = useRef(false);
  /**
   * The pending step of the search-jump retry chain, so a session change can
   * cancel a jump that belongs to the transcript the user just left.
   */
  const searchScrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /**
   * `isUserScrolledUp` readable from a timer callback. Both deferred
   * scroll-to-bottom calls are armed while the user is at the bottom and fire
   * tens to hundreds of milliseconds later; without re-reading this at fire
   * time, a scroll-up inside that window is silently undone.
   */
  const isUserScrolledUpRef = useRef(false);
  const isLoadingMoreRef = useRef(false);
  // Fence both paging and load-all results across A → B → A navigation.
  const olderRequestRef = useRef<symbol | null>(null);
  // Fence background latest-refresh indicator across session switches.
  const activeRefreshRef = useRef<symbol | null>(null);
  const allMessagesLoadedRef = useRef(false);
  const topLoadLockRef = useRef(false);
  const pendingScrollRestoreRef = useRef<ScrollRestoreState | null>(null);
  const pendingInitialScrollRef = useRef(true);
  // Apply a saved viewport only after its cached render window is committed.
  const pendingViewScrollRef = useRef<SessionHistoryView | null>(null);
  // Re-entering a still-opening session must join, not duplicate, its first read.
  const openingRequestsRef = useRef(new Map<string, Promise<ReturnType<SessionStore['getSessionSlot']> | null>>());
  useEffect(() => {
    // The store identity changes with the authenticated account. A same-ID
    // conversation must not join a previous account's unfinished request.
    openingRequestsRef.current.clear();
  }, [sessionStore]);
  const messagesOffsetRef = useRef(0);
  const scrollPositionRef = useRef({ height: 0, top: 0 });
  const loadAllFinishedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadAllOverlayTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastLoadedSessionKeyRef = useRef<string | null>(null);
  /**
   * Tracks the last processed value from `useProjectsState.newSessionTrigger`.
   *
   * The trigger itself is intentionally increment-only and routed via:
   * useProjectsState -> ProjectWorkspaceRoute -> WorkspaceMain -> ChatInterface -> this hook.
   * We compare values to ensure each explicit New Session click runs exactly one
   * reset pass in this local chat state domain.
   */
  const previousNewSessionTriggerRef = useRef(newSessionTrigger ?? 0);

  const createDiff = useMemo<DiffCalculator>(() => createCachedDiffCalculator(), []);

  useEffect(() => {
    const trigger = newSessionTrigger ?? 0;
    if (trigger === previousNewSessionTriggerRef.current) {
      return;
    }
    previousNewSessionTriggerRef.current = trigger;

    /**
     * Consumer-side reset for explicit New Session intent.
     *
     * Why this is essential:
     * - Chat keeps local state that is not fully derived from `selectedSession`:
     *   `currentSessionId`, `pendingUserMessage`, streaming/status flags, message
     *   pagination/scroll bookkeeping, and provider-specific sessionStorage keys.
     * - If the user clicks New Session while already on the same route with no
     *   selected session, parent state updates can be idempotent and this local
     *   state would otherwise persist, making the click appear to "do nothing".
     *
     * What this reset guarantees:
     * - A deterministic clean draft state on every New Session click.
     * - No dependence on route/tab/session-object identity changes.
     * - No coupling to unrelated external update signals.
     */
    resetStreamingState();
    setCurrentSessionId(null);
    setPendingUserMessage(null);
    // The session left may still be loading; its result is dropped once it is
    // no longer the active one, so nothing else would end the loading state.
    setIsLoadingSessionMessages(false);
    activeRefreshRef.current = null;
    setIsRefreshingSessionMessages(false);
    messagesOffsetRef.current = 0;
    setHasMoreMessages(false);
    setTotalMessages(0);

    setTokenBudget(null);
    setVisibleMessageCount(INITIAL_VISIBLE_MESSAGES);
    setAllMessagesLoaded(false);
    allMessagesLoadedRef.current = false;
    setIsLoadingAllMessages(false);
    setLoadAllJustFinished(false);
    setShowLoadAllOverlay(false);
    setSearchTarget(null);
    wasNearTopRef.current = false;
    searchScrollActiveRef.current = false;
    topLoadLockRef.current = false;
    pendingScrollRestoreRef.current = null;
    pendingInitialScrollRef.current = true;
    lastLoadedSessionKeyRef.current = null;

    if (loadAllOverlayTimerRef.current) {
      clearTimeout(loadAllOverlayTimerRef.current);
      loadAllOverlayTimerRef.current = null;
    }
    if (loadAllFinishedTimerRef.current) {
      clearTimeout(loadAllFinishedTimerRef.current);
      loadAllFinishedTimerRef.current = null;
    }
  }, [newSessionTrigger, onSessionIdle, resetStreamingState]);

  /* ---------------------------------------------------------------- */
  /*  Derive processing state for the viewed session                  */
  /* ---------------------------------------------------------------- */

  const activeSessionId = selectedSession?.id || currentSessionId || null;

  // The activity indicator always reflects the latest status of the session
  // being viewed — never stale local UI state from the last time it was
  // open. Session ids are concrete before any send, so no pending
  // placeholder entry exists anymore. Background-only work shows in the
  // indicator but is not a response in flight: the composer can send.
  const sessionActivity = (activeSessionId && processingSessions?.get(activeSessionId)) || null;
  const isProcessing = sessionActivity !== null && !sessionActivity.background;
  const canAbortSession = isProcessing && sessionActivity.canInterrupt;

  // Ref mirror so effects can read the latest map without re-running on
  // every activity transition.
  const processingSessionsRef = useRef(processingSessions);
  processingSessionsRef.current = processingSessions;

  const isActiveRef = useRef(isActive);
  const activeSessionIdRef = useRef(activeSessionId);
  isActiveRef.current = isActive;
  activeSessionIdRef.current = activeSessionId;

  const latestRefreshExecutorRef = useRef<(sessionId: string) => Promise<boolean | void>>(
    async () => true,
  );
  latestRefreshExecutorRef.current = async (sessionId: string) => {
    const refreshToken = Symbol('latest-refresh');
    if (activeSessionIdRef.current === sessionId) {
      activeRefreshRef.current = refreshToken;
      setIsRefreshingSessionMessages(true);
    }
    try {
      const result = await sessionStore.refreshLatestFromServer(sessionId, {
        limit: SESSION_MESSAGES_PAGE_SIZE,
        newestFirst: !isUserScrolledUpRef.current,
        canRequest: () => (
          isActiveRef.current
          && activeSessionIdRef.current === sessionId
          && document.visibilityState !== 'hidden'
        ),
      });
      const slot = result.slot;
      if (slot && activeSessionIdRef.current === sessionId) {
        setHistoryError(slot.historyError ?? null);
        setIsLoadingSessionMessages(false);
        setHasMoreMessages(slot.hasMore);
        setTotalMessages(slot.total);
        messagesOffsetRef.current = slot.offset;
        if (slot.tokenUsage !== undefined) {
          setTokenBudget((slot.tokenUsage as Record<string, unknown> | null) ?? null);
        }
      }
      return !result.deferred;
    } finally {
      if (activeRefreshRef.current === refreshToken) {
        activeRefreshRef.current = null;
        setIsRefreshingSessionMessages(false);
      }
    }
  };

  const refreshCoordinatorRef = useRef<ReturnType<typeof createMessageHistoryRefreshCoordinator> | null>(null);
  if (!refreshCoordinatorRef.current) {
    refreshCoordinatorRef.current = createMessageHistoryRefreshCoordinator(
      (sessionId) => latestRefreshExecutorRef.current(sessionId),
      (sessionId) => isActiveRef.current
        && activeSessionIdRef.current === sessionId
        && document.visibilityState !== 'hidden',
    );
  }

  const requestLatestMessages = useCallback((sessionId: string, allowNetwork = isActiveRef.current) => (
    refreshCoordinatorRef.current?.request(sessionId, allowNetwork) ?? Promise.resolve()
  ), []);

  useEffect(() => {
    // Resume persisted replies without waiting for the websocket handshake.
    // A completion received while backgrounded is deferred by the coordinator
    // above; focus/visibility bursts consume the same foreground transition.
    // Failed initial reads must also recover independently of the Goal poller.
    let wasHidden = document.visibilityState === 'hidden';
    const retryHistory = () => {
      if (document.visibilityState === 'hidden') {
        wasHidden = true;
        return;
      }
      const resumed = wasHidden;
      wasHidden = false;
      const sessionId = activeSessionIdRef.current;
      if (!isActiveRef.current || !sessionId) return;
      const slot = sessionStore.getSessionSlot(sessionId);
      if (resumed || slot?.status === 'error') void requestLatestMessages(sessionId);
    };
    window.addEventListener('online', retryHistory);
    window.addEventListener('focus', retryHistory);
    document.addEventListener('visibilitychange', retryHistory);
    return () => {
      window.removeEventListener('online', retryHistory);
      window.removeEventListener('focus', retryHistory);
      document.removeEventListener('visibilitychange', retryHistory);
    };
  }, [requestLatestMessages, sessionStore]);

  /* ---------------------------------------------------------------- */
  /*  Derive chatMessages from the store                              */
  /* ---------------------------------------------------------------- */
  const [pendingUserMessage, setPendingUserMessage] = useState<ChatMessage | null>(null);
  const flushedPendingUserMessageRef = useRef<ChatMessage | null>(null);

  // Hidden Chat tabs keep collecting realtime rows without re-rendering the
  // CSS-hidden tree. Activation itself renders once and reads the latest cache.
  const activeSessionForStore = isActive ? activeSessionId : null;
  const prevActiveForStoreRef = useRef<string | null>(null);
  if (activeSessionForStore !== prevActiveForStoreRef.current) {
    prevActiveForStoreRef.current = activeSessionForStore;
    sessionStore.setActiveSession(activeSessionForStore);
  }

  useEffect(() => {
    if (!pendingUserMessage) {
      flushedPendingUserMessageRef.current = null;
      return;
    }

    if (!activeSessionId) {
      return;
    }

    if (flushedPendingUserMessageRef.current === pendingUserMessage) {
      return;
    }

    const prov = providedProvider ?? selectedSession?.__provider ?? selectedSession?.provider ?? readSelectedProvider(preferences);
    const normalized = chatMessageToNormalized(pendingUserMessage, activeSessionId, prov);
    if (normalized) {
      sessionStore.appendRealtime(activeSessionId, normalized);
    }

    flushedPendingUserMessageRef.current = pendingUserMessage;
    setPendingUserMessage(null);
  }, [preferences, activeSessionId, pendingUserMessage, providedProvider, selectedSession?.__provider, selectedSession?.provider, sessionStore]);

  const storeMessages = activeSessionId ? sessionStore.getMessages(activeSessionId) : NO_MESSAGES;
  const sideQuestions = useSideQuestions(activeSessionId);

  const chatMessages = useMemo(() => {
    const all = normalizedToChatMessages(storeMessages);
    // Show pending user message when no session data exists yet (new session, pre-backend-response)
    if (pendingUserMessage && all.length === 0) {
      return [pendingUserMessage];
    }
    // Older pages not loaded yet (`hasMoreMessages`) means a pair older than
    // the oldest loaded row is left out, so it does not jump to the top of
    // the window and move again once those older pages arrive.
    return mergeSideQuestions(all, sideQuestions, {
      hasOlder: hasMoreMessages,
      failedText: t('sideQuestion.failed'),
    });
  }, [storeMessages, pendingUserMessage, sideQuestions, hasMoreMessages, t]);

  /* ---------------------------------------------------------------- */
  /*  addMessage                                                       */
  /* ---------------------------------------------------------------- */

  const addMessage = useCallback((msg: ChatMessage) => {
    if (!activeSessionId) {
      // No session yet — show as pending until the backend creates one
      setPendingUserMessage(msg);
      return;
    }
    const prov = providedProvider ?? selectedSession?.__provider ?? selectedSession?.provider ?? readSelectedProvider(preferences);
    const normalized = chatMessageToNormalized(msg, activeSessionId, prov);
    if (normalized) {
      sessionStore.appendRealtime(activeSessionId, normalized);
    }
  }, [preferences, activeSessionId, providedProvider, selectedSession?.__provider, selectedSession?.provider, sessionStore]);

  // Mirrors the state into a ref so the two deferred scroll-to-bottom timers
  // can re-read it at fire time. An effect rather than assignments next to each
  // `setIsUserScrolledUp` call, because the setter is also returned from this
  // hook and driven from the composer.
  useEffect(() => {
    isUserScrolledUpRef.current = isUserScrolledUp;
  }, [isUserScrolledUp]);

  const scrollToBottom = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    container.scrollTop = container.scrollHeight;
  }, []);

  const scrollToBottomAndReset = useCallback(() => {
    isUserScrolledUpRef.current = false;
    setIsUserScrolledUp(false);
    scrollToBottom();
    if (allMessagesLoaded) {
      setVisibleMessageCount(INITIAL_VISIBLE_MESSAGES);
      setAllMessagesLoaded(false);
      allMessagesLoadedRef.current = false;
    }
  }, [allMessagesLoaded, scrollToBottom]);

  const isNearBottom = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) return false;
    const { scrollTop, scrollHeight, clientHeight } = container;
    return scrollHeight - scrollTop - clientHeight < 50;
  }, []);

  const loadOlderMessages = useCallback(
    async (container: HTMLDivElement) => {
      if (!isActive) return false;
      if (!container || isLoadingSessionMessages || isLoadingMoreRef.current || isLoadingMoreMessages) return false;
      if (allMessagesLoadedRef.current) return false;
      if (!hasMoreMessages || !selectedSession || !selectedProject) return false;

      isLoadingMoreRef.current = true;
      const request = Symbol('older-history');
      olderRequestRef.current = request;
      setIsLoadingMoreMessages(true);
      setHistoryError(null);
      const requestSessionId = selectedSession.id;
      const scrollRestoreState = captureScrollRestoreState(container);

      try {
        const result = await sessionStore.fetchMore(selectedSession.id, {
          limit: SESSION_MESSAGES_PAGE_SIZE,
          canRequest: () => (
            isActiveRef.current
            && activeSessionIdRef.current === selectedSession.id
          ),
        });
        if (activeSessionIdRef.current !== requestSessionId || olderRequestRef.current !== request) return false;
        const { slot, prependedCount } = result;
        setHistoryError(slot.historyError ?? null);
        setHasMoreMessages(slot.hasMore);
        setTotalMessages(slot.total);
        messagesOffsetRef.current = slot.offset;
        if (slot.tokenUsage !== undefined) {
          setTokenBudget((slot.tokenUsage as Record<string, unknown> | null) ?? null);
        }

        if (prependedCount === 0) {
          if (!slot.hasMore) {
            allMessagesLoadedRef.current = true;
            setAllMessagesLoaded(true);
            if (loadAllOverlayTimerRef.current) {
              clearTimeout(loadAllOverlayTimerRef.current);
              loadAllOverlayTimerRef.current = null;
            }
            setShowLoadAllOverlay(false);
          }
          return false;
        }

        pendingScrollRestoreRef.current = scrollRestoreState;
        setVisibleMessageCount((prev) => prev + SESSION_MESSAGES_PAGE_SIZE);
        if (!slot.hasMore) {
          allMessagesLoadedRef.current = true;
          setAllMessagesLoaded(true);
          if (loadAllOverlayTimerRef.current) {
            clearTimeout(loadAllOverlayTimerRef.current);
            loadAllOverlayTimerRef.current = null;
          }
          setShowLoadAllOverlay(false);
        }
        return true;
      } finally {
        if (olderRequestRef.current === request) {
          olderRequestRef.current = null;
          isLoadingMoreRef.current = false;
          setIsLoadingMoreMessages(false);
        }
      }
    },
    [hasMoreMessages, isActive, isLoadingSessionMessages, isLoadingMoreMessages, selectedProject, selectedSession, sessionStore],
  );

  const loadEarlierMessages = useCallback(async () => {
    const container = scrollContainerRef.current;
    if (!container || !isActive || isLoadingMoreRef.current || isLoadingAllMessages) return false;
    pendingInitialScrollRef.current = false;
    // An explicit older-page request owns the viewport before its async
    // content arrives; tail reflow anchoring must not pull it back down.
    isUserScrolledUpRef.current = true;
    setIsUserScrolledUp(true);
    // A render window is not the network cursor. Reveal locally cached rows
    // before requesting anything, including after returning to a conversation.
    if (visibleMessageCount < chatMessages.length) {
      pendingScrollRestoreRef.current = captureScrollRestoreState(container);
      setVisibleMessageCount(previous => Math.min(chatMessages.length, previous + INITIAL_VISIBLE_MESSAGES));
      return true;
    }
    return loadOlderMessages(container);
  }, [chatMessages.length, isActive, isLoadingAllMessages, loadOlderMessages, visibleMessageCount]);

  const handleScroll = useCallback(async () => {
    if (!isActive) return;
    const container = scrollContainerRef.current;
    if (!container) return;

    const nearBottom = isNearBottom();
    isUserScrolledUpRef.current = !nearBottom;
    setIsUserScrolledUp(!nearBottom);
    scrollPositionRef.current = {
      height: container.scrollHeight,
      top: container.scrollTop,
    };
    // Further scrolling while already "scrolled up" need not trigger a React
    // render. Save the actual position here, not only in the render effect.
    if (activeSessionId && activeSessionId === currentSessionId && !isLoadingSessionMessages) {
      if (!pendingInitialScrollRef.current && !pendingViewScrollRef.current) {
        sessionStore.saveView?.(activeSessionId, captureHistoryView(container, visibleMessageCount, !nearBottom));
      }
    }

    const scrolledNearTop = container.scrollTop < 100;

    // "Load all" prompt: appear (with fade-in) when the user reaches the top
    if (scrolledNearTop && hasMoreMessages && !allMessagesLoadedRef.current) {
      if (!wasNearTopRef.current) {
        wasNearTopRef.current = true;
        if (loadAllOverlayTimerRef.current) clearTimeout(loadAllOverlayTimerRef.current);

        setShowLoadAllOverlay(true);
        loadAllOverlayTimerRef.current = setTimeout(() => {
          setShowLoadAllOverlay(false);
          loadAllOverlayTimerRef.current = null;
        }, 2500);
      }
    } else if (!scrolledNearTop) {
      wasNearTopRef.current = false;
    }

    if (visibleMessageCount < chatMessages.length || !allMessagesLoadedRef.current) {
      if (!scrolledNearTop) { topLoadLockRef.current = false; return; }
      if (topLoadLockRef.current) {
        if (container.scrollTop > 20) topLoadLockRef.current = false;
        return;
      }
      const didLoad = await loadEarlierMessages();
      if (didLoad) topLoadLockRef.current = true;
    }
  }, [activeSessionId, chatMessages.length, currentSessionId, hasMoreMessages, isActive, isLoadingSessionMessages, isNearBottom, loadEarlierMessages, sessionStore, visibleMessageCount]);

  const handleHistoryScrollIntent = useCallback(() => {
    // Collapsed tool pages can add zero height, so scrollTop never leaves 0.
    // A deliberate wheel/touch gesture must re-arm the pager in that case.
    topLoadLockRef.current = false;
    pendingInitialScrollRef.current = false;
    void handleScroll();
  }, [handleScroll]);

  const wasChatActiveRef = useRef(isActive);
  useLayoutEffect(() => {
    const becameActive = isActive && !wasChatActiveRef.current;
    wasChatActiveRef.current = isActive;
    if (!isActive || !scrollContainerRef.current) return;

    const container = scrollContainerRef.current;
    if (pendingViewScrollRef.current !== null) {
      const view = pendingViewScrollRef.current;
      const anchor = view.anchorId
        ? Array.from(container.querySelectorAll<HTMLElement>('[data-message-id]'))
          .find(element => element.dataset.messageId === view.anchorId) : undefined;
      if (anchor && view.anchorOffset !== undefined) {
        container.scrollTop += anchor.getBoundingClientRect().top
          - container.getBoundingClientRect().top - view.anchorOffset;
      } else {
        container.scrollTop = view.scrollTop;
      }
      pendingViewScrollRef.current = null;
      return;
    }
    if (pendingScrollRestoreRef.current) {
      const { height, top, anchor, anchorOffset } = pendingScrollRestoreRef.current;
      if (anchor?.isConnected && anchorOffset !== null) {
        const nextAnchorOffset = (
          anchor.getBoundingClientRect().top
          - container.getBoundingClientRect().top
        );
        container.scrollTop += nextAnchorOffset - anchorOffset;
      } else {
        container.scrollTop = top + Math.max(container.scrollHeight - height, 0);
      }
      pendingScrollRestoreRef.current = null;
      return;
    }

    if (becameActive) {
      container.scrollTop = isUserScrolledUp
        ? scrollPositionRef.current.top
        : container.scrollHeight;
    }
  }, [activeSessionId, chatMessages.length, isActive, isLoadingSessionMessages, isUserScrolledUp, visibleMessageCount]);

  // Reset scroll/pagination state on session change
  useEffect(() => {
    // A search jump belongs to the transcript it was requested against. Left
    // armed across a session change it did two visible things to the session
    // the user actually opened: the initial scroll bailed (it declines while a
    // jump is pending) so the transcript opened part-way up, and then, once the
    // retries ran out and started accepting the nearest row by timestamp, it
    // scrolled to an unrelated message and flashed the search highlight on it.
    //
    // Clearing it here is safe for the jump itself: the effect that reads
    // `__searchTargetSnippet` off the newly selected session runs after this
    // one, so a session opened *from* a search result re-arms immediately.
    if (searchScrollTimerRef.current) {
      clearTimeout(searchScrollTimerRef.current);
      searchScrollTimerRef.current = null;
    }
    searchScrollActiveRef.current = false;
    setSearchTarget(null);

    pendingInitialScrollRef.current = true;
    pendingViewScrollRef.current = null;
    setVisibleMessageCount(INITIAL_VISIBLE_MESSAGES);
    topLoadLockRef.current = false;
    pendingScrollRestoreRef.current = null;
    wasNearTopRef.current = false;
    setIsUserScrolledUp(false);
    olderRequestRef.current = null;
    isLoadingMoreRef.current = false;
    setIsLoadingMoreMessages(false);
    activeRefreshRef.current = null;
    setIsRefreshingSessionMessages(false);
    setHistoryError(null);
  }, [selectedProject?.projectId, selectedSession?.id]);

  // Initial scroll to bottom — robust to lazy content reflow.
  // The previous implementation fired one scrollToBottom() at +200ms and
  // cleared the pending flag. When markdown blocks, code highlighting, or
  // images finished rendering after that window, scrollHeight grew but
  // nothing re-anchored the viewport, leaving the chat tab visually
  // "scrolled way up" with the latest assistant message off-screen.
  //
  // This version re-scrolls every animation frame while scrollHeight is
  // still growing, capped at ~1s (60 frames) or 3 consecutive stable
  // frames. Cancels cleanly on session change via the pending flag.
  useEffect(() => {
    if (!isActive) return;
    if (!pendingInitialScrollRef.current || !scrollContainerRef.current || isLoadingSessionMessages) return;
    // An empty first render is not a completed scroll. Cache/network hydration
    // still has to arrive before deciding where the user was reading.
    if (chatMessages.length === 0) return;
    if (searchScrollActiveRef.current) { pendingInitialScrollRef.current = false; return; }

    const container = scrollContainerRef.current;
    let frame = 0;
    let lastHeight = 0;
    let stableCount = 0;
    let rafId = 0;

    const tick = () => {
      if (!pendingInitialScrollRef.current || !scrollContainerRef.current) return;
      container.scrollTop = container.scrollHeight;
      if (container.scrollHeight === lastHeight) {
        stableCount++;
      } else {
        stableCount = 0;
        lastHeight = container.scrollHeight;
      }
      frame++;
      if (stableCount < 3 && frame < 60) {
        rafId = requestAnimationFrame(tick);
      } else {
        pendingInitialScrollRef.current = false;
      }
    };
    rafId = requestAnimationFrame(tick);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [chatMessages.length, isActive, isLoadingSessionMessages, scrollToBottom]);

  // Sole owner of subscriptions on session selection and socket replacement.
  // Replay/status must not wait for persisted-history HTTP, and same-session
  // sidebar object refreshes must not send a second subscription/replay.
  // Keep live subscriptions even when another main tab is selected.
  const subscriptionSessionId = selectedSession?.id;
  const subscriptionProjectId = selectedProject?.projectId;
  useEffect(() => {
    if (!subscriptionSessionId || !subscriptionProjectId || ws?.readyState !== WebSocket.OPEN) return;

    statusCheckSentAtRef.current.set(subscriptionSessionId, Date.now());
    // The ack settles whether a run is attached; until then the subscribe
    // below must not send a second one and replay the run twice.
    watchedRunSessionsRef.current.add(subscriptionSessionId);
    sendMessage({
      type: 'chat.subscribe',
      sessions: [{
        sessionId: subscriptionSessionId,
        lastSeq: lastSeqRef.current.get(subscriptionSessionId) ?? 0,
      }],
    });
  }, [lastSeqRef, subscriptionProjectId, subscriptionSessionId, sendMessage, statusCheckSentAtRef, watchedRunSessionsRef, ws]);

  // A run this tab did not start — a queued or scheduled message the server
  // sent, or a send from another tab — streams to nobody until a socket
  // subscribes. Without that the viewed session sat busy while the message
  // that started the turn and its reply stayed off screen until the turn
  // ended. Subscribing from 0 replays the run from its first event, which this
  // socket has never seen; an idle ack just clears the entry again.
  const subscribeToUnwatchedRun = useCallback((sessionId: string) => {
    if (!ws || watchedRunSessionsRef.current.has(sessionId)) return;

    watchedRunSessionsRef.current.add(sessionId);
    statusCheckSentAtRef.current.set(sessionId, Date.now());
    sendMessage({
      type: 'chat.subscribe',
      sessions: [{ sessionId, lastSeq: 0 }],
    });
  }, [sendMessage, statusCheckSentAtRef, watchedRunSessionsRef, ws]);

  // The running-sessions poll reports the session busy.
  useEffect(() => {
    if (activeSessionId && isProcessing) {
      subscribeToUnwatchedRun(activeSessionId);
    }
  }, [activeSessionId, isProcessing, subscribeToUnwatchedRun]);

  // The viewed session's transcript changed on disk. A server-sent turn
  // writes its prompt there as it starts, which is usually seconds before the
  // poll above notices it.
  const selectedSessionId = selectedSession?.id ?? null;
  useEffect(() => {
    if (externalMessageUpdate && selectedSessionId) {
      subscribeToUnwatchedRun(selectedSessionId);
    }
  }, [externalMessageUpdate, selectedSessionId, subscribeToUnwatchedRun]);

  // Main session loading effect — store-based.
  //
  // The dependency list is deliberately narrower than the values the body
  // reads. `selectedSession` is tracked by id only, so a websocket-driven list
  // refresh that hands back a new object for the same session does not reload
  // it; `currentSessionId` is read as the previously-loaded session (the body
  // itself is what advances it), so listing it would re-enter the effect right
  // after every load. Both are always current when the effect does run,
  // because React recreates the closure on each render.
  useEffect(() => {
    if (!selectedSession || !selectedProject) {
      // A freshly created session can be mid-run before the router has a
      // canonical selectedSession (the URL effect synthesizes one on the
      // next render). Keep the active view intact instead of wiping it — but
      // only for a response in flight: a session whose turn has ended with
      // background work still running has a canonical id, so a missing
      // selection there is a real navigation away.
      const activity = currentSessionId ? processingSessionsRef.current?.get(currentSessionId) : undefined;
      if (activity && !activity.background) {
        return;
      }

      resetStreamingState();
      setCurrentSessionId(null);
      // A load still in flight for the session left ends without a word.
      setIsLoadingSessionMessages(false);
      activeRefreshRef.current = null;
      setIsRefreshingSessionMessages(false);
      messagesOffsetRef.current = 0;
      setHasMoreMessages(false);
      setTotalMessages(0);
      setTokenBudget(null);
      lastLoadedSessionKeyRef.current = null;
      return;
    }

    if (!isActive) {
      setIsLoadingSessionMessages(false);
      activeRefreshRef.current = null;
      setIsRefreshingSessionMessages(false);
      return;
    }

    const selectedSessionId = selectedSession.id;
    const sessionKey = `${selectedSessionId}:${selectedProject.projectId}`;

    const existingSlot = sessionStore.getSessionSlot(selectedSessionId);
    if (lastLoadedSessionKeyRef.current === sessionKey && existingSlot?.fetchedAt) {
      if (sessionStore.isStale(selectedSessionId)) {
        void requestLatestMessages(selectedSessionId);
      }
      return;
    }

    const sessionChanged = currentSessionId !== null && currentSessionId !== selectedSessionId;
    if (sessionChanged) {
      resetStreamingState();
    }

    // The selected session's slot, not the last-opened session key, determines
    // hydration. Replacing a warm slot with offset 0 erased every older page.
    setIsLoadingAllMessages(false);
    setLoadAllJustFinished(false);
    setShowLoadAllOverlay(false);
    wasNearTopRef.current = false;
    if (loadAllOverlayTimerRef.current) clearTimeout(loadAllOverlayTimerRef.current);
    if (loadAllFinishedTimerRef.current) clearTimeout(loadAllFinishedTimerRef.current);

    if (sessionChanged) {
      setTokenBudget(null);
    }

    setCurrentSessionId(selectedSessionId);
    lastLoadedSessionKeyRef.current = sessionKey;

    let cancelled = false;
    const applySlot = (slot: ReturnType<SessionStore['getSessionSlot']> | null) => {
      if (cancelled || activeSessionIdRef.current !== selectedSessionId) return;
      if (slot?.fetchedAt) {
        setHasMoreMessages(slot.hasMore);
        setTotalMessages(slot.total);
        messagesOffsetRef.current = slot.offset;
        const cachedCount = normalizedToChatMessages(sessionStore.getMessages(selectedSessionId)).length;
        setVisibleMessageCount(slot.view?.visibleCount === -1
          ? Infinity : Math.max(INITIAL_VISIBLE_MESSAGES, slot.view?.visibleCount ?? cachedCount));
        allMessagesLoadedRef.current = !slot.hasMore;
        setAllMessagesLoaded(!slot.hasMore);
        if (slot.view?.scrolledUp) {
          setIsUserScrolledUp(true);
          isUserScrolledUpRef.current = true;
          pendingInitialScrollRef.current = false;
          pendingViewScrollRef.current = slot.view;
          scrollPositionRef.current.top = slot.view.scrollTop;
        } else {
          isUserScrolledUpRef.current = false;
          setIsUserScrolledUp(false);
          pendingInitialScrollRef.current = true;
          pendingViewScrollRef.current = null;
        }
        setHistoryError(slot.historyError ?? null);
        if (slot.tokenUsage !== undefined) {
          setTokenBudget((slot.tokenUsage as Record<string, unknown> | null) ?? null);
        }
        if (sessionStore.isStale(selectedSessionId)) void requestLatestMessages(selectedSessionId);
      } else {
        setHasMoreMessages(false);
        setTotalMessages(0);
        setAllMessagesLoaded(false);
        allMessagesLoadedRef.current = false;
        setHistoryError(slot?.historyError ?? null);
      }
      setIsLoadingSessionMessages(false);
    };

    if (existingSlot?.fetchedAt) {
      applySlot(existingSlot);
    } else {
      setIsLoadingSessionMessages(true);
      let opening = openingRequestsRef.current.get(sessionKey);
      if (!opening) {
        opening = (async () => {
          const cached = await sessionStore.restoreFromCache?.(selectedSessionId);
          if (cached) return cached;
          return sessionStore.fetchFromServer(selectedSessionId, {
            limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0,
            canRequest: () => isActiveRef.current && activeSessionIdRef.current === selectedSessionId,
          });
        })();
        openingRequestsRef.current.set(sessionKey, opening);
        void opening.finally(() => {
          if (openingRequestsRef.current.get(sessionKey) === opening) openingRequestsRef.current.delete(sessionKey);
        }).catch(() => {});
      }
      void opening.then(applySlot).catch(error => {
        if (cancelled || activeSessionIdRef.current !== selectedSessionId) return;
        setHistoryError(error instanceof Error ? error.message : String(error));
        setIsLoadingSessionMessages(false);
      });
    }
    return () => { cancelled = true; };
  }, [
    isActive,
    resetStreamingState,
    requestLatestMessages,
    selectedProject?.projectId,
    selectedSession?.id,
    sessionStore,
  ]);

  // Hidden refresh signals are coalesced. An initial page load supersedes a
  // pending latest refresh for an unhydrated/loading slot; otherwise activation
  // flushes exactly one request for the selected session.
  useEffect(() => {
    if (!isActive || !activeSessionId) return;

    const slot = sessionStore.getSessionSlot(activeSessionId);
    if (!slot?.fetchedAt || slot.status === 'loading') {
      refreshCoordinatorRef.current?.discardPending(activeSessionId);
      return;
    }

    void refreshCoordinatorRef.current?.flushPending(activeSessionId);
  }, [activeSessionId, isActive, sessionStore]);

  // External message update (e.g. WebSocket reconnect, background refresh)
  useEffect(() => {
    if (!externalMessageUpdate || !selectedSession || !selectedProject) return;

    const reloadExternalMessages = async () => {
      try {
        // Skip store refresh during active streaming
        if (!isProcessing) {
          const shouldStickToBottom = isActiveRef.current && isNearBottom();
          await requestLatestMessages(selectedSession.id);

          if (shouldStickToBottom) {
            setTimeout(() => {
              if (!isUserScrolledUpRef.current) {
                scrollToBottom();
              }
            }, 200);
          }
        }
      } catch (error) {
        console.error('Error reloading messages from external update:', error);
      }
    };

    reloadExternalMessages();
  }, [
    externalMessageUpdate,
    requestLatestMessages,
    scrollToBottom,
    selectedProject,
    selectedSession,
    isProcessing,
  ]);

  // Search navigation target
  useEffect(() => {
    const session = selectedSession as Record<string, unknown> | null;
    const targetSnippet = session?.__searchTargetSnippet;
    const targetTimestamp = session?.__searchTargetTimestamp;
    if (typeof targetSnippet === 'string' && targetSnippet) {
      searchScrollActiveRef.current = true;
      setSearchTarget({
        snippet: targetSnippet,
        timestamp: typeof targetTimestamp === 'string' ? targetTimestamp : undefined,
      });
    }
  }, [selectedSession]);

  // Scroll to search target
  useEffect(() => {
    if (!isActive || !searchTarget || chatMessages.length === 0 || isLoadingSessionMessages) return;

    const target = searchTarget;
    const targetSessionId = activeSessionId;
    setSearchTarget(null);

    const scrollToTarget = async () => {
      if (!allMessagesLoadedRef.current && selectedSession && selectedProject) {
          try {
            // Load all messages into the store for search navigation
            const slot = await sessionStore.fetchFromServer(selectedSession.id, {
              limit: null,
              offset: 0,
              snapshotId: sessionStore.getSessionSlot(selectedSession.id)?.snapshotId,
              canRequest: () => (
                isActiveRef.current
                && activeSessionIdRef.current === selectedSession.id
              ),
            });
            if (activeSessionIdRef.current !== targetSessionId) return;
            if (slot && slot.status !== 'error') {
              // Fetch the whole transcript so an old hit can be found, but do
              // not render all of it — the window below is widened to exactly
              // what the resolved target needs.
              setHasMoreMessages(false);
              setTotalMessages(slot.total);
              messagesOffsetRef.current = slot.offset;
              setAllMessagesLoaded(true);
              allMessagesLoadedRef.current = true;
            } else if (!isActiveRef.current) {
              setSearchTarget(target);
              return;
            } else if (slot?.historyError) {
              setHistoryError(slot.historyError);
            }
          } catch {
            // Fall through and scroll in current messages
          }
      }
      if (activeSessionIdRef.current !== targetSessionId) return;
      // Resolve the target against the loaded transcript rather than the DOM.
      // The store is the freshest source here: the `fetchFromServer` above has
      // landed but `chatMessages` is from the render that scheduled this effect.
      const messagesForSearch = activeSessionIdRef.current
        ? normalizedToChatMessages(sessionStore.getMessages(activeSessionIdRef.current))
        : chatMessages;
      const targetIndex = findSearchTargetIndex(messagesForSearch, target);
      if (targetIndex < 0) {
        // The target is not in the transcript at all. Scrolling somewhere
        // plausible would claim a hit that does not exist.
        searchScrollActiveRef.current = false;
        return;
      }

      // Widen the window so the target is rendered. `visibleMessages` is a tail
      // slice, so covering index N means rendering everything after it.
      const requiredVisibleCount = resolveSearchWindowSize(
        messagesForSearch.length,
        targetIndex,
        SEARCH_TARGET_CONTEXT_MESSAGES,
      );
      setVisibleMessageCount((previous) => Math.max(previous, requiredVisibleCount));

      const targetTimestamp = messagesForSearch[targetIndex].timestamp;

      const scrollToRenderedTarget = (retriesLeft: number) => {
        if (activeSessionIdRef.current !== targetSessionId) return;
        const container = scrollContainerRef.current;
        if (!container) return;

        // The target is inside the window by construction, so this only waits
        // for React to commit the widened list. A target collapsed inside a
        // tool group resolves to that group, which carries the same timestamp.
        const targetElement = findRenderedMessageElement(
          container,
          targetTimestamp,
          retriesLeft === 0,
        );

        if (targetElement) {
          targetElement.scrollIntoView({ block: 'center', behavior: 'smooth' });
          targetElement.classList.add('search-highlight-flash');
          setTimeout(() => targetElement.classList.remove('search-highlight-flash'), 4000);
          searchScrollTimerRef.current = null;
          searchScrollActiveRef.current = false;
          return;
        }

        if (retriesLeft > 0) {
          searchScrollTimerRef.current = setTimeout(
            () => scrollToRenderedTarget(retriesLeft - 1),
            SEARCH_SCROLL_RETRY_DELAY_MS,
          );
          return;
        }

        searchScrollTimerRef.current = null;
        searchScrollActiveRef.current = false;
      };

      searchScrollTimerRef.current = setTimeout(
        () => scrollToRenderedTarget(SEARCH_SCROLL_RETRIES),
        150,
      );
    };

    scrollToTarget();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatMessages.length, isActive, isLoadingSessionMessages, searchTarget]);

  // Initial token usage fetch for providers with file-backed usage data.
  useEffect(() => {
    if (!selectedSession?.id) {
      setTokenBudget(null);
      return;
    }
    const fetchInitialTokenUsage = async () => {
      try {
        // The provider module resolves storage and provider details from the session id.
        const response = await api.providers.sessionTokenUsage(selectedSession.id);
        if (response.ok) {
          const payload = await response.json();
          setTokenBudget(payload.data ?? null);
        } else {
          setTokenBudget(null);
        }
      } catch (error) {
        console.error('Failed to fetch initial token usage:', error);
      }
    };
    fetchInitialTokenUsage();
  }, [api, selectedSession?.id]);

  const visibleMessages = useMemo(() => {
    if (chatMessages.length <= visibleMessageCount) return chatMessages;
    return chatMessages.slice(-visibleMessageCount);
  }, [chatMessages, visibleMessageCount]);

  useEffect(() => {
    if (!isActive) return;
    const container = scrollContainerRef.current;
    if (!container) return;
    scrollPositionRef.current = { height: container.scrollHeight, top: container.scrollTop };
    if (activeSessionId && activeSessionId === currentSessionId && !isLoadingSessionMessages
      && !pendingInitialScrollRef.current && !pendingViewScrollRef.current) {
      sessionStore.saveView?.(activeSessionId, captureHistoryView(container, visibleMessageCount, isUserScrolledUp));
    }
  });

  useEffect(() => {
    if (!isActive) return;
    if (!scrollContainerRef.current || chatMessages.length === 0) return;
    if (isLoadingMoreRef.current || isLoadingMoreMessages || pendingScrollRestoreRef.current) return;
    if (searchScrollActiveRef.current) return;

    if (!isUserScrolledUp) {
      setTimeout(() => {
        if (!isUserScrolledUpRef.current) {
          scrollToBottom();
        }
      }, 50);
    }
  }, [chatMessages.length, isActive, isLoadingMoreMessages, isUserScrolledUp, scrollToBottom]);

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    container.addEventListener('scroll', handleScroll);
    return () => container.removeEventListener('scroll', handleScroll);
  }, [handleScroll]);

  const hasTranscriptRows = chatMessages.length > 0;
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container || !isActive || isLoadingSessionMessages || !hasTranscriptRows) return;
    return anchorTranscriptReflow(container, () => (
      isActiveRef.current && !isUserScrolledUpRef.current
      && !isLoadingMoreRef.current && !pendingScrollRestoreRef.current
      && !pendingViewScrollRef.current && !searchScrollActiveRef.current
    ));
    // Keep the observer's previous layout across appended forward pages.
    // Recreating it for every row count forgets the pre-append tail position.
  }, [activeSessionId, isActive, isLoadingSessionMessages, hasTranscriptRows]);

  // "Load all" overlay visibility is driven by scroll-to-top in handleScroll;
  // timers are cleared on session change via the reset effect above.

  const loadAllMessages = useCallback(async () => {
    if (!isActive) return;
    if (!selectedSession || !selectedProject) return;
    if (isLoadingAllMessages || isLoadingMoreRef.current || isLoadingSessionMessages) return;
    const requestSessionId = selectedSession.id;
    const existingSlot = sessionStore.getSessionSlot(requestSessionId);
    if (existingSlot?.fetchedAt && !existingSlot.hasMore) {
      setVisibleMessageCount(Infinity);
      setAllMessagesLoaded(true);
      allMessagesLoadedRef.current = true;
      return;
    }
    allMessagesLoadedRef.current = true;
    isLoadingMoreRef.current = true;
    const request = Symbol('all-history');
    olderRequestRef.current = request;
    setIsLoadingAllMessages(true);
    setShowLoadAllOverlay(true);
    setHistoryError(null);
    if (loadAllOverlayTimerRef.current) {
      clearTimeout(loadAllOverlayTimerRef.current);
      loadAllOverlayTimerRef.current = null;
    }

    const container = scrollContainerRef.current;
    const scrollRestoreState = container ? captureScrollRestoreState(container) : null;

    try {
      const canRequest = () => isActiveRef.current && activeSessionIdRef.current === requestSessionId;
      let slot: ReturnType<SessionStore['getSessionSlot']> | null = existingSlot;
      if (slot?.beforeCursor) {
        while (slot.hasMore && canRequest()) {
          const result = await sessionStore.fetchMore(requestSessionId, { limit: SESSION_MESSAGES_PAGE_SIZE, canRequest });
          slot = result.slot;
          if (!canRequest() || slot.historyError || !result.prependedCount) break;
          setTotalMessages(slot.total);
          setHasMoreMessages(slot.hasMore);
          messagesOffsetRef.current = slot.offset;
          await new Promise(resolve => setTimeout(resolve, 0));
        }
      } else if (slot?.fetchedAt && slot.hasMore && slot.snapshotId && slot.total > LOAD_ALL_CHUNK_THRESHOLD) {
        // Large snapshot-backed history (Antigravity, Claude, legacy Codex):
        // stream older pages in reverse order (newest → oldest) in bounded
        // chunks so the newest output stays visible and the progress bar
        // advances smoothly without blocking on one giant JSON payload.
        while (slot.hasMore && canRequest()) {
          const result = await sessionStore.fetchMore(requestSessionId, { limit: LOAD_ALL_CHUNK_SIZE, canRequest });
          slot = result.slot;
          if (!canRequest() || slot.historyError || !result.prependedCount) break;
          setTotalMessages(slot.total);
          setHasMoreMessages(slot.hasMore);
          messagesOffsetRef.current = slot.offset;
          await new Promise(resolve => setTimeout(resolve, 0));
        }
      } else {
        slot = await sessionStore.fetchFromServer(requestSessionId, {
          // Retrying a failed cold load must not ask for the entire fork.
          limit: existingSlot?.fetchedAt ? null : SESSION_MESSAGES_PAGE_SIZE,
          offset: 0,
          ...(existingSlot?.snapshotId ? { snapshotId: existingSlot.snapshotId } : {}),
          canRequest: () => (
            isActiveRef.current
            && activeSessionIdRef.current === requestSessionId
          ),
        });
        while (slot?.beforeCursor && slot.hasMore && canRequest()) {
          const result = await sessionStore.fetchMore(requestSessionId, { limit: SESSION_MESSAGES_PAGE_SIZE, canRequest });
          slot = result.slot;
          if (!canRequest() || slot.historyError || !result.prependedCount) break;
          setTotalMessages(slot.total);
          setHasMoreMessages(slot.hasMore);
          messagesOffsetRef.current = slot.offset;
          await new Promise(resolve => setTimeout(resolve, 0));
        }
      }

      if (activeSessionIdRef.current !== requestSessionId || olderRequestRef.current !== request) return;

      if (slot?.fetchedAt && slot.status !== 'error' && !slot.historyError && !slot.hasMore) {
        if (scrollRestoreState) {
          pendingScrollRestoreRef.current = scrollRestoreState;
        }

        setHasMoreMessages(slot.hasMore);
        setTotalMessages(slot.total);
        messagesOffsetRef.current = slot.offset;
        setVisibleMessageCount(Infinity);
        setAllMessagesLoaded(true);

        setLoadAllJustFinished(true);
        if (loadAllFinishedTimerRef.current) clearTimeout(loadAllFinishedTimerRef.current);
        loadAllFinishedTimerRef.current = setTimeout(() => {
          setLoadAllJustFinished(false);
          setShowLoadAllOverlay(false);
          loadAllFinishedTimerRef.current = null;
        }, 2500);
      } else {
        allMessagesLoadedRef.current = false;
        setShowLoadAllOverlay(false);
        setHistoryError(slot?.historyError ?? null);
      }
    } catch (error) {
      if (activeSessionIdRef.current !== requestSessionId || olderRequestRef.current !== request) return;
      console.error('Error loading all messages:', error);
      allMessagesLoadedRef.current = false;
      setShowLoadAllOverlay(false);
      setHistoryError(error instanceof Error ? error.message : String(error));
    } finally {
      if (olderRequestRef.current === request) {
        olderRequestRef.current = null;
        isLoadingMoreRef.current = false;
        setIsLoadingAllMessages(false);
      }
    }
  }, [isActive, selectedSession, selectedProject, isLoadingAllMessages, isLoadingSessionMessages, sessionStore]);

  /**
   * Fetches the whole transcript into the store and returns it, without
   * touching the render window.
   *
   * Export needs every message; the screen does not. Keeping those separate is
   * why exporting a long conversation no longer silently produces a file
   * containing only its last page.
   */
  const loadFullTranscript = useCallback(async (): Promise<ChatMessage[]> => {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId) {
      return [];
    }

    const canRequest = () => activeSessionIdRef.current === sessionId;
    let slot = sessionStore.getSessionSlot(sessionId);
    if (slot?.beforeCursor) {
      while (slot.hasMore && canRequest()) {
        const result = await sessionStore.fetchMore(sessionId, { limit: SESSION_MESSAGES_PAGE_SIZE, canRequest });
        slot = result.slot;
        if (slot.historyError || !result.prependedCount) throw new Error(slot.historyError || 'History export could not advance.');
      }
      if (!canRequest()) throw new Error('The selected conversation changed during export.');
    } else {
      const result = await sessionStore.fetchFromServer(sessionId, {
        limit: null,
        offset: 0,
        canRequest,
      });
      if (!result || result.status === 'error') throw new Error(result?.historyError || 'History export failed.');
    }

    // The whole transcript is loaded (`limit: null`), so there is no older
    // page left to protect a pair against: `hasOlder` is false here even
    // though the live view may still have more pages pending.
    return mergeSideQuestions(
      normalizedToChatMessages(sessionStore.getMessages(sessionId)),
      sideQuestionStore.forSession(sessionId),
      { hasOlder: false, failedText: t('sideQuestion.failed') },
    );
  }, [sessionStore, t]);

  // Brings one row into view even when it is outside the visible window or
  // sits in a lazy row that has not mounted: widen the window to include it,
  // then scroll to the row's wrapper, which is in the DOM as soon as the row
  // is inside the window, mounted or not.
  const revealMessage = useCallback((message: ChatMessage) => {
    const index = chatMessages.indexOf(message);
    if (index >= 0) {
      setVisibleMessageCount((prev) => visibleCountToReveal(chatMessages.length, index, prev));
    }

    const attempt = (remaining: number) => {
      const container = scrollContainerRef.current;
      // The widened window commits after this frame, so the row can be absent
      // on the first attempts; only the last one may settle for the nearest
      // row (a hit collapsed inside a tool group carries the group's
      // timestamp), or the first attempt scrolls to an unrelated row and the
      // retries never run.
      const element = container ? findRenderedMessageElement(container, message.timestamp, remaining === 0) : null;
      if (element) {
        element.scrollIntoView({ behavior: 'smooth', block: 'center' });
        return;
      }
      if (remaining > 0) {
        requestAnimationFrame(() => attempt(remaining - 1));
      }
    };
    requestAnimationFrame(() => attempt(10));
  }, [chatMessages]);

  const wsRef = useRef(ws);
  useEffect(() => {
    wsRef.current = ws;
  }, [ws]);
  const refreshingSessionRequestRef = useRef<{ sessionId: string; promise: Promise<void> } | null>(null);

  /**
   * Forces a fresh authoritative reload of only the currently open session:
   * fetches the latest history directly from the server (dropping stale
   * pre-fetch realtime rows), re-subscribes this session over WebSocket so
   * live activity, permissions, and any in-flight run replay stay in sync, and
   * refreshes token usage when not carried by the history response.
   */
  const refreshCurrentSession = useCallback(async () => {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId) {
      return;
    }

    const inFlight = refreshingSessionRequestRef.current;
    if (inFlight && inFlight.sessionId === sessionId) {
      return inFlight.promise;
    }

    const shouldStickToBottom = isActiveRef.current && !isUserScrolledUpRef.current;
    refreshCoordinatorRef.current?.discardPending(sessionId);
    olderRequestRef.current = null;
    isLoadingMoreRef.current = false;
    setIsLoadingMoreMessages(false);
    setHistoryError(null);

    const request = (async () => {
      const slot = await sessionStore.fetchFromServer(sessionId, {
        limit: SESSION_MESSAGES_PAGE_SIZE,
        offset: 0,
        clearRealtime: true,
        canRequest: () => activeSessionIdRef.current === sessionId,
      });

      if (activeSessionIdRef.current !== sessionId || !slot) {
        return;
      }

      setHistoryError(slot.historyError ?? null);
      setIsLoadingSessionMessages(false);

      if (slot.status === 'error') {
        return;
      }

      setHasMoreMessages(slot.hasMore);
      setTotalMessages(slot.total);
      messagesOffsetRef.current = slot.offset;
      setVisibleMessageCount(INITIAL_VISIBLE_MESSAGES);
      allMessagesLoadedRef.current = !slot.hasMore;
      setAllMessagesLoaded(!slot.hasMore);
      topLoadLockRef.current = false;
      wasNearTopRef.current = false;

      resetStreamingState();
      lastSeqRef.current.delete(sessionId);
      pendingReplayResetSessionsRef?.current.add(sessionId);
      const currentWs = wsRef.current;
      if (currentWs?.readyState === WebSocket.OPEN) {
        statusCheckSentAtRef.current.set(sessionId, Date.now());
        watchedRunSessionsRef.current.add(sessionId);
        sendMessage({
          type: 'chat.subscribe',
          sessions: [{ sessionId, lastSeq: 0 }],
        });
      }

      if (shouldStickToBottom && isActiveRef.current) {
        setTimeout(() => {
          if (!isUserScrolledUpRef.current && activeSessionIdRef.current === sessionId) {
            scrollToBottom();
          }
        }, 50);
      }

      if (slot.tokenUsage !== undefined) {
        setTokenBudget((slot.tokenUsage as Record<string, unknown> | null) ?? null);
      } else if (typeof api.providers.sessionTokenUsage === 'function') {
        try {
          const response = await api.providers.sessionTokenUsage(sessionId);
          if (activeSessionIdRef.current === sessionId) {
            if (response.ok) {
              const payload = await response.json();
              setTokenBudget(payload.data ?? null);
            } else {
              setTokenBudget(null);
            }
          }
        } catch (error) {
          console.error('Failed to refresh token usage:', error);
        }
      }
    })();

    refreshingSessionRequestRef.current = { sessionId, promise: request };
    try {
      await request;
    } finally {
      if (refreshingSessionRequestRef.current?.promise === request) {
        refreshingSessionRequestRef.current = null;
      }
    }
  }, [
    api,
    lastSeqRef,
    pendingReplayResetSessionsRef,
    resetStreamingState,
    scrollToBottom,
    sendMessage,
    sessionStore,
    statusCheckSentAtRef,
    watchedRunSessionsRef,
  ]);

  return {
    chatMessages,
    addMessage,
    sessionActivity,
    isProcessing,
    subscribeToUnwatchedRun,
    canAbortSession,
    currentSessionId,
    setCurrentSessionId,
    isLoadingSessionMessages,
    isRefreshingSessionMessages,
    isLoadingMoreMessages,
    hasMoreMessages,
    totalMessages,
    isUserScrolledUp,
    setIsUserScrolledUp,
    tokenBudget,
    setTokenBudget,
    visibleMessageCount,
    visibleMessages,
    loadEarlierMessages,
    revealMessage,
    loadAllMessages,
    loadFullTranscript,
    allMessagesLoaded,
    isLoadingAllMessages,
    loadAllJustFinished,
    showLoadAllOverlay,
    createDiff,
    scrollContainerRef,
    scrollToBottom,
    scrollToBottomAndReset,
    handleScroll,
    handleHistoryScrollIntent,
    historyError,
    requestLatestMessages,
    refreshCurrentSession,
  };
}

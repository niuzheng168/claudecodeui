import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDownIcon } from 'lucide-react';

import { useTasksSettings } from '@/modules/task-master';
import { useAuth } from '@/modules/auth';
import { usePaletteOpsRegister } from '@/modules/command-palette';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import { useWorkspaceVisible } from '@/shared/context/WorkspaceHostContext';
import PermissionContext from '@/modules/chat/context/PermissionContext';
import { TranscriptFollowupContext } from '@/modules/chat/context/TranscriptFollowupContext';
import { TranscriptSessionContext } from '@/modules/chat/context/TranscriptSessionContext';
import { SubagentViewerContext, type SubagentViewerTarget } from '@/modules/chat/context/SubagentViewerContext';
import { SubagentTranscriptDrawer } from '@/modules/chat/tools/SubagentTranscriptDrawer';
import { usePublishSessionBackgroundWork } from '@/modules/chat/utils/backgroundWork';
import { useNodeApi } from '@/shared/transport';
import type {
  ChatMessage,
  LLMProvider,
  MarkSessionProcessing,
  PermissionMode,
  Project,
  ProjectSession,
  SessionEstablishedContext,
  SessionNavigationOptions,
} from '@/shared/types';
import { sendsJoinRunningTurn } from '@/shared/utils';
import { useChatProviderState } from '@/modules/chat/hooks/useChatProviderState';
import { useScheduledMessages } from '@/modules/chat/composer/useScheduledMessages';
import { useChatSessionState } from '@/modules/chat/hooks/useChatSessionState';
import { useChatRealtimeHandlers } from '@/modules/chat/hooks/useChatRealtimeHandlers';
import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { useChatSteering } from '@/modules/chat/hooks/useChatSteering';
import { useNewSessionWorktree } from '@/modules/chat/hooks/useNewSessionWorktree';
import { useSessionGoal } from '@/modules/chat/hooks/useSessionGoal';
import { useSessionSwarm } from '@/modules/chat/hooks/useSessionSwarm';
import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import { SessionGoalBanner } from '@/modules/chat/SessionGoalBanner';
import { SessionSwarmBanner } from '@/modules/chat/SessionSwarmBanner';
import { useEscapeToAbortSession } from '@/modules/chat/hooks/useEscapeToAbortSession';
import {
  useProcessingSessions,
  useSessionProtectionActions,
} from '@/shared/context/SessionProtectionContext';
import ChatMessagesPane from '@/modules/chat/transcript/ChatMessagesPane';
import ChatComposer from '@/modules/chat/composer/ChatComposer';
import CommandResultModal from '@/modules/chat/modals/CommandResultModal';

type ChatInterfaceProps = {
  isActive: boolean;
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  ws: WebSocket | null;
  sendMessage: (message: unknown) => void;
  onFileOpen?: (filePath: string, diffInfo?: any) => void;
  onNavigateToSession?: (targetSessionId: string, options?: SessionNavigationOptions) => void;
  onSessionEstablished?: (sessionId: string, context: SessionEstablishedContext) => void;
  onShowSettings?: () => void;
  showRawParameters?: boolean;
  showThinking?: boolean;
  sendByCtrlEnter?: boolean;
  externalMessageUpdate?: number;
  newSessionTrigger?: number;
  onTaskClick?: (...args: unknown[]) => void;
  onShowAllTasks?: (() => void) | null;
  /** 'main' for the primary workspace chat, 'side' for the ephemeral docked Side Chat drawer. */
  variant?: 'main' | 'side';
  /** Main chat ignores websocket frames belonging to an open side chat session. */
  excludedSessionId?: string | null;
  /** Side chat inherits this initial permission mode from the parent main session. */
  initialPermissionMode?: PermissionMode;
  /** Main chat notifies WorkspaceMain whenever its active permission mode or side-chat eligibility changes. */
  onPermissionModeChange?: (mode: PermissionMode) => void;
  onSupportsSideChatChange?: (supported: boolean) => void;
  /** Main chat callback when the user selects text in the transcript to ask in Side Chat. */
  onAskSelectionInSideChat?: (selectedText: string) => void;
  /** Clears desktopOwned locally after detaching an Antigravity Desktop session in place. */
  onSessionDetachDesktop?: (sessionId: string) => void;
  /** Side chat quoted passage attached from a main-chat selection. */
  quotedSnippet?: string | null;
  onClearQuotedSnippet?: () => void;
  /** Monotonic trigger to focus the composer (e.g. when a new selection quote is added to an open Side Chat). */
  externalFocusRequest?: number;
  /** Inherited pre-fork boundary for collapsing earlier history inside Side Chat. */
  inheritedCutoff?: {
    lastInheritedMessageId: string | null;
    inheritedMessageCount: number;
  } | null;
};

/**
 * Used by the project-workspace module (via the chat barrel) to render a
 * project session's chat tab; it owns the session, provider, realtime and
 * composer state that ChatMessagesPane and ChatComposer render.
 */
function ChatInterface({
  isActive,
  selectedProject,
  selectedSession,
  ws,
  sendMessage,
  onFileOpen,
  onNavigateToSession,
  onSessionEstablished,
  onShowSettings,
  showRawParameters,
  showThinking,
  sendByCtrlEnter,
  externalMessageUpdate,
  newSessionTrigger,
  onShowAllTasks,
  variant = 'main',
  excludedSessionId = null,
  initialPermissionMode,
  onPermissionModeChange,
  onSupportsSideChatChange,
  onAskSelectionInSideChat,
  onSessionDetachDesktop,
  quotedSnippet = null,
  onClearQuotedSnippet,
  externalFocusRequest = 0,
  inheritedCutoff = null,
}: ChatInterfaceProps) {
  const api = useNodeApi();
  const isSideVariant = variant === 'side';
  const rootContainerRef = useRef<HTMLDivElement | null>(null);
  const { tasksEnabled, isTaskMasterInstalled } = useTasksSettings();
  const { subscribe, isConnected, reconnect } = useWebSocket();
  const { t } = useTranslation('chat');
  const { t: tCommon } = useTranslation();
  const processingSessions = useProcessingSessions();
  const {
    markSessionProcessing: onSessionProcessing,
    markSessionIdle: onSessionIdle,
    markSessionBackground: onSessionBackground,
    getSessionActivity,
  } = useSessionProtectionActions();

  const { user } = useAuth();
  const sessionStore = useSessionStore(
    user ? JSON.stringify([user.id ?? null, user.username]) : null,
    { disableCache: isSideVariant },
  );
  const streamTimerRef = useRef<number | null>(null);
  const accumulatedStreamRef = useRef('');
  // When each session's `chat.subscribe` was last sent; idle acks older than
  // a later local request are discarded as stale.
  const statusCheckSentAtRef = useRef(new Map<string, number>());
  // Highest live `seq` observed per session. Written by the realtime handler
  // on every sequenced frame, read whenever a `chat.subscribe` is sent so the
  // server replays only the events this client actually missed.
  const lastSeqRef = useRef(new Map<string, number>());
  // Sessions whose current run already streams to this socket (or has a
  // subscribe in flight). A busy session missing from it is running a turn
  // this tab never attached to — a queued or scheduled message the server
  // sent — and gets subscribed so that turn shows live.
  const watchedRunSessionsRef = useRef(new Set<string>());
  // Sessions that requested a manual full replay from `lastSeq: 0`; their next
  // `chat_subscribed` ack resets accumulated stream text before replayed deltas arrive.
  const pendingReplayResetSessionsRef = useRef(new Set<string>());

  const resetStreamingState = useCallback(() => {
    if (streamTimerRef.current) {
      clearTimeout(streamTimerRef.current);
      streamTimerRef.current = null;
    }
    accumulatedStreamRef.current = '';
  }, []);

  const {
    chatMessages,
    addMessage,
    sessionActivity,
    isProcessing,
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
    handleHistoryScrollIntent,
    historyError,
    requestLatestMessages,
    refreshCurrentSession: refreshSessionState,
  } = useChatSessionState({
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
    watchedRunSessionsRef,
    pendingReplayResetSessionsRef,
    sessionStore,
    provider: selectedSession?.__provider ?? selectedSession?.provider,
  });

  const {
    provider,
    setProvider,
    providerModels,
    currentProviderEffort,
    currentProviderEffortOptions,
    currentProviderDefaultEffort,
    currentProviderModel,
    currentProviderModelOptions,
    permissionMode,
    pendingPermissionRequests,
    setPendingPermissionRequests,
    availablePermissionModes,
    selectPermissionMode,
    cyclePermissionMode,
    providerModelCatalog,
    providerModelsLoading,
    providerModelActions,
    selectProviderModel,
    seedSessionSelection,
    savesPickOnSession,
    selectProviderEffort,
    resolvePermissionModeForProvider,
    supportsMessageEditing,
    supportsSessionForking,
    supportsSideQuestions,
    supportsSteering,
    supportsSendingOverBackgroundWork,
    supportsContextClearing,
  } = useChatProviderState({
    selectedSession,
    selectedProject,
    newSessionTrigger,
    currentSessionId,
    ephemeral: isSideVariant,
    initialPermissionMode,
  });

  useEffect(() => {
    if (!isSideVariant) {
      onPermissionModeChange?.(permissionMode);
    }
  }, [isSideVariant, onPermissionModeChange, permissionMode]);

  useEffect(() => {
    if (!isSideVariant) {
      onSupportsSideChatChange?.(supportsSessionForking);
    }
  }, [isSideVariant, onSupportsSideChatChange, supportsSessionForking]);

  // Brand-new conversation: the composer allocated a stable session id via
  // the session gateway before the first send. Record it locally and put it
  // in the URL — this id never changes again, so there is no later handoff.
  // The composer's send is a run this socket starts, so it is watched from
  // the moment it is dispatched rather than re-subscribed to.
  const markOwnSendProcessing = useCallback<MarkSessionProcessing>((sessionId, activity) => {
    if (sessionId) {
      watchedRunSessionsRef.current.add(sessionId);
    }
    onSessionProcessing(sessionId, activity);
  }, [onSessionProcessing]);

  const handleSessionEstablished = useCallback<NonNullable<ChatInterfaceProps['onSessionEstablished']>>((sessionId, context) => {
    seedSessionSelection({
      provider: context.provider,
      sessionId,
      selection: context.selection,
      projectPath: context.project.fullPath,
      newSessionTrigger: context.newSessionTrigger,
    });
    setCurrentSessionId(sessionId);
    if (!isSideVariant) {
      onSessionEstablished?.(sessionId, context);
      onNavigateToSession?.(sessionId);
    }
  }, [isSideVariant, seedSessionSelection, setCurrentSessionId, onSessionEstablished, onNavigateToSession]);

  const steering = useChatSteering(selectedSession?.id || currentSessionId || null);
  // Whether the new session page starts the session in a new worktree; the first send makes it.
  const newSessionWorktree = useNewSessionWorktree(selectedProject, !isSideVariant && !selectedSession && !currentSessionId);
  // Selection is authoritative: local provider/session state can lag a render
  // when opening a new draft or switching to another provider's conversation.
  const effectiveSessionProvider = selectedSession
    ? (selectedSession.__provider ?? selectedSession.provider ?? provider)
    : provider;
  const goalSessionId = !isSideVariant && selectedProject && selectedSession
    && effectiveSessionProvider === 'codex'
    ? selectedSession.id : null;
  const sessionGoal = useSessionGoal(goalSessionId, isActive && !isSideVariant);

  const swarmSessionId = !isSideVariant && selectedProject && effectiveSessionProvider === 'antigravity'
    ? (selectedSession?.id || currentSessionId || null)
    : null;
  const sessionSwarm = useSessionSwarm(
    swarmSessionId,
    effectiveSessionProvider,
    isActive && !isSideVariant,
    isProcessing,
  );
  const [swarmBoardOpenState, setSwarmBoardOpenState] = useState<{ sessionId: string | null; open: boolean }>({
    sessionId: null,
    open: false,
  });
  const swarmBoardExpanded = swarmBoardOpenState.sessionId === swarmSessionId && swarmBoardOpenState.open;
  const handleToggleSwarmBoard = useCallback(() => {
    setSwarmBoardOpenState((previous) => ({
      sessionId: swarmSessionId,
      open: !(previous.sessionId === swarmSessionId && previous.open),
    }));
  }, [swarmSessionId]);
  const handleOpenSwarmBoard = useCallback(() => {
    setSwarmBoardOpenState({ sessionId: swarmSessionId, open: true });
    sessionSwarm.refresh();
  }, [sessionSwarm.refresh, swarmSessionId]);

  // Match Antigravity Desktop App's Alt+S shortcut to toggle the Swarm Board.
  const isWorkspaceVisible = useWorkspaceVisible();
  useEffect(() => {
    if (isSideVariant || !isActive || !isWorkspaceVisible || effectiveSessionProvider !== 'antigravity') return;
    if (!sessionSwarm.swarm && !swarmBoardExpanded) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.key.toLowerCase() === 's') {
        event.preventDefault();
        handleToggleSwarmBoard();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [effectiveSessionProvider, handleToggleSwarmBoard, isActive, isSideVariant, isWorkspaceVisible, sessionSwarm.swarm, swarmBoardExpanded]);

  /**
   * Clears the open session's context: the conversation stays on screen, with
   * a divider where the clear happened, and the next message starts fresh.
   */
  const handleClearContext = useCallback(async () => {
    const sessionId = currentSessionId || selectedSession?.id;
    if (!supportsContextClearing) {
      addMessage({ type: 'assistant', content: t('misc.clearContextUnsupported'), timestamp: Date.now() });
      return;
    }
    // A chat that has not sent its first message has no context yet.
    if (!sessionId) {
      addMessage({ type: 'assistant', content: t('misc.clearContextEmpty'), timestamp: Date.now() });
      return;
    }

    try {
      const response = await api.clearSessionContext(sessionId);
      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        throw new Error(payload?.error?.message || payload?.message || `HTTP ${response.status}`);
      }
      if (!payload?.data?.cleared) {
        addMessage({ type: 'assistant', content: t('misc.clearContextEmpty'), timestamp: Date.now() });
        return;
      }
      // The counter described the context that was just left behind.
      setTokenBudget(null);
      // Brings in the divider the server now ends the history with.
      await requestLatestMessages(sessionId, true);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      addMessage({ type: 'error', content: t('misc.clearContextFailed', { message }), timestamp: Date.now() });
    }
  }, [api, addMessage, currentSessionId, requestLatestMessages, selectedSession?.id, setTokenBudget, supportsContextClearing, t]);

  // The button asks first: unlike a typed `/clear`, a click can be a slip.
  const handleClearContextClick = useCallback(() => {
    if (window.confirm(t('misc.clearContextConfirm'))) {
      void handleClearContext();
    }
  }, [handleClearContext, t]);

  /**
   * Forks the current conversation at its latest point into a new session and opens it.
   * Used by the built-in `/fork` slash command.
   */
  const handleForkCurrentSession = useCallback(async (title?: string) => {
    const sourceSessionId = selectedSession?.id || currentSessionId;
    if (!sourceSessionId) {
      addMessage({
        type: 'error',
        content: 'Start a conversation before forking a session with /fork.',
        timestamp: new Date(),
      });
      return;
    }

    try {
      const response = await api.forkSession(sourceSessionId, title ? { title } : {});
      const payload = await response.json();
      const forkedSessionId = payload?.data?.sessionId;
      if (!response.ok || typeof forkedSessionId !== 'string') {
        throw new Error(payload?.error?.message || payload?.error || payload?.message || `HTTP ${response.status}`);
      }
      onNavigateToSession?.(forkedSessionId);
    } catch (error) {
      console.error('Error forking session:', error);
      addMessage({
        type: 'error',
        content: error instanceof Error ? error.message : 'Could not fork this session.',
        timestamp: new Date(),
      });
    }
  }, [api, addMessage, currentSessionId, onNavigateToSession, selectedSession?.id]);

  const {
    input,
    setInput,
    insertFollowupPrompt,
    composerFocusRequest,
    textareaRef,
    inputHighlightRef,
    isTextareaExpanded,
    slashCommandsCount,
    filteredCommands,
    frequentCommands,
    commandQuery,
    showCommandMenu,
    selectedCommandIndex,
    resetCommandMenuState,
    handleCommandSelect,
    handleToggleCommandMenu,
    showFileDropdown,
    filteredFiles,
    selectedFileIndex,
    renderInputWithMentions,
    selectFile,
    attachedFiles,
    setAttachedFiles,
    attachmentRejections,
    dismissAttachmentRejections,
    getRootProps,
    getInputProps,
    isDragActive,
    openAttachmentPicker,
    handleSubmit,
    handleQueueUntilTurnEnds,
    handleSteerQueued,
    isSteering,
    steerError,
    steeringMessageId,
    handleSendMenuChoice,
    backgroundSendPrompt,
    resolveBackgroundSendPrompt,
    takeOverPrompt,
    askToTakeOverSession,
    askAfterBackgroundWorkRefusal,
    resolveTakeOverPrompt,
    queuedDraft,
    queuedDrafts,
    editQueuedDraft,
    deleteQueuedDraft,
    pendingSteers,
    handleSteerOutcome,
    handleVoiceTranscript,
    replaceVoiceDraft,
    replaceComposerDraft,
    handleInputChange,
    handleKeyDown,
    handlePaste,
    handleTextareaClick,
    handleTextareaInput,
    syncInputOverlayScroll,
    handleClearInput,
    handleAbortSession,
    handlePermissionDecision,
    handleGrantToolPermission,
    handleInputFocusChange,
    isInputFocused,
    commandModalPayload,
    closeCommandModal,
    showCostModal,
    editingAnchorId,
    beginEditMessage,
    cancelEditMessage,
  } = useChatComposerState({
    selectedProject,
    selectedSession,
    currentSessionId,
    newSessionTrigger,
    provider,
    permissionMode,
    cyclePermissionMode,
    selectPermissionMode,
    currentProviderModel,
    currentProviderEffort,
    isLoading: isProcessing,
    processingSessions,
    canAbortSession,
    activeRunId: steering.runId,
    tokenBudget,
    sendMessage,
    steerMessage: supportsSteering ? steering.steerMessage : undefined,
    canSteerQueued: steering.canSteerQueued,
    sendByCtrlEnter,
    onSessionProcessing: markOwnSendProcessing,
    isConnected,
    supportsSteering,
    supportsSendingOverBackgroundWork,
    onSessionEstablished: handleSessionEstablished,
    prepareNewSessionProject: newSessionWorktree.prepare,
    onFileOpen,
    onShowSettings,
    onClearContext: handleClearContext,
    onForkSession: !isSideVariant && supportsSessionForking ? handleForkCurrentSession : undefined,
    scrollToBottom,
    addMessage,
    setIsUserScrolledUp,
    setPendingPermissionRequests,
    resolvePermissionModeForProvider,
    supportsSideQuestions: isSideVariant ? false : supportsSideQuestions,
    hasActiveSwarm: !isSideVariant && Boolean(sessionSwarm.swarm),
    onOpenSwarmBoard: !isSideVariant ? handleOpenSwarmBoard : undefined,
    disableDraftPersistence: isSideVariant,
    quotedSnippet: isSideVariant ? quotedSnippet : null,
    onClearQuotedSnippet: isSideVariant ? onClearQuotedSnippet : undefined,
  });

  const [isDetachingDesktop, setIsDetachingDesktop] = useState(false);
  const [detachDesktopError, setDetachDesktopError] = useState<string | null>(null);
  const [detachedDesktopSessionId, setDetachedDesktopSessionId] = useState<string | null>(null);
  const activeSelectedSessionIdRef = useRef<string | null>(selectedSession?.id ?? null);
  activeSelectedSessionIdRef.current = selectedSession?.id ?? null;

  useEffect(() => {
    setDetachDesktopError(null);
  }, [selectedSession?.id]);

  const isDesktopOwnedSession = !isSideVariant
    && Boolean(selectedSession?.desktopOwned)
    && detachedDesktopSessionId !== selectedSession?.id;

  const handleDetachFromDesktop = useCallback(async () => {
    const targetSessionId = selectedSession?.id;
    if (!targetSessionId || isDetachingDesktop) {
      return;
    }

    setIsDetachingDesktop(true);
    setDetachDesktopError(null);
    try {
      const response = await api.detachDesktopSession(targetSessionId);
      const payload = await response.json().catch(() => null) as {
        error?: string | { message?: string };
        message?: string;
      } | null;
      if (!response.ok) {
        const errorMessage =
          (typeof payload?.error === 'string' ? payload.error : payload?.error?.message)
          || payload?.message
          || t('composer.desktopOwned.error', {
            defaultValue: 'Could not detach session from Antigravity Desktop.',
          });
        throw new Error(errorMessage);
      }

      setDetachedDesktopSessionId(targetSessionId);
      onSessionDetachDesktop?.(targetSessionId);
      if (activeSelectedSessionIdRef.current === targetSessionId) {
        textareaRef.current?.focus();
      }
    } catch (error) {
      if (activeSelectedSessionIdRef.current === targetSessionId) {
        setDetachDesktopError(
          error instanceof Error
            ? error.message
            : t('composer.desktopOwned.error', {
                defaultValue: 'Could not detach session from Antigravity Desktop.',
              }),
        );
      }
    } finally {
      setIsDetachingDesktop(false);
    }
  }, [api, isDetachingDesktop, onSessionDetachDesktop, selectedSession?.id, t, textareaRef]);

  useChatRealtimeHandlers({
    isActive,
    subscribe,
    provider,
    selectedSession,
    currentSessionId,
    setTokenBudget,
    pendingPermissionRequests,
    setPendingPermissionRequests,
    streamTimerRef,
    accumulatedStreamRef,
    lastSeqRef,
    statusCheckSentAtRef,
    watchedRunSessionsRef,
    pendingReplayResetSessionsRef,
    onSessionProcessing,
    onSessionIdle,
    onSessionBackground,
    getSessionActivity,
    requestLatestMessages,
    sessionStore,
    onSessionOpenElsewhere: askToTakeOverSession,
    onBackgroundWorkRefusal: askAfterBackgroundWorkRefusal,
    onSteerOutcome: handleSteerOutcome,
    scopedToViewedSession: isSideVariant,
    excludedSessionId: isSideVariant ? null : excludedSessionId,
  });

  const {
    scheduledMessages,
    schedule: scheduleMessage,
    cancel: cancelScheduledMessage,
    refresh: refreshScheduledMessages,
  } = useScheduledMessages(isSideVariant ? null : (selectedSession?.id || currentSessionId || null), subscribe);

  const { refresh: refreshSessionGoal } = sessionGoal;
  const { refresh: refreshSessionSwarm } = sessionSwarm;

  // Lets other modules (the quick settings Commands tab) hand text to the
  // composer: append it after a separating space, then focus the textarea with
  // the caret at the end once React has rendered the new value.
  const insertComposerText = useCallback((text: string) => {
    setInput((previous) => {
      const separator = previous && !/\s$/.test(previous) ? ' ' : '';
      return `${previous}${separator}${text}`;
    });
    window.requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea) {
        return;
      }
      textarea.focus();
      const caretPosition = textarea.value.length;
      textarea.setSelectionRange(caretPosition, caretPosition);
    });
  }, [setInput, textareaRef]);

  // Refreshes only the currently open session (history, realtime subscription,
  // token usage, Codex goal, Antigravity swarm, and scheduled messages) without
  // reloading the workspace or affecting other open sessions/tabs.
  const refreshCurrentSession = useCallback(async () => {
    if (!(selectedSession?.id || currentSessionId)) {
      return;
    }
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      reconnect?.();
    }
    refreshSessionGoal();
    refreshSessionSwarm();
    await Promise.all([refreshSessionState(), refreshScheduledMessages()]);
  }, [
    currentSessionId,
    reconnect,
    refreshScheduledMessages,
    refreshSessionGoal,
    refreshSessionState,
    refreshSessionSwarm,
    selectedSession?.id,
    ws,
  ]);

  usePaletteOpsRegister(isSideVariant ? {} : { insertComposerText, refreshCurrentSession });

  useEscapeToAbortSession({
    canAbortSession,
    onAbortSession: handleAbortSession,
    composerRef: textareaRef,
    isSideVariant,
  });

  useEffect(() => {
    return () => {
      resetStreamingState();
    };
  }, [resetStreamingState]);

  /**
   * Branches the conversation into a new session that ends at this message,
   * then opens it. The session being viewed is left exactly as it was.
   */
  const handleForkFromMessage = useCallback(async (message: ChatMessage) => {
    const anchorId = message.forkAnchorId || message.transcriptAnchorId;
    const sourceSessionId = selectedSession?.id;
    if (!anchorId || !sourceSessionId) return;

    try {
      const response = await api.forkSession(sourceSessionId, { upToAnchorId: anchorId });
      const payload = await response.json();
      const forkedSessionId = payload?.data?.sessionId;
      if (!response.ok || typeof forkedSessionId !== 'string') {
        throw new Error(payload?.error?.message || payload?.error || payload?.message || `HTTP ${response.status}`);
      }
      onNavigateToSession?.(forkedSessionId);
    } catch (error) {
      console.error('Error forking session:', error);
      window.alert(error instanceof Error ? error.message : 'Could not fork this session.');
    }
  }, [api, onNavigateToSession, selectedSession?.id]);

  /**
   * Hands the composer's current text to the server to send later, and clears
   * the box as a send would — the message has left the composer either way.
   */
  const handleScheduleMessage = useCallback(async (scheduledFor: Date) => {
    const content = input.trim();
    if (!content) return;

    const scheduled = await scheduleMessage({
      content,
      scheduledFor,
      options: { model: currentProviderModel, effort: currentProviderEffort, permissionMode },
    });
    if (scheduled) {
      setInput('');
    }
  }, [currentProviderEffort, currentProviderModel, input, permissionMode, scheduleMessage, setInput]);

  const permissionContextValue = useMemo(() => ({
    pendingPermissionRequests,
    handlePermissionDecision,
  }), [pendingPermissionRequests, handlePermissionDecision]);

  // Lets a workflow card fetch its agents' timelines for this session.
  const transcriptSessionId = currentSessionId || selectedSession?.id || null;
  const transcriptSessionValue = useMemo(() => ({ sessionId: transcriptSessionId }), [transcriptSessionId]);

  // The viewer an agent card, a command row or a background-task chip opens
  // to show an agent's whole transcript or a command's output. What it shows
  // belongs to the session it was opened from, so a switch closes it.
  const [subagentViewer, setSubagentViewer] = useState<{ sessionId: string | null; target: SubagentViewerTarget } | null>(null);
  const subagentViewerTarget = subagentViewer?.sessionId === transcriptSessionId ? subagentViewer.target : null;
  const openSubagentViewer = useCallback(
    (target: SubagentViewerTarget) => setSubagentViewer({ sessionId: transcriptSessionId, target }),
    [transcriptSessionId],
  );
  const closeSubagentViewer = useCallback(() => setSubagentViewer(null), []);

  // The workspace header's background-work list sits outside this component;
  // a side chat's tasks are its own, not the session's.
  usePublishSessionBackgroundWork({
    enabled: !isSideVariant,
    sessionId: transcriptSessionId,
    messages: chatMessages,
    tasks: sessionActivity?.tasks,
    sendMessage,
    openViewer: transcriptSessionId ? openSubagentViewer : null,
    onReveal: revealMessage,
    onLoadAll: loadAllMessages,
    t: tCommon,
  });

  // A composer pick becomes the default for new chats and, when a session is
  // open, is recorded against that session so reopening it restores this model.
  // The empty state picks for any provider, the composer for its own. Either
  // pick also replaces the model a new chat takes from its project.
  const pickProviderModel = useCallback((targetProvider: LLMProvider, model: string) => {
    selectProviderModel(targetProvider, model)
      .catch((error) => console.error('Error changing the model:', error));
  }, [selectProviderModel]);
  const handleSelectComposerModel = useCallback((model: string) => {
    pickProviderModel(provider, model);
  }, [pickProviderModel, provider]);

  const handleSelectComposerEffort = useCallback(async (effort: string) => {
    try {
      await selectProviderEffort(provider, effort);
    } catch (error) {
      console.error('Error changing the active session reasoning effort:', error);
    }
  }, [provider, selectProviderEffort]);

  // Mirrors ChatComposer's own visibility check so the message pane can
  // reserve enough bottom space to keep the floating status tab from
  // overlapping the last message.
  const hasActivityIndicator = Boolean(sessionActivity && pendingPermissionRequests.length === 0);

  const selectedProviderLabel =
    provider === 'antigravity'
      ? 'Google Antigravity'
      : provider === 'cursor'
      ? t('messageTypes.cursor')
      : provider === 'codex'
        ? t('messageTypes.codex')
        : provider === 'opencode'
            ? t('messageTypes.opencode', { defaultValue: 'OpenCode' })
          : provider === 'copilot'
            ? t('messageTypes.copilot', { defaultValue: 'GitHub Copilot' })
          : t('messageTypes.claude');

  if (!selectedProject) {
    return (
      <div className="flex h-full items-center justify-center">
        <div className="text-center text-muted-foreground">
          <p className="text-sm">
            {t('projectSelection.startChatWithProvider', {
              provider: selectedProviderLabel,
              defaultValue: 'Select a project to start chatting with {{provider}}',
            })}
          </p>
        </div>
      </div>
    );
  }


  return (
    <PermissionContext.Provider value={permissionContextValue}>
      <TranscriptFollowupContext.Provider value={editingAnchorId ? null : insertFollowupPrompt}>
      <div ref={rootContainerRef} className="flex h-full min-h-0 flex-col">
        {!isSideVariant && (
          <SessionGoalBanner
            key={goalSessionId}
            goal={sessionGoal.goal}
            loading={sessionGoal.loading}
            error={sessionGoal.error}
            onRefresh={sessionGoal.refresh}
          />
        )}
        {!isSideVariant && effectiveSessionProvider === 'antigravity' && (
          <SessionSwarmBanner
            key={swarmSessionId ?? 'no-swarm'}
            swarm={sessionSwarm.swarm}
            loading={sessionSwarm.loading}
            expanded={swarmBoardExpanded}
            onToggleExpanded={handleToggleSwarmBoard}
            onRefresh={sessionSwarm.refresh}
            onLoadMemberMessages={sessionSwarm.loadMemberMessages}
          />
        )}
        <TranscriptSessionContext.Provider value={transcriptSessionValue}>
          <SubagentViewerContext.Provider value={transcriptSessionId ? openSubagentViewer : null}>
            <ChatMessagesPane
              scrollContainerRef={scrollContainerRef}
              // Not redundant with the `scroll` listener. A first page is 20 rows,
              // tool results fold into their calls, and the "load earlier" link is
              // hidden while more pages exist — so a short transcript is often not
              // scrollable at all and never emits `scroll`. Wheel and touch are
              // then the only way to reach the top pager or the "load all" overlay.
              onWheel={handleHistoryScrollIntent}
              onTouchMove={handleHistoryScrollIntent}
              isLoadingSessionMessages={isLoadingSessionMessages}
              isRefreshingSessionMessages={isRefreshingSessionMessages}
              isProcessing={isProcessing}
              hasActivityIndicator={hasActivityIndicator}
              chatMessages={chatMessages}
              selectedSession={selectedSession}
              currentSessionId={currentSessionId}
              provider={provider}
              setProvider={setProvider}
              textareaRef={textareaRef}
              providerModels={providerModels}
              setProviderModel={pickProviderModel}
              providerModelCatalog={providerModelCatalog}
              providerModelActions={providerModelActions}
              providerModelsLoading={providerModelsLoading}
              tasksEnabled={tasksEnabled}
              isTaskMasterInstalled={isTaskMasterInstalled}
              onShowAllTasks={onShowAllTasks}
              setInput={setInput}
              newSessionWorktree={newSessionWorktree}
              isLoadingMoreMessages={isLoadingMoreMessages}
              historyError={historyError}
              hasMoreMessages={hasMoreMessages}
              totalMessages={totalMessages}
              totalIsExact={sessionStore.getSessionSlot(selectedSession?.id || currentSessionId || '')?.totalIsExact}
              sessionMessagesCount={chatMessages.length}
              visibleMessageCount={visibleMessageCount}
              visibleMessages={visibleMessages}
              loadEarlierMessages={loadEarlierMessages}
              revealMessage={revealMessage}
              backgroundTasks={sessionActivity?.tasks}
              sendMessage={sendMessage}
              loadAllMessages={loadAllMessages}
              allMessagesLoaded={allMessagesLoaded}
              isLoadingAllMessages={isLoadingAllMessages}
              loadAllJustFinished={loadAllJustFinished}
              showLoadAllOverlay={showLoadAllOverlay}
              createDiff={createDiff}
              onFileOpen={onFileOpen}
              onShowSettings={onShowSettings}
              onGrantToolPermission={handleGrantToolPermission}
              showRawParameters={showRawParameters}
              showThinking={showThinking}
              selectedProject={selectedProject}
              // Editing replaces the turn and everything after it, so it is only
              // offered when the session is idle — a half-truncated transcript with
              // a live stream writing into it is not recoverable.
              onEditMessage={supportsMessageEditing && !isProcessing ? beginEditMessage : undefined}
              onForkFromMessage={!isSideVariant && supportsSessionForking ? handleForkFromMessage : undefined}
              onLoadFullTranscript={isSideVariant ? undefined : loadFullTranscript}
              variant={variant}
              inheritedCutoff={isSideVariant ? inheritedCutoff : null}
              onAskSelectionInSideChat={
                !isSideVariant && supportsSessionForking ? onAskSelectionInSideChat : undefined
              }
            />
            <SubagentTranscriptDrawer
              target={subagentViewerTarget}
              sessionId={transcriptSessionId}
              onClose={closeSubagentViewer}
              onFileOpen={onFileOpen}
              createDiff={createDiff}
              selectedProject={selectedProject}
            />
          </SubagentViewerContext.Provider>
        </TranscriptSessionContext.Provider>

        <div className="relative flex-shrink-0">
          {isUserScrolledUp && chatMessages.length > 0 && (
            <div className="pointer-events-none absolute -top-11 left-0 right-0 z-20 flex justify-center">
              <button
                type="button"
                onClick={scrollToBottomAndReset}
                aria-label={t('input.scrollToBottom', { defaultValue: 'Scroll to bottom' })}
                className="pointer-events-auto flex h-8 w-8 items-center justify-center rounded-full border border-border/50 bg-card text-muted-foreground shadow-sm transition-all duration-200 hover:bg-accent hover:text-foreground"
                title={t('input.scrollToBottom', { defaultValue: 'Scroll to bottom' })}
              >
                <ArrowDownIcon className="h-4 w-4" aria-hidden />
              </button>
            </div>
          )}

          <ChatComposer
          pendingPermissionRequests={pendingPermissionRequests}
          handlePermissionDecision={handlePermissionDecision}
          handleGrantToolPermission={handleGrantToolPermission}
          activity={sessionActivity}
          isLoading={isProcessing}
          onAbortSession={handleAbortSession}
          onSteerQueued={supportsSteering ? handleSteerQueued : undefined}
          sendJoinsRunningTurn={sendsJoinRunningTurn(provider, supportsSteering)}
          onQueueUntilTurnEnds={handleQueueUntilTurnEnds}
          canSteer={steering.canSteerQueued}
          steerUnavailableReason={steering.queuedUnavailableReason}
          isSteering={isSteering}
          steerError={steerError}
          steeringMessageId={steeringMessageId}
          canAbortSession={canAbortSession}
          permissionMode={permissionMode}
          availablePermissionModes={availablePermissionModes}
          onSelectPermissionMode={selectPermissionMode}
          providerLabel={selectedProviderLabel}
          effort={currentProviderEffort}
          availableEffortOptions={currentProviderEffortOptions}
          defaultEffort={currentProviderDefaultEffort}
          onSelectEffort={handleSelectComposerEffort}
          model={currentProviderModel}
          availableModelOptions={currentProviderModelOptions}
          onSelectModel={handleSelectComposerModel}
          modelsLoading={providerModelsLoading}
          tokenBudget={tokenBudget}
          onShowTokenUsage={showCostModal}
          onClearContext={supportsContextClearing && (currentSessionId || selectedSession?.id) ? handleClearContextClick : undefined}
          isEditingSentMessage={Boolean(editingAnchorId)}
          onCancelEditMessage={cancelEditMessage}
          scheduledMessages={scheduledMessages}
          onScheduleMessage={handleScheduleMessage}
          onCancelScheduledMessage={cancelScheduledMessage}
          slashCommandsCount={slashCommandsCount}
          onToggleCommandMenu={handleToggleCommandMenu}
          hasInput={Boolean(input.trim())}
          onClearInput={handleClearInput}
          onSubmit={handleSubmit}
          isDragActive={isDragActive}
          queuedDraft={queuedDraft}
          queuedDrafts={queuedDrafts}
          backgroundSendPrompt={backgroundSendPrompt}
          onResolveBackgroundSendPrompt={resolveBackgroundSendPrompt}
          takeOverPrompt={takeOverPrompt}
          onResolveTakeOverPrompt={resolveTakeOverPrompt}
          onEditQueuedDraft={editQueuedDraft}
          onDeleteQueuedDraft={deleteQueuedDraft}
          onSendMenuChoice={handleSendMenuChoice}
          supportsSteering={supportsSteering}
          pendingSteers={pendingSteers}
          attachedFiles={attachedFiles}
          onRemoveAttachment={(index) =>
            setAttachedFiles((previous) =>
              previous.filter((_, currentIndex) => currentIndex !== index),
            )
          }
          attachmentRejections={attachmentRejections}
          onDismissAttachmentRejections={dismissAttachmentRejections}
          showFileDropdown={showFileDropdown}
          filteredFiles={filteredFiles}
          selectedFileIndex={selectedFileIndex}
          onSelectFile={selectFile}
          filteredCommands={filteredCommands}
          selectedCommandIndex={selectedCommandIndex}
          onCommandSelect={handleCommandSelect}
          onCloseCommandMenu={resetCommandMenuState}
          isCommandMenuOpen={showCommandMenu}
          frequentCommands={commandQuery ? [] : frequentCommands}
          getRootProps={getRootProps as (...args: unknown[]) => Record<string, unknown>}
          getInputProps={getInputProps as (...args: unknown[]) => Record<string, unknown>}
          openAttachmentPicker={openAttachmentPicker}
          inputHighlightRef={inputHighlightRef}
          renderInputWithMentions={renderInputWithMentions}
          textareaRef={textareaRef}
          focusRequest={composerFocusRequest + externalFocusRequest}
          input={input}
          onVoiceTranscript={isSideVariant ? undefined : handleVoiceTranscript}
          onReplaceVoiceDraft={isSideVariant ? undefined : replaceVoiceDraft}
          onReplaceComposerDraft={replaceComposerDraft}
          completionHistory={chatMessages}
          completionContextKey={JSON.stringify([
            selectedProject.projectId, selectedProject.fullPath, provider,
            currentSessionId || selectedSession?.id || 'new', isActive, editingAnchorId, variant,
          ])}
          voiceHistory={chatMessages}
          voiceContextKey={JSON.stringify([selectedProject.name, selectedProject.fullPath, currentSessionId || selectedSession?.id || 'new', isActive, variant])}
          voiceRecordingAllowed={!isSideVariant && isActive}
          onInputChange={handleInputChange}
          onTextareaClick={handleTextareaClick}
          onTextareaKeyDown={handleKeyDown}
          onTextareaPaste={handlePaste}
          onTextareaScrollSync={syncInputOverlayScroll}
          onTextareaInput={handleTextareaInput}
          isInputFocused={isInputFocused}
          onInputFocusChange={handleInputFocusChange}
          placeholder={
            isSideVariant
              ? t('sideChat.inputPlaceholder', {
                  provider: selectedProviderLabel,
                  defaultValue: 'Ask a side question without affecting the main chat…',
                })
              : t('input.placeholder', { provider: selectedProviderLabel })
          }
          isTextareaExpanded={isTextareaExpanded}
          sendByCtrlEnter={sendByCtrlEnter}
          supportsSideQuestions={isSideVariant ? false : supportsSideQuestions}
          compact={isSideVariant}
          quotedSnippet={isSideVariant ? quotedSnippet : null}
          onClearQuotedSnippet={isSideVariant ? onClearQuotedSnippet : undefined}
          isDesktopOwned={isDesktopOwnedSession}
          isDetachingDesktop={isDetachingDesktop}
          detachDesktopError={detachDesktopError}
          onDetachDesktop={handleDetachFromDesktop}
        />
        </div>
      </div>

      <CommandResultModal
        payload={commandModalPayload}
        onClose={closeCommandModal}
        providerModelCatalog={providerModelCatalog}
        providerModelActions={providerModelActions}
        activeProvider={provider}
        activeProviderModel={currentProviderModel}
        savesPickOnSession={savesPickOnSession}
        onSelectProviderModel={selectProviderModel}
      />
      </TranscriptFollowupContext.Provider>
    </PermissionContext.Provider>
  );
}

// Marked pure so a page that imports the chat barrel without rendering this
// component (the shared-session page) does not download it and the composer
// state behind it.
export default /*#__PURE__*/ React.memo(ChatInterface);

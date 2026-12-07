import { useTranslation } from 'react-i18next';
import { memo, useMemo, useState } from 'react';
import type { Dispatch, RefObject, SetStateAction } from 'react';
import { ChevronDown, ChevronRight, Flame, MessageSquareText } from 'lucide-react';

import type { BackgroundTaskSummary,
  ChatMessage,
  Project,
  ProjectSession,
  LLMProvider,
  ProviderModelActions,
  ProviderModelsDefinition } from '@/shared/types';
import { useLazyRowObserver } from '@/modules/chat/hooks/useLazyRowObserver';
import ProviderSelectionEmptyState from '@/modules/chat/transcript/ProviderSelectionEmptyState';
import type { NewSessionWorktree } from '@/modules/chat/hooks/useNewSessionWorktree';
import TranscriptRows from '@/modules/chat/transcript/TranscriptRows';
import HistoryLoadingBar from '@/modules/chat/transcript/HistoryLoadingBar';
import LoadAllMessagesOverlay from '@/modules/chat/transcript/LoadAllMessagesOverlay';
import ChatExportMenu from '@/modules/chat/transcript/ChatExportMenu';
import { BackgroundTasksStrip } from '@/modules/chat/transcript/BackgroundTasksStrip';
import { TextSelectionSideChatPopover } from '@/modules/chat/transcript/TextSelectionSideChatPopover';

type ChatMessagesPaneProps = {
  scrollContainerRef: RefObject<HTMLDivElement>;
  onWheel: () => void;
  onTouchMove: () => void;
  isLoadingSessionMessages: boolean;
  /** True while refreshing a cached session's latest messages from the server. */
  isRefreshingSessionMessages?: boolean;
  /** True while the viewed session has an active provider run in flight. */
  isProcessing?: boolean;
  /** True while ChatComposer's floating activity/stop tab is rendered above the input. */
  hasActivityIndicator?: boolean;
  chatMessages: ChatMessage[];
  selectedSession: ProjectSession | null;
  currentSessionId: string | null;
  provider: LLMProvider;
  setProvider: (provider: LLMProvider) => void;
  textareaRef: RefObject<HTMLTextAreaElement>;
  providerModels: Record<LLMProvider, string>;
  setProviderModel: (provider: LLMProvider, model: string) => void;
  providerModelCatalog: Partial<Record<LLMProvider, ProviderModelsDefinition>>;
  providerModelActions: ProviderModelActions;
  providerModelsLoading: boolean;
  tasksEnabled: boolean;
  isTaskMasterInstalled: boolean | null;
  onShowAllTasks?: (() => void) | null;
  setInput: Dispatch<SetStateAction<string>>;
  newSessionWorktree?: NewSessionWorktree | null;
  isLoadingMoreMessages: boolean;
  historyError?: string | null;
  hasMoreMessages: boolean;
  totalMessages: number;
  totalIsExact?: boolean;
  sessionMessagesCount: number;
  visibleMessageCount: number;
  visibleMessages: ChatMessage[];
  loadEarlierMessages: () => void;
  revealMessage: (message: ChatMessage) => void;
  /** The session's running background tasks from the activity map, for the strip to list ones whose rows are not loaded. */
  backgroundTasks?: BackgroundTaskSummary[];
  /** The chat websocket's send, which the background-tasks strip stops a task over. */
  sendMessage: (message: unknown) => void;
  loadAllMessages: () => void;
  allMessagesLoaded: boolean;
  isLoadingAllMessages: boolean;
  loadAllJustFinished: boolean;
  showLoadAllOverlay: boolean;
  createDiff: any;
  onFileOpen?: (filePath: string, diffInfo?: unknown) => void;
  onShowSettings?: () => void;
  onGrantToolPermission: (suggestion: { entry: string; toolName: string }) => { success: boolean };
  showRawParameters?: boolean;
  showThinking?: boolean;
  selectedProject: Project;
  /** Loads an already-sent message back into the composer; absent when the provider cannot re-run from a point. */
  onEditMessage?: (message: ChatMessage) => void;
  /** Branches the conversation into a new session ending at a message. */
  onForkFromMessage?: (message: ChatMessage) => void;
  /** Fetches the whole transcript for an export, which otherwise only sees the loaded page. */
  onLoadFullTranscript?: () => Promise<ChatMessage[]>;
  /** Layout variant: 'side' renders compact chrome, collapses inherited pre-fork history, and hides main-only controls. */
  variant?: 'main' | 'side';
  /** Inherited message boundary for a forked side chat (messages up to this id/count stay collapsed behind a toggle). */
  inheritedCutoff?: {
    lastInheritedMessageId: string | null;
    inheritedMessageCount: number;
  } | null;
  /** Main chat callback triggered when the user selects text and clicks the floating Side Chat action. */
  onAskSelectionInSideChat?: (selectedText: string) => void;
};

/**
 * Rendered by chat's ChatInterface as the scrolling transcript: the message
 * list and tool groups, the export menu, the provider empty state and the
 * load-all-history overlay.
 */
function ChatMessagesPane({
  scrollContainerRef,
  onWheel,
  onTouchMove,
  isLoadingSessionMessages,
  isRefreshingSessionMessages = false,
  isProcessing = false,
  hasActivityIndicator = false,
  chatMessages,
  selectedSession,
  currentSessionId,
  provider,
  setProvider,
  textareaRef,
  providerModels,
  setProviderModel,
  providerModelCatalog,
  providerModelActions,
  providerModelsLoading,
  tasksEnabled,
  isTaskMasterInstalled,
  onShowAllTasks,
  setInput,
  newSessionWorktree = null,
  isLoadingMoreMessages,
  historyError,
  hasMoreMessages,
  totalMessages,
  totalIsExact = true,
  sessionMessagesCount,
  visibleMessageCount,
  visibleMessages,
  loadEarlierMessages,
  revealMessage,
  backgroundTasks,
  sendMessage,
  loadAllMessages,
  allMessagesLoaded,
  isLoadingAllMessages,
  loadAllJustFinished,
  showLoadAllOverlay,
  createDiff,
  onEditMessage,
  onForkFromMessage,
  onLoadFullTranscript,
  onFileOpen,
  onShowSettings,
  onGrantToolPermission,
  showRawParameters,
  showThinking,
  selectedProject,
  variant = 'main',
  inheritedCutoff = null,
  onAskSelectionInSideChat,
}: ChatMessagesPaneProps) {
  const { t } = useTranslation('chat');
  const lazyRows = useLazyRowObserver(scrollContainerRef);
  const isSideVariant = variant === 'side';
  const sessionIdKey = selectedSession?.id || currentSessionId || null;
  const [expandedInheritedForSession, setExpandedInheritedForSession] = useState<string | null>(null);
  const showInheritedHistory = Boolean(sessionIdKey && expandedInheritedForSession === sessionIdKey);

  const { displayedMessages, collapsedInheritedCount } = useMemo(() => {
    if (!isSideVariant || showInheritedHistory || !inheritedCutoff) {
      return { displayedMessages: visibleMessages, collapsedInheritedCount: 0 };
    }

    const { lastInheritedMessageId, inheritedMessageCount } = inheritedCutoff;
    if (lastInheritedMessageId) {
      const boundaryIndex = visibleMessages.findIndex(
        (message) => message.sourceId === lastInheritedMessageId || message.id === lastInheritedMessageId,
      );
      if (boundaryIndex >= 0) {
        const afterBoundary = visibleMessages.slice(boundaryIndex + 1);
        const hiddenCount = Math.max(inheritedMessageCount, boundaryIndex + 1);
        return { displayedMessages: afterBoundary, collapsedInheritedCount: hiddenCount };
      }
    }

    // If the side chat has not yet produced any new turn beyond the inherited count,
    // keep the inherited transcript collapsed behind the toggle.
    if (inheritedMessageCount > 0) {
      if (totalMessages <= inheritedMessageCount && visibleMessages.length <= inheritedMessageCount) {
        const localOnly = visibleMessages.filter((message) => !message.sourceId);
        return {
          displayedMessages: localOnly,
          collapsedInheritedCount: Math.max(inheritedMessageCount, visibleMessages.length - localOnly.length),
        };
      }
      if (!hasMoreMessages && visibleMessages.length > inheritedMessageCount) {
        return {
          displayedMessages: visibleMessages.slice(inheritedMessageCount),
          collapsedInheritedCount: inheritedMessageCount,
        };
      }
    }

    return { displayedMessages: visibleMessages, collapsedInheritedCount: 0 };
  }, [hasMoreMessages, inheritedCutoff, isSideVariant, showInheritedHistory, totalMessages, visibleMessages]);

  return (
    <div
      ref={scrollContainerRef}
      onWheel={onWheel}
      onTouchMove={onTouchMove}
      className={`chat-messages-pane relative min-h-0 flex-1 overflow-y-auto overflow-x-hidden ${
        isSideVariant ? 'pt-2.5' : 'pt-3 sm:pt-4'
      } ${
        hasActivityIndicator ? 'pb-12 sm:pb-14' : isSideVariant ? 'pb-2.5' : 'pb-3 sm:pb-4'
      }`}
    >
      <HistoryLoadingBar
        isLoadingSessionMessages={isLoadingSessionMessages}
        isRefreshingSessionMessages={isRefreshingSessionMessages}
        isLoadingMoreMessages={isLoadingMoreMessages}
        isLoadingAllMessages={isLoadingAllMessages}
        loadedMessages={sessionMessagesCount}
        totalMessages={totalMessages}
        totalIsExact={totalIsExact}
        compact={isSideVariant}
      />
      {!isSideVariant && onAskSelectionInSideChat && (
        <TextSelectionSideChatPopover
          containerRef={scrollContainerRef}
          enabled={Boolean(selectedSession?.id && chatMessages.length > 0)}
          onAskInSideChat={onAskSelectionInSideChat}
        />
      )}
      {!isSideVariant && chatMessages.length > 0 && (
        <div className="pointer-events-none sticky right-4 top-3 z-10 mb-2 flex items-start justify-between gap-2 sm:px-4">
          {/* Running background work stays in view while the transcript scrolls under it. */}
          <div className="pointer-events-auto min-w-0 pl-4 sm:pl-0">
            <BackgroundTasksStrip
              messages={chatMessages}
              tasks={backgroundTasks}
              sessionId={selectedSession?.id || currentSessionId}
              sendMessage={sendMessage}
              onReveal={revealMessage}
              onLoadAll={loadAllMessages}
            />
          </div>
          <div className="pointer-events-auto">
            <ChatExportMenu
              messages={chatMessages}
              sessionTitle={selectedSession?.summary || selectedSession?.title}
              provider={provider}
              selectedProject={selectedProject}
              createDiff={createDiff}
              onLoadFullTranscript={onLoadFullTranscript}
            />
          </div>
        </div>
      )}
      <div className={`mx-auto w-full ${isSideVariant ? 'max-w-full space-y-2.5 px-3' : 'chat-content-width space-y-3 px-2 sm:space-y-4 sm:px-4'}`}>
      {historyError && (
        <div role="alert" className="rounded-md border border-amber-300 px-3 py-2 text-sm text-amber-800 dark:text-amber-200">
          <p>{t('session.messages.loadFailed', { defaultValue: 'History could not be loaded. Retry, or reload the full conversation.' })}</p>
          <p className="mt-1 break-words text-xs">{historyError}</p>
          <button type="button" className="mt-2 underline" disabled={isLoadingAllMessages || isLoadingMoreMessages} onClick={loadAllMessages}>
            {t('session.messages.loadAll')}
          </button>
        </div>
      )}
      {isSideVariant && (collapsedInheritedCount > 0 || (showInheritedHistory && (inheritedCutoff?.inheritedMessageCount ?? 0) > 0)) && (
        <div className="flex justify-center">
          <button
            type="button"
            onClick={() => setExpandedInheritedForSession((prev) => (prev === sessionIdKey ? null : sessionIdKey))}
            className="inline-flex items-center gap-1.5 rounded-full border border-border/60 bg-muted/40 px-3 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            {showInheritedHistory ? (
              <>
                <ChevronDown className="h-3 w-3" aria-hidden />
                <span>{t('sideChat.hideInherited', { defaultValue: 'Hide inherited context' })}</span>
              </>
            ) : (
              <>
                <ChevronRight className="h-3 w-3" aria-hidden />
                <span>
                  {t('sideChat.showInherited', {
                    count: collapsedInheritedCount,
                    defaultValue: 'Inherited context · Show {{count}} earlier messages',
                  })}
                </span>
              </>
            )}
          </button>
        </div>
      )}
      {(isLoadingSessionMessages || isProcessing) && chatMessages.length === 0 ? (
        <div className="mx-auto mt-10 max-w-xs text-center text-gray-500 dark:text-gray-400">
          <div className="flex items-center justify-center space-x-2">
            <div className="h-4 w-4 animate-spin rounded-full border-2 border-primary/25 border-t-primary" />
            <p className="text-sm font-medium text-foreground/80">
              {isLoadingSessionMessages
                ? t('session.loading.latestMessages', { defaultValue: 'Loading latest messages...' })
                : t('session.loading.sessionMessages')}
            </p>
          </div>
          <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-primary/15">
            <div
              className={
                isLoadingSessionMessages
                  ? 'history-loading-indeterminate h-full w-full rounded-full bg-primary/80'
                  : 'h-full w-2/5 animate-pulse rounded-full bg-primary/70'
              }
            />
          </div>
        </div>
      ) : !isSideVariant && chatMessages.length === 0 ? (
        <ProviderSelectionEmptyState
          selectedSession={selectedSession}
          currentSessionId={currentSessionId}
          provider={provider}
          setProvider={setProvider}
          textareaRef={textareaRef}
          providerModels={providerModels}
          setProviderModel={setProviderModel}
          providerModelCatalog={providerModelCatalog}
          providerModelActions={providerModelActions}
          providerModelsLoading={providerModelsLoading}
          tasksEnabled={tasksEnabled}
          isTaskMasterInstalled={isTaskMasterInstalled}
          onShowAllTasks={onShowAllTasks}
          setInput={setInput}
          newSessionWorktree={newSessionWorktree}
        />
      ) : isSideVariant && displayedMessages.length === 0 && !isProcessing ? (
        <div className="flex flex-col items-center justify-center px-4 py-10 text-center">
          <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-xl border border-border/60 bg-muted/50 text-primary">
            <MessageSquareText className="h-5 w-5" aria-hidden />
          </div>
          <p className="text-sm font-medium text-foreground">
            {t('sideChat.emptyTitle', { defaultValue: 'Ask anything on the side' })}
          </p>
          <p className="mt-1 max-w-[26rem] text-xs leading-relaxed text-muted-foreground">
            {t('sideChat.emptyDescription', {
              defaultValue: 'This thread sees the current conversation without polluting its context. You can have multi-turn follow-ups here.',
            })}
          </p>
          <p className="mt-3 inline-flex items-center gap-1 rounded-full border border-border/50 bg-muted/30 px-2.5 py-0.5 text-[11px] text-muted-foreground">
            <Flame className="h-3 w-3 text-amber-500" aria-hidden />
            <span>{t('sideChat.ephemeralHint', { defaultValue: 'Deleted automatically on close · never archived' })}</span>
          </p>
        </div>
      ) : (
        <>
          {/* Loading indicator for older messages (hide when load-all is active) */}
          {(!isSideVariant || showInheritedHistory) && isLoadingMoreMessages && !isLoadingAllMessages && !allMessagesLoaded && (
            <div className="py-3 text-center text-gray-500 dark:text-gray-400">
              <div className="flex items-center justify-center space-x-2">
                <div className="h-4 w-4 animate-spin rounded-full border-b-2 border-gray-400" />
                <p className="text-sm">{t('session.loading.olderMessages')}</p>
              </div>
            </div>
          )}

          {/* Persistent controls still work when tool grouping adds no scroll height. */}
          {(!isSideVariant || showInheritedHistory) && (hasMoreMessages || chatMessages.length > visibleMessageCount) && (
            <div className="border-b border-gray-200 py-2 text-center text-sm text-gray-500 dark:border-gray-700 dark:text-gray-400">
              {totalMessages > 0 && totalIsExact && (
                <span>
                  {t('session.messages.showingOf', { shown: sessionMessagesCount, total: totalMessages })}{' '}
                  <span className="text-xs">{t('session.messages.scrollToLoad')}</span>
                </span>
              )}
              <div className="mt-2 flex justify-center gap-4">
                <button type="button" className="text-blue-600 underline disabled:opacity-50 dark:text-blue-400"
                  disabled={isLoadingMoreMessages || isLoadingAllMessages} onClick={loadEarlierMessages}>
                  {t('session.messages.loadEarlier')}
                </button>
                <button type="button" className="text-blue-600 underline disabled:opacity-50 dark:text-blue-400"
                  disabled={isLoadingMoreMessages || isLoadingAllMessages} onClick={loadAllMessages}>
                  {t('session.messages.loadAll')}
                </button>
              </div>
            </div>
          )}

          {(!isSideVariant || showInheritedHistory) && (
            <LoadAllMessagesOverlay
              showLoadAllOverlay={showLoadAllOverlay && !isLoadingAllMessages}
              isLoadingAllMessages={false}
              loadAllJustFinished={loadAllJustFinished}
              totalMessages={totalMessages}
              loadedMessages={sessionMessagesCount}
              totalIsExact={totalIsExact}
              onLoadAllMessages={loadAllMessages}
            />
          )}

          <TranscriptRows
            messages={displayedMessages}
            lazyRows={lazyRows}
            createDiff={createDiff}
            onFileOpen={onFileOpen}
            onShowSettings={onShowSettings}
            onGrantToolPermission={onGrantToolPermission}
            showRawParameters={showRawParameters}
            showThinking={showThinking}
            isProcessing={isProcessing}
            selectedProject={selectedProject}
            provider={provider}
            onEditMessage={onEditMessage}
            onForkFromMessage={onForkFromMessage}
          />
        </>
      )}
      </div>
    </div>
  );
}

export default memo(ChatMessagesPane);

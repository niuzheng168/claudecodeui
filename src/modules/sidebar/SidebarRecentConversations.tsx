import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Loader2, MessageSquare } from 'lucide-react';
import type { MouseEvent } from 'react';
import type { TFunction } from 'i18next';

import { Button, LLMProviderLogo, Tooltip } from '@/shared/ui';
import { cn } from '@/shared/utils';
import type { ProjectSession, RecentConversationListItem, SessionRowActions } from '@/shared/types';
import { formatCompactAge } from '@/modules/sidebar/utils/sidebarProjectFormatting';
import { buildSessionTree, countDescendants, findAncestorIds } from '@/modules/sidebar/utils/sessionTree';
import type { SessionTreeNode } from '@/modules/sidebar/utils/sessionTree';
import SessionOptions from '@/modules/sidebar/SessionOptions';
import { useSessionPins } from '@/modules/sidebar/hooks/useSessionPins';

const getConversationId = (conversation: RecentConversationListItem) => conversation.sessionId;
const getConversationParentId = (conversation: RecentConversationListItem) => conversation.parentSessionId;
const MAX_INDENT_DEPTH = 3;

type SidebarRecentConversationsProps = {
  listKind?: 'recent' | 'pinned';
  /** Only remove pinned duplicates while SidebarContent is actually showing the pinned section. */
  excludePinned?: boolean;
  conversations: RecentConversationListItem[];
  total: number;
  hasMore: boolean;
  isLoading: boolean;
  isLoadingMore: boolean;
  hasError: boolean;
  selectedSession: ProjectSession | null;
  currentTime: Date;
  /**
   * The same row state and callbacks the Projects list hands its rows, so a
   * conversation can be renamed, copied, forked or archived from here too.
   */
  sessionActions: SessionRowActions;
  onConversationSelect: (
    projectId: string | null,
    sessionId: string,
    provider: string,
  ) => void;
  onLoadMore: () => void;
  onRetry: () => void;
  t: TFunction;
};

function RecentConversationSkeleton() {
  return (
    <div className="space-y-1 px-1" aria-label="Loading recent conversations">
      {Array.from({ length: 8 }).map((_, index) => (
        <div key={index} className="flex items-center gap-2 rounded-lg px-2 py-2.5">
          <div className="h-7 w-7 animate-pulse rounded-md bg-muted" />
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="h-3 animate-pulse rounded bg-muted" style={{ width: `${72 - index * 3}%` }} />
            <div className="h-2.5 w-1/2 animate-pulse rounded bg-muted/70" />
          </div>
        </div>
      ))}
    </div>
  );
}

/** Rendered by SidebarContent in the recents search mode to list recently active sessions across all projects. */
export default function SidebarRecentConversations({
  listKind = 'recent',
  excludePinned = false,
  conversations,
  total,
  hasMore,
  isLoading,
  isLoadingMore,
  hasError,
  selectedSession,
  currentTime,
  sessionActions,
  onConversationSelect,
  onLoadMore,
  onRetry,
  t,
}: SidebarRecentConversationsProps) {
  // The row after the last conversation: once it scrolls into view, the next
  // page loads, so older conversations arrive without clicking the button.
  const loadMoreSentinelRef = useRef<HTMLDivElement>(null);
  // Latest onLoadMore, so a new callback identity does not rebuild the observer.
  const onLoadMoreRef = useRef(onLoadMore);
  // The list length when a page was last requested by scrolling. A page that
  // added nothing (e.g. all duplicates) leaves it unchanged, which stops the
  // automatic loading instead of requesting the same page in a loop.
  const autoLoadedAtLengthRef = useRef<number | null>(null);
  // A full reload replaces the list, so a page requested during it would be
  // dropped; the observer comes back once the reload finishes.
  const canAutoLoadMore = hasMore && !isLoading && !isLoadingMore && !hasError;
  const conversationCount = conversations.length;

  useEffect(() => {
    onLoadMoreRef.current = onLoadMore;
  }, [onLoadMore]);

  // A full reload starts a new list, which may again have the stopped length.
  useEffect(() => {
    if (isLoading) {
      autoLoadedAtLengthRef.current = null;
    }
  }, [isLoading]);

  useEffect(() => {
    const sentinel = loadMoreSentinelRef.current;
    if (
      !canAutoLoadMore
      || !sentinel
      || autoLoadedAtLengthRef.current === conversationCount
      || typeof IntersectionObserver === 'undefined'
    ) {
      return undefined;
    }

    // Re-created after each page (the loading flag and length change), so a
    // sentinel that is still visible after a short page loads the next one.
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) {
        return;
      }
      observer.disconnect();
      autoLoadedAtLengthRef.current = conversationCount;
      onLoadMoreRef.current();
    });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [canAutoLoadMore, conversationCount]);

  const pins = useSessionPins();
  const isPinnedList = listKind === 'pinned';
  const visibleConversations = useMemo(
    () => (isPinnedList || !pins || !excludePinned
      ? conversations
      : conversations.filter((conversation) => !pins.pinnedIds.has(conversation.sessionId))),
    [conversations, excludePinned, isPinnedList, pins],
  );

  const [collapsedAtSelection, setCollapsedAtSelection] = useState<ReadonlyMap<string, string | null>>(() => new Map());

  const conversationTree = useMemo(
    () => buildSessionTree(visibleConversations, { getId: getConversationId, getParentId: getConversationParentId }),
    [visibleConversations],
  );

  const selectedSessionId = selectedSession?.id ? String(selectedSession.id) : null;
  const selectedAncestorIds = useMemo(
    () => new Set(findAncestorIds(visibleConversations, { getId: getConversationId, getParentId: getConversationParentId }, selectedSessionId)),
    [visibleConversations, selectedSessionId],
  );
  const selectionRef = useRef({ selectedSessionId, selectedAncestorIds });
  useEffect(() => {
    selectionRef.current = { selectedSessionId, selectedAncestorIds };
  }, [selectedSessionId, selectedAncestorIds]);

  const isNodeCollapsed = (nodeId: string): boolean => {
    if (!collapsedAtSelection.has(nodeId)) {
      return false;
    }
    return !(selectedAncestorIds.has(nodeId) && collapsedAtSelection.get(nodeId) !== selectedSessionId);
  };

  const toggleChildren = useCallback((sessionId: string) => {
    const { selectedSessionId: currentSelectedId, selectedAncestorIds: currentAncestors } = selectionRef.current;
    setCollapsedAtSelection((previous) => {
      const next = new Map(previous);
      const currentlyCollapsed =
        previous.has(sessionId)
        && !(currentAncestors.has(sessionId) && previous.get(sessionId) !== currentSelectedId);
      if (currentlyCollapsed) {
        next.delete(sessionId);
      } else {
        next.set(sessionId, currentSelectedId);
      }
      return next;
    });
  }, []);
  if (isLoading && conversations.length === 0) {
    return <RecentConversationSkeleton />;
  }

  if (hasError && conversations.length === 0) {
    return (
      <div className="px-4 py-10 text-center">
        <MessageSquare className="mx-auto mb-3 h-6 w-6 text-muted-foreground" />
        <p className="text-sm font-medium text-foreground">
          {t('recent.loadFailed', 'Could not load recent conversations')}
        </p>
        <Button variant="ghost" size="sm" className="mt-2" onClick={onRetry}>
          {t('buttons.retry', { ns: 'common', defaultValue: 'Try again' })}
        </Button>
      </div>
    );
  }

  if (!isPinnedList && excludePinned && pins && pins.sessions.length > 0 && visibleConversations.length === 0 && !hasMore) {
    return null;
  }

  if (conversations.length === 0) {
    return (
      <div className="px-4 py-10 text-center">
        <MessageSquare className="mx-auto mb-3 h-6 w-6 text-muted-foreground" />
        <p className="text-sm font-medium text-foreground">
          {t('recent.emptyTitle', 'No conversations yet')}
        </p>
        <p className="mt-1 text-xs text-muted-foreground">
          {t('recent.emptyDescription', 'Your most recently updated conversations will appear here.')}
        </p>
      </div>
    );
  }

  const renderConversationNode = (node: SessionTreeNode<RecentConversationListItem>) => {
    const conversation = node.item;
    const isSelected = String(selectedSession?.id ?? '') === conversation.sessionId;
    const age = formatCompactAge(conversation.lastActivity, currentTime);
    const hasBackgroundWork = sessionActions.backgroundSessionIds.has(conversation.sessionId);
    const isProcessing = sessionActions.activeSessions.has(conversation.sessionId) && !hasBackgroundWork;
    const showAttentionIndicator =
      sessionActions.attentionSessionIds.has(conversation.sessionId) && !isSelected;
    // Resolved per row so a keystroke in one rename does not redraw the rest.
    const rename = sessionActions.activeRename;
    const sessionRename =
      rename?.target === 'session' && rename.id === conversation.sessionId ? rename : null;
    const hasChildren = node.children.length > 0;
    const isChildrenExpanded = !isNodeCollapsed(node.id);

    const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
        return;
      }
      event.preventDefault();
      onConversationSelect(
        conversation.projectId,
        conversation.sessionId,
        conversation.provider,
      );
    };

    const row = (
      <div className="group relative">
        {/*
          * Only the amber "needs attention" dot, and the spinner below. The
          * Projects row also has a green dot for a session touched recently,
          * which carries no information in a list ordered by recency.
          */}
        {showAttentionIndicator && (
          <div className="absolute left-0 top-1/2 -translate-x-1 -translate-y-1/2 transform">
            <Tooltip
              content={t('tooltips.attentionRequiredIndicator', { defaultValue: 'Session needs attention' })}
              position="right"
            >
              <div
                role="status"
                aria-label={t('tooltips.attentionRequiredIndicator', { defaultValue: 'Session needs attention' })}
                className="h-2 w-2 animate-pulse rounded-full bg-amber-500"
              />
            </Tooltip>
          </div>
        )}

        <div className="flex items-center gap-0.5">
          {hasChildren && (
            <button
              type="button"
              aria-label={`${isChildrenExpanded ? 'Collapse' : 'Expand'} child sessions for ${conversation.sessionTitle}`}
              aria-expanded={isChildrenExpanded}
              onClick={() => toggleChildren(conversation.sessionId)}
              className="flex h-6 w-5 flex-shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              {isChildrenExpanded ? (
                <ChevronDown className="h-3.5 w-3.5" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5" />
              )}
            </button>
          )}

          <a
            href={`/session/${conversation.sessionId}`}
            onClick={handleClick}
            data-testid="recent-conversation-row"
            className={cn(
              'flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-2 text-left transition-colors',
              pins ? 'pr-[4.5rem]' : 'pr-11',
              isSelected
                ? 'bg-primary/10 text-foreground'
                : 'text-foreground hover:bg-accent/60',
            )}
          >
            <span className={cn(
              'flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-md',
              isSelected ? 'bg-primary/10' : 'bg-muted/60',
            )}>
              <LLMProviderLogo provider={conversation.provider} className="h-3.5 w-3.5" />
            </span>

            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] font-normal leading-4">
                {conversation.sessionTitle}
              </span>
              <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[10px] leading-3 text-muted-foreground">
                <span className="truncate">{conversation.projectDisplayName}</span>
                {hasChildren && !isChildrenExpanded && (
                  <>
                    <span className="flex-shrink-0 text-muted-foreground/40">·</span>
                    <span className="flex-shrink-0 tabular-nums">+{countDescendants(node)}</span>
                  </>
                )}
                {isProcessing ? (
                  <>
                    <span className="flex-shrink-0 text-muted-foreground/40">·</span>
                    <Tooltip content={t('tooltips.processingSessionIndicator', 'Processing session')} position="top">
                      <Loader2 className="h-3 w-3 flex-shrink-0 animate-spin" />
                    </Tooltip>
                  </>
                ) : hasBackgroundWork ? (
                  // No spinner: nothing is responding. The purple of the
                  // workflow and agent cards says what is still running.
                  <>
                    <span className="flex-shrink-0 text-muted-foreground/40">·</span>
                    <Tooltip content={t('tooltips.backgroundWorkIndicator', 'Background work running')} position="top">
                      <span
                        role="status"
                        aria-label={t('tooltips.backgroundWorkIndicator', 'Background work running')}
                        className="h-2 w-2 flex-shrink-0 animate-pulse rounded-full bg-purple-500 dark:bg-purple-400"
                      />
                    </Tooltip>
                  </>
                ) : age && (
                  <>
                    <span className="flex-shrink-0 text-muted-foreground/40">·</span>
                    <time className="flex-shrink-0 tabular-nums" dateTime={conversation.lastActivity ?? undefined}>
                      {age}
                    </time>
                  </>
                )}
              </span>
            </span>
          </a>
        </div>

        <SessionOptions
          className="absolute right-2 top-1/2 -translate-y-1/2 transform"
          sessionId={conversation.sessionId}
          sessionName={conversation.sessionTitle}
          provider={conversation.provider}
          projectId={conversation.projectId}
          parentSessionId={conversation.parentSessionId}
          desktopOwned={conversation.desktopOwned}
          isProcessing={isProcessing}
          isEditing={sessionRename !== null}
          renameDraft={sessionRename?.draft ?? ''}
          onRenameDraftChange={sessionActions.onRenameDraftChange}
          onStartEditingSession={sessionActions.onStartEditingSession}
          onCancelEditingSession={sessionActions.onCancelEditingSession}
          onSaveEditingSession={sessionActions.onSaveEditingSession}
          onArchiveSession={sessionActions.onArchiveSession}
          onDeleteSession={sessionActions.onDeleteSession}
          onDetachSession={sessionActions.onDetachSession}
          onDetachDesktopSession={sessionActions.onDetachDesktopSession}
          // The fork path reads only the id, provider and owning project,
          // which is all a recents row knows about the session.
          onFork={sessionActions.onForkSession
            ? () => sessionActions.onForkSession?.({
              id: conversation.sessionId,
              summary: conversation.sessionTitle,
              __provider: conversation.provider,
              __projectId: conversation.projectId ?? undefined,
            })
            : undefined}
          t={t}
        />
      </div>
    );

    if (!hasChildren) {
      return <div key={conversation.sessionId}>{row}</div>;
    }

    return (
      <div key={conversation.sessionId} className="space-y-0.5" data-testid={`recent-tree-node-${conversation.sessionId}`}>
        {row}
        {isChildrenExpanded && (
          <div
            className={cn(
              'space-y-0.5',
              node.depth < MAX_INDENT_DEPTH && 'ml-3 border-l border-border/60 pl-2',
            )}
            data-testid={`recent-children-${conversation.sessionId}`}
          >
            {node.children.map((childNode) => renderConversationNode(childNode))}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="px-1" data-testid={isPinnedList ? 'pinned-conversations-list' : 'recent-conversations-list'}>
      {!isPinnedList && (
        <div className="flex items-center justify-between px-2 pb-1.5 pt-0.5">
          <span className="text-[11px] font-medium text-muted-foreground">
            {t('recent.title', 'Recent conversations')}
          </span>
          <span className="text-[10px] tabular-nums text-muted-foreground/70">
            {!excludePinned ? total : Math.max(0, total - (pins?.sessions.length ?? 0))}
          </span>
        </div>
      )}

      <div className="space-y-0.5">
        {conversationTree.map((node) => renderConversationNode(node))}
      </div>

      {hasMore && (
        // Kept as a button: a fallback where scrolling cannot trigger the load
        // (no IntersectionObserver, a failed page) and for keyboard users.
        <div ref={loadMoreSentinelRef} data-testid="recent-conversations-load-more">
          <Button
            variant="ghost"
            size="sm"
            className="mt-1 h-8 w-full text-xs text-muted-foreground"
            onClick={onLoadMore}
            disabled={isLoadingMore}
          >
            {isLoadingMore ? (
              <>
                <Loader2 className="mr-1.5 h-3 w-3 animate-spin" />
                {t('recent.loadingMore', 'Loading more...')}
              </>
            ) : t('recent.loadMore', 'Load older conversations')}
          </Button>
        </div>
      )}
    </div>
  );
}

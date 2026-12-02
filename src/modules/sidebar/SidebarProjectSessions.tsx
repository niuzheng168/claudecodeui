import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CheckSquare, Plus, Trash2 } from 'lucide-react';
import type { TFunction } from 'i18next';

import { Button } from '@/shared/ui';
import { cn } from '@/shared/utils';
import type { LLMProvider, Project, ProjectSession, SessionWithProvider, SidebarSessionSelection } from '@/shared/types';
import SidebarSessionItem from '@/modules/sidebar/SidebarSessionItem';
import { useCompactSidebar } from '@/modules/sidebar/hooks/useCompactSidebar';
import { buildSessionTree, countDescendants, findAncestorIds } from '@/modules/sidebar/utils/sessionTree';
import type { SessionTreeNode } from '@/modules/sidebar/utils/sessionTree';

type SidebarProjectSessionsProps = {
  project: Project;
  isExpanded: boolean;
  sessions: SessionWithProvider[];
  selectedSession: ProjectSession | null;
  initialSessionsLoaded: boolean;
  hasMoreSessions: boolean;
  isLoadingMoreSessions: boolean;
  activeSessions: ReadonlySet<string>;
  backgroundSessionIds: ReadonlySet<string>;
  attentionSessionIds: ReadonlySet<string>;
  currentTime: Date;
  /** The session being renamed, when it belongs to this project. */
  sessionRenameId: string | null;
  sessionRenameDraft: string;
  onRenameDraftChange: (draft: string) => void;
  onStartEditingSession: (projectId: string, sessionId: string, initialName: string) => void;
  onCancelEditingSession: () => void;
  onSaveEditingSession: (projectName: string, sessionId: string, summary: string, provider: LLMProvider) => void;
  onProjectSelect: (project: Project) => void;
  onSessionSelect: (session: SessionWithProvider, projectName: string) => void;
  onArchiveSession: (sessionId: string) => void;
  onDeleteSession: (sessionId: string, sessionTitle: string) => void;
  onForkSession?: (session: SessionWithProvider) => void;
  onDetachSession?: (sessionId: string) => void;
  onLoadMoreSessions: (projectId: string) => void;
  onNewSession: (project: Project) => void;
  /** The sessions ticked here, or null when this project's list is not in selection mode. */
  selectedSessionIds: ReadonlySet<string> | null;
  onSetSessionSelection: (selection: SidebarSessionSelection) => void;
  onToggleSessionSelected: (projectId: string, sessionId: string) => void;
  onCancelSessionSelection: () => void;
  onDeleteSelectedSessions: (sessionIds: string[]) => void;
  t: TFunction;
};

const getSessionId = (session: SessionWithProvider) => session.id;
const getSessionParentId = (session: SessionWithProvider) => session.parentSessionId;
const MAX_INDENT_DEPTH = 3;

function SessionListSkeleton() {
  return (
    <>
      {Array.from({ length: 3 }).map((_, index) => (
        <div key={index} className="rounded-md p-2">
          <div className="flex items-start gap-2">
            <div className="mt-0.5 h-3 w-3 animate-pulse rounded-full bg-muted" />
            <div className="flex-1 space-y-1">
              <div className="h-3 animate-pulse rounded bg-muted" style={{ width: `${60 + index * 15}%` }} />
              <div className="h-2 w-1/2 animate-pulse rounded bg-muted" />
            </div>
          </div>
        </div>
      ))}
    </>
  );
}

/** Rendered by SidebarProjectItem to show an expanded project's sessions, delegating each row to SidebarSessionItem. */
export default function SidebarProjectSessions({
  project,
  isExpanded,
  sessions,
  selectedSession,
  initialSessionsLoaded,
  hasMoreSessions,
  isLoadingMoreSessions,
  activeSessions,
  backgroundSessionIds,
  attentionSessionIds,
  currentTime,
  sessionRenameId,
  sessionRenameDraft,
  onRenameDraftChange,
  onStartEditingSession,
  onCancelEditingSession,
  onSaveEditingSession,
  onProjectSelect,
  onSessionSelect,
  onArchiveSession,
  onDeleteSession,
  onForkSession,
  onDetachSession,
  onLoadMoreSessions,
  onNewSession,
  selectedSessionIds,
  onSetSessionSelection,
  onToggleSessionSelected,
  onCancelSessionSelection,
  onDeleteSelectedSessions,
  t,
}: SidebarProjectSessionsProps) {
  const isCompact = useCompactSidebar();
  const [collapsedAtSelection, setCollapsedAtSelection] = useState<ReadonlyMap<string, string | null>>(() => new Map());

  const sessionTree = useMemo(
    () => buildSessionTree(sessions, { getId: getSessionId, getParentId: getSessionParentId }),
    [sessions],
  );

  // Auto-expand collapsed ancestors whenever a nested child session becomes selected,
  // without calling setState in an effect; users can still re-collapse while selected.
  const selectedSessionId = selectedSession?.id ?? null;
  const selectedAncestorIds = useMemo(
    () => new Set(findAncestorIds(sessions, { getId: getSessionId, getParentId: getSessionParentId }, selectedSessionId)),
    [selectedSessionId, sessions],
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

  // Stable callback so memoized SidebarSessionItem rows never lose referential equality.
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

  if (!isExpanded) {
    return null;
  }

  const hasSessions = sessions.length > 0;
  const isSelecting = selectedSessionIds !== null;
  // A session with a response in flight cannot be deleted — the same rule the
  // row's options menu applies — so it is not selectable either.
  const isSessionRunning = (session: SessionWithProvider) =>
    activeSessions.has(session.id) && !backgroundSessionIds.has(session.id);
  const selectableSessionIds = sessions.filter((session) => !isSessionRunning(session)).map((session) => session.id);
  // Re-derived from the selectable rows rather than read straight off the
  // selection, so a row that started running after it was ticked drops out of
  // the count, the button and the ids the confirmation is opened with.
  const effectiveSelectedIds = selectedSessionIds
    ? selectableSessionIds.filter((sessionId) => selectedSessionIds.has(sessionId))
    : [];
  const checkedSessionIds = new Set(effectiveSelectedIds);
  const allLoadedSelected =
    selectableSessionIds.length > 0 && effectiveSelectedIds.length === selectableSessionIds.length;
  // With more sessions on the server than on screen, the button only reaches the
  // loaded rows, so it offers "Select all loaded" rather than a "Select all" it
  // could not honour. Once those rows are ticked it flips to "Clear" either way.
  const selectAllLabel = allLoadedSelected
    ? t('sessions.clearSelection')
    : hasMoreSessions
      ? t('sessions.selectAllLoaded')
      : t('sessions.selectAll');
  const canSelect = isSelecting || (initialSessionsLoaded && selectableSessionIds.length > 0);

  // Sits at the end of the "New Session" row instead of on a row of its own;
  // pressed while selecting, and pressing it again leaves selection mode.
  const selectToggle = canSelect ? (
    <Button
      variant="ghost"
      size="sm"
      className={cn(
        'h-8 w-8 flex-shrink-0 p-0 text-muted-foreground hover:text-foreground',
        isSelecting && 'bg-accent text-foreground',
      )}
      title={t('sessions.select')}
      aria-label={t('sessions.select')}
      aria-pressed={isSelecting}
      onClick={() =>
        isSelecting
          ? onCancelSessionSelection()
          : onSetSessionSelection({ projectId: project.projectId, sessionIds: new Set() })
      }
    >
      <CheckSquare className="h-4 w-4" />
    </Button>
  ) : null;

  const renderSessionNode = (node: SessionTreeNode<SessionWithProvider>) => {
    const session = node.item;
    const hasChildren = node.children.length > 0;
    const isChildrenExpanded = !isNodeCollapsed(node.id);
    const row = (
      <SidebarSessionItem
        key={session.id}
        project={project}
        session={session}
        selectedSession={selectedSession}
        isProcessing={isSessionRunning(session)}
        hasBackgroundWork={backgroundSessionIds.has(session.id)}
        needsAttention={attentionSessionIds.has(session.id)}
        currentTime={currentTime}
        onRenameDraftChange={onRenameDraftChange}
        isEditing={session.id === sessionRenameId}
        renameDraft={session.id === sessionRenameId ? sessionRenameDraft : ''}
        onStartEditingSession={onStartEditingSession}
        onCancelEditingSession={onCancelEditingSession}
        onSaveEditingSession={onSaveEditingSession}
        onProjectSelect={onProjectSelect}
        onSessionSelect={onSessionSelect}
        onArchiveSession={onArchiveSession}
        onDeleteSession={onDeleteSession}
        onForkSession={onForkSession}
        onDetachSession={onDetachSession}
        hasChildren={hasChildren}
        childCount={hasChildren ? countDescendants(node) : 0}
        isChildrenExpanded={isChildrenExpanded}
        onToggleChildren={toggleChildren}
        isSelecting={isSelecting}
        isChecked={checkedSessionIds.has(session.id)}
        onToggleSessionSelected={onToggleSessionSelected}
        t={t}
      />
    );

    if (!hasChildren) {
      return row;
    }

    return (
      <div key={session.id} className="space-y-1" data-testid={`session-tree-node-${session.id}`}>
        {row}
        {isChildrenExpanded && (
          <div
            className={cn(
              'space-y-1',
              node.depth < MAX_INDENT_DEPTH && 'ml-3 border-l border-border/60 pl-2',
            )}
            data-testid={`session-children-${session.id}`}
          >
            {node.children.map((childNode) => renderSessionNode(childNode))}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="ml-3 space-y-1 border-l border-border pl-3">
      {isCompact ? (
        <div className="flex items-center gap-1 px-3 pb-1 pt-1">
          <button
            className="flex h-8 min-w-0 flex-1 items-center justify-center gap-2 rounded-md bg-primary text-xs font-medium text-primary-foreground transition-all duration-150 hover:bg-primary/90 active:scale-[0.98]"
            onClick={() => {
              onProjectSelect(project);
              onNewSession(project);
            }}
          >
            <Plus className="h-3 w-3" />
            {t('sessions.newSession')}
          </button>
          {selectToggle}
        </div>
      ) : (
        <div className="flex items-center gap-1">
          <Button
            variant="default"
            size="sm"
            className="flex h-8 min-w-0 flex-1 justify-start gap-2 bg-primary text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90"
            onClick={() => onNewSession(project)}
          >
            <Plus className="h-3 w-3" />
            {t('sessions.newSession')}
          </Button>
          {selectToggle}
        </div>
      )}

      {isSelecting && (
        <div className={cn('space-y-1', isCompact && 'px-3')}>
          {/* Wraps rather than clips: at the narrowest sidebar width a long
              translated "Select all loaded" leaves no room for Cancel. */}
          <div className="flex flex-wrap items-center justify-between gap-1">
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
              onClick={() =>
                onSetSessionSelection({
                  projectId: project.projectId,
                  sessionIds: new Set(allLoadedSelected ? [] : selectableSessionIds),
                })
              }
              disabled={selectableSessionIds.length === 0}
            >
              {selectAllLabel}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
              onClick={onCancelSessionSelection}
            >
              {t('actions.cancel')}
            </Button>
          </div>
          <Button
            variant="destructive"
            size="sm"
            className="h-8 w-full justify-center gap-2 bg-red-600 text-xs font-medium text-white hover:bg-red-700"
            onClick={() => onDeleteSelectedSessions(effectiveSelectedIds)}
            disabled={effectiveSelectedIds.length === 0}
          >
            <Trash2 className="h-3 w-3" />
            {t('sessions.deleteSelected', { count: effectiveSelectedIds.length })}
          </Button>
        </div>
      )}

      {/* A page emptied by deleting every loaded row still has sessions behind
          it on the server, so it keeps its "Load more" instead of "No sessions". */}
      {!initialSessionsLoaded ? (
        <SessionListSkeleton />
      ) : !hasSessions && !hasMoreSessions ? (
        <div className="px-3 py-2 text-left">
          <p className="text-xs text-muted-foreground">{t('sessions.noSessions')}</p>
        </div>
      ) : (
        <>
          {sessionTree.map((node) => renderSessionNode(node))}

          {hasMoreSessions && (
            <Button
              variant="ghost"
              size="sm"
              className="h-8 w-full justify-center text-xs text-muted-foreground hover:text-foreground"
              onClick={() => onLoadMoreSessions(project.projectId)}
              disabled={isLoadingMoreSessions}
            >
              {isLoadingMoreSessions ? t('sessions.loadingSessions') : 'Load more sessions'}
            </Button>
          )}
        </>
      )}
    </div>
  );
}

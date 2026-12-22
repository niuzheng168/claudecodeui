import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent, WheelEvent as ReactWheelEvent } from 'react';
import { ArrowLeft, ExternalLink, Maximize2, Minimize2, PanelRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { EditorTab, EditorTabsController } from '@/modules/code-editor/types/editorTabs';
import { useEditorTabsState } from '@/modules/code-editor/hooks/useEditorTabs';
import { useTabDragReorder } from '@/modules/code-editor/hooks/useTabDragReorder';
import { computeTabDisambiguation } from '@/modules/code-editor/utils/tabDisambiguation';
import EditorTabContextMenu from '@/modules/code-editor/EditorTabContextMenu';
import EditorTabItem from '@/modules/code-editor/EditorTabItem';
import EditorTabOverflowMenu from '@/modules/code-editor/EditorTabOverflowMenu';

type EditorTabBarProps = {
  controller: EditorTabsController;
  isFloating: boolean;
  isMobile: boolean;
  isExpanded: boolean;
  /** True when popped out on desktop and parent container has enough width to dock back. */
  canDockBack: boolean;
  fallbackProjectPath?: string;
  /** Puts a floating editor away and leaves its tabs open. */
  onBackToChat?: (() => void) | null;
  onPopOut?: (() => void) | null;
  onDockBack?: (() => void) | null;
  onToggleExpand?: (() => void) | null;
  onEditSourceFile?: (tab: EditorTab) => void;
};

/** 36px horizontal multi-tab bar with wheel scroll, fade indicators, pointer drag-reorder, overflow menu, context menu, and window controls. */
export default function EditorTabBar({
  controller,
  isFloating,
  isMobile,
  isExpanded,
  canDockBack,
  fallbackProjectPath,
  onBackToChat = null,
  onPopOut = null,
  onDockBack = null,
  onToggleExpand = null,
  onEditSourceFile,
}: EditorTabBarProps) {
  const { t } = useTranslation('codeEditor');
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);
  const [contextMenu, setContextMenu] = useState<{
    tabId: string;
    x: number;
    y: number;
  } | null>(null);

  const { tabs, activeTabId } = useEditorTabsState(controller);

  const displayMeta = useMemo(() => computeTabDisambiguation(tabs), [tabs]);

  const {
    draggingTabId,
    dropIndicator,
    handleTabPointerDown,
    shouldSuppressClick,
  } = useTabDragReorder({
    tabs,
    scrollContainerRef,
    onReorderTab: controller.reorderTab,
  });

  const updateScrollShadows = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) {
      setCanScrollLeft(false);
      setCanScrollRight(false);
      return;
    }
    setCanScrollLeft(el.scrollLeft > 1);
    setCanScrollRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 1);
  }, []);

  useEffect(() => {
    updateScrollShadows();
    const el = scrollContainerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') {
      return undefined;
    }
    const observer = new ResizeObserver(updateScrollShadows);
    observer.observe(el);
    return () => observer.disconnect();
  }, [tabs.length, updateScrollShadows]);

  // Keep active tab scrolled into view when switching tabs via keyboard or links.
  useEffect(() => {
    if (!activeTabId || !scrollContainerRef.current) {
      return;
    }
    const nodes = scrollContainerRef.current.querySelectorAll<HTMLElement>('[data-editor-tab-id]');
    for (const node of nodes) {
      if (node.dataset.editorTabId === activeTabId) {
        if (typeof node.scrollIntoView === 'function') {
          node.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        }
        break;
      }
    }
    updateScrollShadows();
  }, [activeTabId, updateScrollShadows]);

  const handleWheel = useCallback((event: ReactWheelEvent<HTMLDivElement>) => {
    const el = scrollContainerRef.current;
    if (!el || el.scrollWidth <= el.clientWidth) {
      return;
    }
    if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
      el.scrollLeft += event.deltaY;
      updateScrollShadows();
    }
  }, [updateScrollShadows]);

  const handleOpenContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>, tab: EditorTab) => {
      event.preventDefault();
      event.stopPropagation();
      setContextMenu({ tabId: tab.id, x: event.clientX, y: event.clientY });
    },
    [],
  );

  const contextMenuTab = contextMenu
    ? tabs.find((item) => item.id === contextMenu.tabId) ?? null
    : null;

  return (
    <div className="flex h-9 min-w-0 shrink-0 items-center border-b border-border bg-muted/40">
      {onBackToChat && (
        <button
          type="button"
          onClick={onBackToChat}
          title={t('tabs.backToChatHint', 'Back to chat (files stay open)')}
          className="flex h-full shrink-0 touch-manipulation items-center gap-1 border-r border-border/60 px-2 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
          {t('tabs.backToChat', 'Back to chat')}
        </button>
      )}

      {/* Scrollable tab strip with left/right overflow fade indicators */}
      <div className="relative flex h-full min-w-0 flex-1 items-center overflow-hidden">
        {canScrollLeft && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 left-0 z-10 w-5 bg-gradient-to-r from-background/90 to-transparent"
          />
        )}
        <div
          ref={scrollContainerRef}
          role="tablist"
          aria-label={t('tabs.tabList', 'Open files')}
          onWheel={handleWheel}
          onScroll={updateScrollShadows}
          className="editor-tab-strip-no-scrollbar flex h-full w-full items-center overflow-x-auto"
        >
          {tabs.map((tab) => {
            const meta = displayMeta.get(tab.id) ?? {
              disambiguation: null,
              rootBadge: null,
              tooltip: tab.file.path,
            };
            const dropEdge = dropIndicator?.targetTabId === tab.id ? dropIndicator.edge : null;

            return (
              <EditorTabItem
                key={tab.id}
                tab={tab}
                meta={meta}
                isActive={tab.id === activeTabId}
                isDragging={draggingTabId === tab.id}
                dropEdge={dropEdge}
                onActivate={controller.activateTab}
                onPromotePreview={controller.promotePreviewTab}
                onTogglePin={controller.togglePinTab}
                onClose={controller.requestCloseTab}
                onContextMenu={handleOpenContextMenu}
                onPointerDown={handleTabPointerDown}
                shouldSuppressClick={shouldSuppressClick}
                labels={{
                  unsavedChanges: t('unsavedChanges.indicator', 'Unsaved changes'),
                  closeTab: t('tabs.close', 'Close'),
                  unpinTab: t('tabs.unpin', 'Unpin Tab'),
                  diffBadge: t('tabs.diffBadge', 'Diff'),
                  deletedOnDisk: t('tabs.deletedOnDisk', 'File was deleted on disk'),
                }}
              />
            );
          })}
        </div>
        {canScrollRight && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 right-0 z-10 w-5 bg-gradient-to-l from-background/90 to-transparent"
          />
        )}
      </div>

      {/* Right fixed window controls: Overflow menu + Pop Out / Dock Back / Expand */}
      <div className="flex shrink-0 items-center gap-0.5 border-l border-border/60 px-1">
        <EditorTabOverflowMenu
          tabs={tabs}
          activeTabId={activeTabId}
          displayMeta={displayMeta}
          onActivateTab={controller.activateTab}
          onCloseTab={controller.requestCloseTab}
          onCloseSavedTabs={controller.closeSavedTabs}
          onCloseAllTabs={controller.requestCloseAllTabs}
          labels={{
            allTabs: t('tabs.allTabs', 'All open tabs'),
            closeTab: t('tabs.close', 'Close'),
            closeSaved: t('tabs.closeSaved', 'Close Saved'),
            closeAll: t('tabs.closeAll', 'Close All'),
            unsavedChanges: t('unsavedChanges.indicator', 'Unsaved changes'),
            diffBadge: t('tabs.diffBadge', 'Diff'),
          }}
        />

        {!isFloating && onPopOut && (
          <button
            type="button"
            onClick={onPopOut}
            title={t('tabs.popOut', 'Open in modal')}
            aria-label={t('tabs.popOut', 'Open in modal')}
            className="flex h-7 w-7 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        )}

        {isFloating && !isMobile && canDockBack && onDockBack && (
          <button
            type="button"
            onClick={onDockBack}
            title={t('tabs.dockBack', 'Dock to sidebar')}
            aria-label={t('tabs.dockBack', 'Dock to sidebar')}
            className="flex h-7 w-7 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <PanelRight className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        )}

        {!isFloating && onToggleExpand && (
          <button
            type="button"
            onClick={onToggleExpand}
            title={isExpanded
              ? t('toolbar.collapse', 'Collapse editor')
              : t('toolbar.expand', 'Expand editor to full width')}
            aria-label={isExpanded
              ? t('toolbar.collapse', 'Collapse editor')
              : t('toolbar.expand', 'Expand editor to full width')}
            className="flex h-7 w-7 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            {isExpanded ? (
              <Minimize2 className="h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <Maximize2 className="h-3.5 w-3.5" aria-hidden="true" />
            )}
          </button>
        )}
      </div>

      {contextMenu && contextMenuTab && (
        <EditorTabContextMenu
          tab={contextMenuTab}
          tabs={tabs}
          position={{ x: contextMenu.x, y: contextMenu.y }}
          fallbackProjectPath={fallbackProjectPath}
          onCloseMenu={() => setContextMenu(null)}
          onTogglePin={controller.togglePinTab}
          onPromotePreview={controller.promotePreviewTab}
          onCloseTab={controller.requestCloseTab}
          onCloseOtherTabs={controller.requestCloseOtherTabs}
          onCloseTabsToRight={controller.requestCloseTabsToRight}
          onCloseSavedTabs={controller.closeSavedTabs}
          onCloseAllTabs={controller.requestCloseAllTabs}
          onReloadTab={controller.requestReloadTab}
          onEditSourceFile={onEditSourceFile}
          labels={{
            pinTab: t('tabs.pin', 'Pin Tab'),
            unpinTab: t('tabs.unpin', 'Unpin Tab'),
            keepOpen: t('tabs.keepOpen', 'Keep Open'),
            close: t('tabs.close', 'Close'),
            closeOthers: t('tabs.closeOthers', 'Close Others'),
            closeToRight: t('tabs.closeToRight', 'Close to the Right'),
            closeSaved: t('tabs.closeSaved', 'Close Saved'),
            closeAll: t('tabs.closeAll', 'Close All'),
            copyPath: t('actions.copyPath', 'Copy Path'),
            copyRelativePath: t('tabs.copyRelativePath', 'Copy Relative Path'),
            reloadFromDisk: t('tabs.reloadFromDisk', 'Reload from Disk'),
            editSourceFile: t('tabs.editSourceFile', 'Edit source file'),
          }}
        />
      )}
    </div>
  );
}

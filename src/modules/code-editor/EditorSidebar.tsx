import { useCallback, useEffect, useRef, useState } from 'react';
import { FileText } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { usePaletteOps } from '@/modules/command-palette';
import { useTheme } from '@/shared/context/ThemeContext';
import type { EditorSidebarProps, EditorTab } from '@/modules/code-editor/types/editorTabs';
import { useEditorKeyboardShortcuts } from '@/modules/code-editor/hooks/useEditorKeyboardShortcuts';
import { useEditorTabsState } from '@/modules/code-editor/hooks/useEditorTabs';
import CodeEditorView from '@/modules/code-editor/CodeEditorView';
import EditorTabBar from '@/modules/code-editor/EditorTabBar';
import UnsavedChangesDialog from '@/modules/code-editor/UnsavedChangesDialog';

// Minimum width for the left content (file tree, chat, etc.)
const MIN_LEFT_CONTENT_WIDTH = 200;
// Minimum width for the editor sidebar
const MIN_EDITOR_WIDTH = 280;

/**
 * Multi-tab code editor dock/modal shell.
 * Keeps a single CodeEditorView slot across docked, expanded, mobile, and
 * popped-out layouts (#870) so layout transitions never unmount CodeMirror.
 */
export default function EditorSidebar({
  controller,
  isMobile,
  editorExpanded,
  editorWidth,
  hasManualWidth,
  resizeHandleRef,
  onResizeStart,
  onToggleEditorExpand,
  projectPath,
  fillSpace,
  isDarkMode: explicitDarkMode,
  onOpenSettings,
  onDirtyStateChange,
  onAllTabsClosed,
}: EditorSidebarProps) {
  const { t } = useTranslation('codeEditor');
  const { isDarkMode: themeDarkMode } = useTheme();
  const paletteOps = usePaletteOps();
  const isDarkMode = explicitDarkMode ?? themeDarkMode;

  const [poppedOut, setPoppedOut] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [canDockBack, setCanDockBack] = useState(true);
  const [maxEditorWidth, setMaxEditorWidth] = useState<number | null>(null);

  const containerRef = useRef<HTMLDivElement>(null);
  const editorShellRef = useRef<HTMLDivElement>(null);
  const hadTabsRef = useRef(false);

  const { tabs, activeTab, activeTabId, hasAnyDirtyTabs, pendingClosePrompt, isHidden } = useEditorTabsState(controller);
  const hasTabs = tabs.length > 0;

  // Report dirty state when caller subscribes on EditorSidebar directly.
  useEffect(() => {
    onDirtyStateChange?.(hasAnyDirtyTabs);
  }, [hasAnyDirtyTabs, onDirtyStateChange]);

  useEffect(() => () => {
    onDirtyStateChange?.(false);
  }, [onDirtyStateChange]);

  // Reset floating/fullscreen state and notify host when the last tab closes.
  useEffect(() => {
    if (hasTabs) {
      hadTabsRef.current = true;
      return;
    }
    if (hadTabsRef.current) {
      hadTabsRef.current = false;
      setPoppedOut(false);
      setIsFullscreen(false);
      onAllTabsClosed?.();
    }
  }, [hasTabs, onAllTabsClosed]);

  // Track parent width (deducting non-left siblings like SideChatPanel) so we
  // auto pop-out when too narrow and enable Dock Back once space returns.
  useEffect(() => {
    if (!hasTabs || isMobile) {
      return undefined;
    }

    const updateAvailableWidth = () => {
      const container = containerRef.current;
      const parentElement = container?.parentElement;
      // Not drawn (another machine's workspace is shown) is not too narrow.
      if (!container || !parentElement || parentElement.clientWidth === 0) {
        return;
      }

      let rightSiblingWidth = 0;
      const children = Array.from(parentElement.children);
      for (const child of children) {
        if (child !== container && child !== children[0] && child instanceof HTMLElement) {
          rightSiblingWidth += child.offsetWidth || 0;
        }
      }

      const availableWidth = parentElement.clientWidth - MIN_LEFT_CONTENT_WIDTH - rightSiblingWidth;
      const enoughRoom = availableWidth >= MIN_EDITOR_WIDTH;
      setCanDockBack(enoughRoom);

      if (!poppedOut && !enoughRoom) {
        setPoppedOut(true);
        return;
      }

      if (enoughRoom) {
        setMaxEditorWidth(availableWidth);
      }
    };

    updateAvailableWidth();
    window.addEventListener('resize', updateAvailableWidth);

    const resizeObserver = new ResizeObserver(updateAvailableWidth);
    const parentEl = containerRef.current?.parentElement;
    if (parentEl) {
      resizeObserver.observe(parentEl);
    }

    return () => {
      window.removeEventListener('resize', updateAvailableWidth);
      resizeObserver.disconnect();
    };
  }, [hasTabs, isMobile, poppedOut]);

  const effectiveWidth = maxEditorWidth === null
    ? editorWidth
    : Math.min(editorWidth, maxEditorWidth);

  const handlePopOut = useCallback(() => {
    controller.showEditor();
    setPoppedOut(true);
  }, [controller]);

  const handleDockBack = useCallback(() => {
    setIsFullscreen(false);
    setPoppedOut(false);
  }, []);

  const handleToggleFullscreen = useCallback(() => {
    setIsFullscreen((previous) => !previous);
  }, []);

  const handleOpenSettings = useCallback(() => {
    if (onOpenSettings) {
      onOpenSettings();
    } else {
      paletteOps.openSettings('appearance');
    }
  }, [onOpenSettings, paletteOps]);

  const handleEditSourceFile = useCallback(
    (diffTab: EditorTab) => {
      controller.openFile(diffTab.file.path, {
        fileProject: {
          projectId: diffTab.file.projectId ?? '',
          displayName: diffTab.file.fileRootLabel ?? diffTab.file.name,
          fullPath: diffTab.file.projectPath ?? '',
          path: diffTab.file.projectPath,
          fileApiBasePath: diffTab.file.fileApiBasePath,
          fileRootLabel: diffTab.file.fileRootLabel,
        },
        nodeId: diffTab.file.nodeId,
        preview: false,
      });
    },
    [controller],
  );

  const handleSaveActive = useCallback(() => {
    void controller.saveActiveTab();
  }, [controller]);

  const handleOverwriteActive = useCallback(() => {
    if (activeTabId) {
      void controller.saveTab(activeTabId, { overwrite: true });
    }
  }, [activeTabId, controller]);

  const handleReloadActive = useCallback(() => {
    if (activeTabId) {
      controller.requestReloadTab(activeTabId);
    }
  }, [activeTabId, controller]);

  const handleCloseActive = useCallback(() => {
    if (activeTabId) {
      controller.requestCloseTab(activeTabId);
    }
  }, [activeTabId, controller]);

  const handlePreviousTab = useCallback(() => {
    controller.activateRelativeTab(-1);
  }, [controller]);

  const handleNextTab = useCallback(() => {
    controller.activateRelativeTab(1);
  }, [controller]);

  const handleTogglePinActive = useCallback(() => {
    if (activeTabId) {
      controller.togglePinTab(activeTabId);
    }
  }, [activeTabId, controller]);

  const isFloating = isMobile || poppedOut;
  // A docked editor leaves the chat in sight; only a floating one is ever put away.
  const isAway = isFloating && isHidden;

  const handleBackToChat = useCallback(() => {
    // The chat is not drawn while the editor is expanded.
    if (editorExpanded) {
      onToggleEditorExpand();
    }
    controller.hideEditor();
  }, [controller, editorExpanded, onToggleEditorExpand]);

  useEditorKeyboardShortcuts({
    onSave: handleSaveActive,
    onClose: handleCloseActive,
    onPreviousTab: handlePreviousTab,
    onNextTab: handleNextTab,
    onTogglePin: handleTogglePinActive,
    containerRef: editorShellRef,
    isFocusedOverlay: isFloating || editorExpanded,
    enabled: hasTabs && !isAway,
  });

  const handleActiveContentChange = useCallback(
    (nextContent: string) => {
      if (activeTabId) {
        controller.updateTabContent(activeTabId, nextContent);
      }
    },
    [activeTabId, controller],
  );

  const handleActiveToggleDiff = useCallback(() => {
    if (activeTabId) {
      controller.toggleShowDiff(activeTabId);
    }
  }, [activeTabId, controller]);

  const handleActiveToggleMarkdownPreview = useCallback(() => {
    if (activeTabId) {
      controller.toggleMarkdownPreview(activeTabId);
    }
  }, [activeTabId, controller]);

  const handleActiveDownload = useCallback(() => {
    if (activeTabId) {
      controller.downloadTab(activeTabId);
    }
  }, [activeTabId, controller]);

  const handleActiveDownloadOriginal = useCallback(async () => {
    if (activeTabId) {
      await controller.downloadOriginalTab(activeTabId);
    }
  }, [activeTabId, controller]);

  const handleActiveScrollTopChange = useCallback(
    (scrollTop: number) => {
      if (activeTabId) {
        controller.recordTabScrollTop(activeTabId, scrollTop);
      }
    },
    [activeTabId, controller],
  );

  const handleActiveCursorChange = useCallback(
    (cursorPos: { line: number; col: number; anchor: number; head: number }) => {
      if (activeTabId) {
        controller.recordTabCursorPos(activeTabId, cursorPos);
      }
    },
    [activeTabId, controller],
  );

  const handleActiveEditSourceFile = useCallback(() => {
    if (activeTab && activeTab.mode === 'diff') {
      handleEditSourceFile(activeTab);
    }
  }, [activeTab, handleEditSourceFile]);

  if (!hasTabs || !activeTab) {
    return null;
  }

  // In files tab, fill the remaining width unless user has dragged manually.
  const useFlexLayout = editorExpanded || (fillSpace && !hasManualWidth);
  const activeProjectId = activeTab.file.projectId ?? projectPath;
  const restoredSnapshot = controller.getTabViewSnapshot(activeTab.id);

  // One editor shell in one fixed child slot across docked and floating layouts (#870):
  // only wrapper classes change, so switching layouts never remounts CodeMirror.
  return (
    <div
      ref={containerRef}
      className={isFloating ? 'contents' : `flex h-full min-w-0 ${editorExpanded ? 'flex-1' : ''}`}
    >
      {!isFloating && !editorExpanded && (
        <div
          ref={resizeHandleRef}
          onMouseDown={onResizeStart}
          className="group relative w-1 shrink-0 cursor-col-resize bg-gray-200 transition-colors hover:bg-blue-500 dark:bg-gray-700 dark:hover:bg-blue-600"
          title="Drag to resize"
        >
          <div className="absolute inset-y-0 left-1/2 w-1 -translate-x-1/2 bg-blue-500 opacity-0 transition-opacity group-hover:opacity-100 dark:bg-blue-600" />
        </div>
      )}

      {/* On the edge, clear of the header and composer controls of whatever tab is under it. */}
      {isAway && (
        <div className="relative w-0 shrink-0">
          <button
            type="button"
            onClick={controller.showEditor}
            title={t('tabs.showEditor', { count: tabs.length, defaultValue: 'Open files ({{count}})' })}
            aria-label={t('tabs.showEditor', { count: tabs.length, defaultValue: 'Open files ({{count}})' })}
            className="absolute right-0 top-1/3 z-20 flex h-9 touch-manipulation items-center gap-1 rounded-l-full border border-r-0 border-border bg-background/90 pl-2.5 pr-1.5 text-xs text-muted-foreground shadow-sm transition-colors hover:bg-accent hover:text-foreground"
          >
            <FileText className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{tabs.length}</span>
            {hasAnyDirtyTabs && (
              <span
                role="img"
                aria-label={t('unsavedChanges.indicator', 'Unsaved changes')}
                className="h-1.5 w-1.5 rounded-full bg-amber-500"
              />
            )}
          </button>
        </div>
      )}

      <div
        className={
          isAway
            ? 'hidden'
            : isFloating
              ? `fixed inset-0 z-[9999] md:flex md:items-center md:justify-center md:bg-black/50 md:p-4 ${isFullscreen ? 'md:p-0' : ''}`
              : `h-full overflow-hidden border-l border-gray-200 dark:border-gray-700 ${useFlexLayout ? 'min-w-0 flex-1' : ''}`
        }
        style={isFloating || useFlexLayout ? undefined : { width: `${effectiveWidth}px`, minWidth: `${MIN_EDITOR_WIDTH}px` }}
      >
        <div
          ref={editorShellRef}
          className={
            isFloating
              ? `flex h-full w-full flex-col overflow-hidden bg-background shadow-2xl md:rounded-lg md:shadow-2xl ${
                isFullscreen ? 'md:h-full md:w-full md:rounded-none' : 'md:h-[80vh] md:max-h-[80vh] md:w-full md:max-w-6xl'
              }`
              : 'flex h-full w-full flex-col overflow-hidden bg-background'
          }
        >
          <EditorTabBar
            controller={controller}
            onBackToChat={isFloating ? handleBackToChat : null}
            isFloating={isFloating}
            isMobile={isMobile}
            isExpanded={!isFloating && editorExpanded}
            canDockBack={canDockBack}
            fallbackProjectPath={projectPath}
            onPopOut={isFloating ? null : handlePopOut}
            onDockBack={isFloating && !isMobile ? handleDockBack : null}
            onToggleExpand={isFloating ? null : onToggleEditorExpand}
            onEditSourceFile={handleEditSourceFile}
          />

          <CodeEditorView
            file={activeTab.file}
            content={activeTab.doc.draftContent}
            onChange={handleActiveContentChange}
            loading={activeTab.doc.loadStatus === 'idle' || activeTab.doc.loadStatus === 'loading'}
            saving={activeTab.doc.saving}
            saveSuccess={activeTab.doc.saveSuccess}
            saveError={activeTab.doc.saveError}
            isBinary={activeTab.doc.isBinary}
            previewKind={activeTab.doc.previewKind}
            fileProjectId={activeProjectId}
            hasUnsavedChanges={activeTab.doc.isDirty}
            deletedOnDisk={activeTab.doc.deletedOnDisk}
            changedOnDisk={activeTab.doc.changedOnDisk}
            onOverwrite={handleOverwriteActive}
            onLoadFromDisk={activeTab.mode === 'file' ? handleReloadActive : undefined}
            showDiff={activeTab.showDiff}
            onToggleDiff={handleActiveToggleDiff}
            markdownPreview={activeTab.markdownPreview}
            onToggleMarkdownPreview={handleActiveToggleMarkdownPreview}
            gotoTarget={activeTab.gotoTarget}
            cursorPos={activeTab.cursorPos}
            docRevision={activeTab.doc.docRevision}
            restoredSnapshot={restoredSnapshot}
            restoredScrollTop={activeTab.scrollTop}
            onRegisterViewCapture={controller.registerActiveViewCapture}
            onScrollTopChange={handleActiveScrollTopChange}
            onCursorChange={handleActiveCursorChange}
            surfaceKey={activeTab.id}
            isSidebar={!isFloating}
            isExpanded={!isFloating && editorExpanded}
            isFullscreen={isFullscreen}
            onToggleFullscreen={handleToggleFullscreen}
            onToggleExpand={null}
            onPopOut={null}
            onSave={handleSaveActive}
            onDownload={handleActiveDownload}
            onDownloadOriginal={handleActiveDownloadOriginal}
            onClose={handleCloseActive}
            onEditSourceFile={activeTab.mode === 'diff' ? handleActiveEditSourceFile : undefined}
            embeddedInTabShell
            fileClient={controller.fileClient}
            isDarkMode={isDarkMode}
            onOpenSettings={handleOpenSettings}
          />
        </div>
      </div>

      <UnsavedChangesDialog
        prompt={pendingClosePrompt}
        onSaveAndClose={controller.confirmSaveAndClose}
        onDiscardAndClose={controller.confirmDiscardAndClose}
        onCancel={controller.cancelPendingClose}
      />
    </div>
  );
}

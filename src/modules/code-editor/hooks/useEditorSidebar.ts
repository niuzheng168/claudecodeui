import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { MouseEvent as ReactMouseEvent } from 'react';

import type { CodeEditorDiffInfo, Project } from '@/shared/types';
import { getDeploymentBasePath } from '@/shared/utils';
import type { EditorFileClient } from '@/modules/code-editor/types/editorTabs';
import { useEditorTabsController } from '@/modules/code-editor/hooks/useEditorTabs';
import { editorTabsScopeOf } from '@/modules/code-editor/utils/tabIdentity';

export type HandleFileOpenOptions = {
  pinned?: boolean;
  preview?: boolean;
  col?: number | null;
  nodeId?: string;
};

type UseEditorSidebarOptions = {
  selectedProject: Project | null;
  isMobile: boolean;
  initialWidth?: number;
  /** Optional explicit persistence scope key (Track 1 Unified Shell passes `node:${nodeId}`); defaults to this page's machine. */
  persistenceScopeKey?: string | null;
  /** Optional custom EditorFileClient (Track 1 Unified Shell passes NodeTransportRegistry client). */
  fileClient?: EditorFileClient;
  /** Optional storage override (defaults to window.localStorage; pass null to disable persistence). */
  storage?: Storage | null;
  /** Optional dirty-state notification callback. */
  onDirtyStateChange?: (hasDirtyTabs: boolean) => void;
  /** Optional non-blocking notice callback. */
  onNotice?: (message: string) => void;
};

/**
 * Facade combining the editor tabs with docked drag-resize and expanded layout
 * state for `WorkspaceMain`. It renders its caller when the open file or the
 * layout changes, not while a file is edited; `EditorSidebar` follows the tabs itself.
 */
export const useEditorSidebar = ({
  selectedProject,
  isMobile,
  initialWidth = 600,
  persistenceScopeKey: explicitScopeKey,
  fileClient,
  storage,
  onDirtyStateChange,
  onNotice,
}: UseEditorSidebarOptions) => {
  const [editorWidth, setEditorWidth] = useState(initialWidth);
  const [editorExpanded, setEditorExpanded] = useState(false);
  const [isResizing, setIsResizing] = useState(false);
  const [hasManualWidth, setHasManualWidth] = useState(false);
  const resizeHandleRef = useRef<HTMLDivElement | null>(null);

  // One set of tabs per machine whatever the project, so that switching project
  // or starting a new session leaves the open files and their unsaved edits alone.
  const persistenceScopeKey = explicitScopeKey !== undefined
    ? explicitScopeKey
    : editorTabsScopeOf(getDeploymentBasePath());

  const tabsController = useEditorTabsController({
    persistenceScopeKey,
    defaultProject: selectedProject,
    fileClient,
    storage,
    onDirtyStateChange,
    onNotice,
  });

  const { subscribe, getState, openFile, showEditor, requestCloseAllTabs } = tabsController;
  const editingFile = useSyncExternalStore(subscribe, () => getState().activeTab?.file ?? null);
  const effectiveEditorExpanded = editingFile !== null && editorExpanded;

  const handleFileOpen = useCallback(
    (
      filePath: string,
      diffInfo: CodeEditorDiffInfo | null = null,
      line: number | null = null,
      fileProject?: Project,
      options?: HandleFileOpenOptions,
    ): boolean => {
      if (getState().tabs.length === 0) {
        setEditorExpanded(false);
      }
      openFile(filePath, {
        diffInfo,
        line,
        col: options?.col ?? null,
        fileProject,
        nodeId: options?.nodeId,
        preview: options?.preview,
        pinned: options?.pinned,
      });
      return true;
    },
    [getState, openFile],
  );

  const handleCloseEditor = useCallback(() => {
    requestCloseAllTabs();
  }, [requestCloseAllTabs]);

  const handleAllTabsClosed = useCallback(() => {
    setEditorExpanded(false);
  }, []);

  const handleToggleEditorExpand = useCallback(() => {
    // Expanding hides the chat, so the editor has to be in sight.
    showEditor();
    setEditorExpanded((previous) => !(getState().tabs.length > 0 && previous));
  }, [getState, showEditor]);

  const handleResizeStart = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      if (isMobile) {
        return;
      }

      // Seed fixed width from the rendered flex width before flipping layout mode
      // so the first drag never snaps back to `initialWidth`.
      const editorPane = resizeHandleRef.current?.nextElementSibling;
      if (editorPane instanceof HTMLElement) {
        setEditorWidth(editorPane.getBoundingClientRect().width);
      }

      setHasManualWidth(true);
      setIsResizing(true);
      event.preventDefault();
    },
    [isMobile],
  );

  useEffect(() => {
    if (!isResizing) {
      return undefined;
    }

    let pendingWidth: number | null = null;
    let frameHandle: number | null = null;

    const commitPendingWidth = () => {
      frameHandle = null;
      if (pendingWidth !== null) {
        setEditorWidth(pendingWidth);
        pendingWidth = null;
      }
    };

    const handleMouseMove = (event: globalThis.MouseEvent) => {
      const editorContainer = resizeHandleRef.current?.parentElement;
      const mainContainer = editorContainer?.parentElement;
      if (!mainContainer) {
        return;
      }

      const containerRect = mainContainer.getBoundingClientRect();
      const newWidth = containerRect.right - event.clientX;
      const minWidth = 300;
      const maxWidth = containerRect.width * 0.8;

      if (newWidth >= minWidth && newWidth <= maxWidth) {
        pendingWidth = newWidth;
        if (frameHandle === null) {
          frameHandle = requestAnimationFrame(commitPendingWidth);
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
        cancelAnimationFrame(frameHandle);
      }
      commitPendingWidth();
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
  }, [isResizing]);

  // Retained as a no-op callback for any legacy callers that still destructure it.
  const handleUnsavedChangesChange = useCallback((_hasUnsavedChanges: boolean) => undefined, []);

  return {
    tabsController,
    editingFile,
    editorWidth,
    editorExpanded: effectiveEditorExpanded,
    hasManualWidth,
    resizeHandleRef,
    handleFileOpen,
    handleCloseEditor,
    handleAllTabsClosed,
    handleToggleEditorExpand,
    handleResizeStart,
    handleUnsavedChangesChange,
  };
};

import { Fragment, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import {
  Copy,
  FileEdit,
  Pin,
  PinOff,
  RefreshCw,
  X,
  XCircle,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';

import { useLayerContainer } from '@/shared/context/WorkspaceHostContext';
import { cn, copyTextToClipboard } from '@/shared/utils';
import type { EditorTab, EditorTabId } from '@/modules/code-editor/types/editorTabs';
import { normalizeTabPath } from '@/modules/code-editor/utils/tabIdentity';

const MENU_ESTIMATED_WIDTH = 220;
const MENU_ESTIMATED_HEIGHT = 340;
const VIEWPORT_PADDING = 8;

type ContextMenuAction = {
  key: string;
  label: string;
  shortcut?: string;
  icon?: LucideIcon;
  disabled?: boolean;
  isDanger?: boolean;
  dividerBefore?: boolean;
  onSelect: () => void;
};

type EditorTabContextMenuProps = {
  tab: EditorTab;
  tabs: readonly EditorTab[];
  position: { x: number; y: number };
  fallbackProjectPath?: string;
  onCloseMenu: () => void;
  onTogglePin: (tabId: EditorTabId) => void;
  onPromotePreview: (tabId: EditorTabId) => void;
  onCloseTab: (tabId: EditorTabId) => void;
  onCloseOtherTabs: (tabId: EditorTabId) => void;
  onCloseTabsToRight: (tabId: EditorTabId) => void;
  onCloseSavedTabs: () => void;
  onCloseAllTabs: () => void;
  onReloadTab: (tabId: EditorTabId) => void;
  onEditSourceFile?: (tab: EditorTab) => void;
  labels: {
    pinTab: string;
    unpinTab: string;
    keepOpen: string;
    close: string;
    closeOthers: string;
    closeToRight: string;
    closeSaved: string;
    closeAll: string;
    copyPath: string;
    copyRelativePath: string;
    reloadFromDisk: string;
    editSourceFile: string;
  };
};

function computeRelativePath(filePath: string, projectPath?: string): string | null {
  if (!projectPath) {
    return null;
  }
  const normFile = normalizeTabPath(filePath);
  const normRoot = normalizeTabPath(projectPath).replace(/\/+$/, '');
  if (!normRoot) {
    return null;
  }
  if (normFile.startsWith(`${normRoot}/`)) {
    return normFile.slice(normRoot.length + 1);
  }
  return null;
}

function clampMenuPosition(x: number, y: number): { left: number; top: number } {
  const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const viewportHeight = typeof window !== 'undefined' ? window.innerHeight : 800;

  const left = x + MENU_ESTIMATED_WIDTH > viewportWidth
    ? Math.max(VIEWPORT_PADDING, viewportWidth - MENU_ESTIMATED_WIDTH - VIEWPORT_PADDING)
    : Math.max(VIEWPORT_PADDING, x);

  const top = y + MENU_ESTIMATED_HEIGHT > viewportHeight
    ? Math.max(VIEWPORT_PADDING, viewportHeight - MENU_ESTIMATED_HEIGHT - VIEWPORT_PADDING)
    : Math.max(VIEWPORT_PADDING, y);

  return { left, top };
}

/** Portal right-click context menu for an editor tab (`role="menu"`, `data-escape-layer=""`). */
export default function EditorTabContextMenu({
  tab,
  tabs,
  position,
  fallbackProjectPath,
  onCloseMenu,
  onTogglePin,
  onPromotePreview,
  onCloseTab,
  onCloseOtherTabs,
  onCloseTabsToRight,
  onCloseSavedTabs,
  onCloseAllTabs,
  onReloadTab,
  onEditSourceFile,
  labels,
}: EditorTabContextMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const layerContainer = useLayerContainer();

  useEffect(() => {
    const handlePointerDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        onCloseMenu();
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onCloseMenu();
      }
    };

    const handleViewportChange = () => onCloseMenu();

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('resize', handleViewportChange);
    window.addEventListener('scroll', handleViewportChange, true);

    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('resize', handleViewportChange);
      window.removeEventListener('scroll', handleViewportChange, true);
    };
  }, [onCloseMenu]);

  const tabIndex = tabs.findIndex((item) => item.id === tab.id);
  const hasOtherCloseable = tabs.some((item) => item.id !== tab.id && !item.isPinned);
  const hasRightCloseable = tabIndex >= 0 && tabs.slice(tabIndex + 1).some((item) => !item.isPinned);
  const hasSavedCloseable = tabs.some((item) => !item.doc.isDirty && !item.isPinned);
  const relativePath = computeRelativePath(tab.file.path, tab.file.projectPath ?? fallbackProjectPath);
  const canReload = tab.mode === 'file' && !tab.doc.isBinary && !tab.doc.previewKind;

  const actions: ContextMenuAction[] = [
    {
      key: 'pin',
      label: tab.isPinned ? labels.unpinTab : labels.pinTab,
      shortcut: 'Alt+Shift+P',
      icon: tab.isPinned ? PinOff : Pin,
      onSelect: () => onTogglePin(tab.id),
    },
  ];

  if (tab.isPreview) {
    actions.push({
      key: 'keepOpen',
      label: labels.keepOpen,
      onSelect: () => onPromotePreview(tab.id),
    });
  }

  actions.push(
    {
      key: 'close',
      label: labels.close,
      shortcut: 'Alt+W',
      icon: X,
      dividerBefore: true,
      onSelect: () => onCloseTab(tab.id),
    },
    {
      key: 'closeOthers',
      label: labels.closeOthers,
      disabled: !hasOtherCloseable,
      onSelect: () => onCloseOtherTabs(tab.id),
    },
    {
      key: 'closeToRight',
      label: labels.closeToRight,
      disabled: !hasRightCloseable,
      onSelect: () => onCloseTabsToRight(tab.id),
    },
    {
      key: 'closeSaved',
      label: labels.closeSaved,
      disabled: !hasSavedCloseable,
      onSelect: onCloseSavedTabs,
    },
    {
      key: 'closeAll',
      label: labels.closeAll,
      icon: XCircle,
      isDanger: true,
      onSelect: onCloseAllTabs,
    },
    {
      key: 'copyPath',
      label: labels.copyPath,
      icon: Copy,
      dividerBefore: true,
      onSelect: () => {
        void copyTextToClipboard(tab.file.path);
      },
    },
  );

  if (relativePath) {
    actions.push({
      key: 'copyRelativePath',
      label: labels.copyRelativePath,
      icon: Copy,
      onSelect: () => {
        void copyTextToClipboard(relativePath);
      },
    });
  }

  if (canReload) {
    actions.push({
      key: 'reload',
      label: labels.reloadFromDisk,
      icon: RefreshCw,
      onSelect: () => onReloadTab(tab.id),
    });
  }

  if (tab.mode === 'diff' && onEditSourceFile) {
    actions.push({
      key: 'editSource',
      label: labels.editSourceFile,
      icon: FileEdit,
      dividerBefore: true,
      onSelect: () => onEditSourceFile(tab),
    });
  }

  const coords = clampMenuPosition(position.x, position.y);

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      data-escape-layer=""
      style={{ left: `${coords.left}px`, top: `${coords.top}px` }}
      className="fixed z-[10020] min-w-[210px] rounded-md border border-border bg-popover py-1 text-popover-foreground shadow-lg"
    >
      {actions.map((action) => {
        const Icon = action.icon;
        return (
          <Fragment key={action.key}>
            {action.dividerBefore && <div className="my-1 border-t border-border" />}
            <button
              type="button"
              role="menuitem"
              disabled={action.disabled}
              onClick={() => {
                onCloseMenu();
                action.onSelect();
              }}
              className={cn(
                'flex w-full items-center justify-between gap-3 px-2.5 py-1.5 text-left text-xs transition-colors',
                action.disabled
                  ? 'cursor-not-allowed opacity-40'
                  : action.isDanger
                    ? 'text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40'
                    : 'hover:bg-accent hover:text-accent-foreground',
              )}
            >
              <span className="flex min-w-0 items-center gap-2">
                {Icon ? (
                  <Icon className="h-3.5 w-3.5 shrink-0 opacity-75" aria-hidden="true" />
                ) : (
                  <span className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                )}
                <span className="truncate">{action.label}</span>
              </span>
              {action.shortcut && (
                <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                  {action.shortcut}
                </span>
              )}
            </button>
          </Fragment>
        );
      })}
    </div>,
    layerContainer,
  );
}

import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from 'react';
import { Pin, X } from 'lucide-react';

import { getFileIconData } from '@/modules/file-tree';
import { cn } from '@/shared/utils';
import type { EditorTab, EditorTabId, TabDisplayMeta } from '@/modules/code-editor/types/editorTabs';

type EditorTabItemProps = {
  tab: EditorTab;
  meta: TabDisplayMeta;
  isActive: boolean;
  isDragging: boolean;
  dropEdge: 'left' | 'right' | null;
  onActivate: (tabId: EditorTabId) => void;
  onPromotePreview: (tabId: EditorTabId) => void;
  onTogglePin: (tabId: EditorTabId) => void;
  onClose: (tabId: EditorTabId) => void;
  onContextMenu: (event: ReactMouseEvent<HTMLDivElement>, tab: EditorTab) => void;
  onPointerDown: (event: ReactPointerEvent<HTMLDivElement>, tab: EditorTab) => void;
  shouldSuppressClick: () => boolean;
  labels: {
    unsavedChanges: string;
    closeTab: string;
    unpinTab: string;
    diffBadge: string;
    deletedOnDisk: string;
  };
};

/** Single tab inside EditorTabBar with icon, multi-root badge, preview italic, disambiguation, fixed 16px dirty/close/pin slot, and middle-click close. */
export default function EditorTabItem({
  tab,
  meta,
  isActive,
  isDragging,
  dropEdge,
  onActivate,
  onPromotePreview,
  onTogglePin,
  onClose,
  onContextMenu,
  onPointerDown,
  shouldSuppressClick,
  labels,
}: EditorTabItemProps) {
  const { icon: FileIcon, color: iconColor } = getFileIconData(tab.file.name);
  const isDirty = tab.doc.isDirty;

  const handleClick = () => {
    if (shouldSuppressClick()) {
      return;
    }
    onActivate(tab.id);
  };

  const handleDoubleClick = () => {
    if (tab.isPreview) {
      onPromotePreview(tab.id);
    }
  };

  const handleMiddleMouseEvent = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.button === 1) {
      event.preventDefault();
    }
  };

  const handleAuxClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.button !== 1) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (!tab.isPinned) {
      onClose(tab.id);
    }
  };

  return (
    <div
      role="tab"
      aria-selected={isActive}
      tabIndex={isActive ? 0 : -1}
      data-editor-tab-id={tab.id}
      data-tab-pinned={tab.isPinned ? 'true' : 'false'}
      data-tab-preview={tab.isPreview ? 'true' : 'false'}
      title={meta.tooltip}
      onClick={handleClick}
      onDoubleClick={handleDoubleClick}
      onMouseDown={handleMiddleMouseEvent}
      onMouseUp={handleMiddleMouseEvent}
      onAuxClick={handleAuxClick}
      onContextMenu={(event) => onContextMenu(event, tab)}
      onPointerDown={(event) => onPointerDown(event, tab)}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onActivate(tab.id);
        }
      }}
      className={cn(
        'group relative flex h-9 shrink-0 cursor-pointer select-none items-center gap-1.5 border-r border-border px-2.5 text-xs transition-colors',
        tab.isPinned ? 'max-w-[160px]' : 'max-w-[220px]',
        isActive
          ? 'bg-background text-foreground shadow-[inset_0_2px_0_0_rgb(59,130,246)]'
          : 'bg-muted/50 text-muted-foreground hover:bg-muted/80 hover:text-foreground',
        isDragging && 'opacity-60',
      )}
    >
      {dropEdge === 'left' && (
        <span
          aria-hidden="true"
          data-testid="tab-drop-indicator-left"
          className="pointer-events-none absolute inset-y-0.5 left-0 z-10 w-0.5 rounded-full bg-blue-500"
        />
      )}
      {dropEdge === 'right' && (
        <span
          aria-hidden="true"
          data-testid="tab-drop-indicator-right"
          className="pointer-events-none absolute inset-y-0.5 right-0 z-10 w-0.5 rounded-full bg-blue-500"
        />
      )}

      <FileIcon className={cn('h-3.5 w-3.5 shrink-0', iconColor)} aria-hidden="true" />

      {meta.rootBadge && (
        <span className="max-w-[76px] shrink-0 truncate rounded bg-muted px-1 py-0.5 font-mono text-[10px] leading-none text-muted-foreground ring-1 ring-inset ring-border/70">
          {meta.rootBadge}
        </span>
      )}

      <span
        className={cn(
          'min-w-0 truncate font-medium',
          tab.isPreview && 'italic',
          tab.doc.deletedOnDisk && 'line-through opacity-75',
        )}
      >
        {tab.file.name}
      </span>

      {meta.disambiguation && (
        <span className="max-w-[72px] shrink-0 truncate text-[11px] text-muted-foreground/80">
          {meta.disambiguation}
        </span>
      )}

      {tab.mode === 'diff' && (
        <span className="shrink-0 rounded bg-blue-100 px-1 py-0.5 text-[10px] font-medium leading-none text-blue-700 dark:bg-blue-900/60 dark:text-blue-300">
          {labels.diffBadge}
        </span>
      )}

      {tab.doc.deletedOnDisk && (
        <span
          title={labels.deletedOnDisk}
          className="shrink-0 rounded bg-amber-100 px-1 py-0.5 text-[10px] leading-none text-amber-800 dark:bg-amber-900/50 dark:text-amber-300"
        >
          !
        </span>
      )}

      {/* Fixed 16px right slot prevents layout shift on hover or dirty transitions */}
      <span className="relative ml-0.5 flex h-4 w-4 shrink-0 items-center justify-center">
        {tab.isPinned ? (
          <>
            {isDirty && (
              <span
                role="img"
                aria-label={labels.unsavedChanges}
                title={labels.unsavedChanges}
                className="h-2 w-2 rounded-full bg-amber-500 transition-opacity group-hover:opacity-0"
              />
            )}
            <button
              type="button"
              data-tab-close-button=""
              onClick={(event) => {
                event.stopPropagation();
                onTogglePin(tab.id);
              }}
              title={labels.unpinTab}
              aria-label={labels.unpinTab}
              className={cn(
                'absolute inset-0 flex items-center justify-center rounded text-muted-foreground transition-opacity hover:bg-accent hover:text-foreground',
                isDirty ? 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100' : 'opacity-80 hover:opacity-100',
              )}
            >
              <Pin className="h-3 w-3" />
            </button>
          </>
        ) : (
          <>
            {isDirty && (
              <span
                role="img"
                aria-label={labels.unsavedChanges}
                title={labels.unsavedChanges}
                className="h-2 w-2 rounded-full bg-amber-500 transition-opacity group-hover:opacity-0"
              />
            )}
            <button
              type="button"
              data-tab-close-button=""
              onClick={(event) => {
                event.stopPropagation();
                onClose(tab.id);
              }}
              title={labels.closeTab}
              aria-label={labels.closeTab}
              className={cn(
                'absolute inset-0 flex items-center justify-center rounded text-muted-foreground transition-opacity hover:bg-accent hover:text-foreground',
                isDirty
                  ? 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100'
                  : isActive
                    ? 'opacity-70 hover:opacity-100'
                    : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100',
              )}
            >
              <X className="h-3 w-3" />
            </button>
          </>
        )}
      </span>
    </div>
  );
}

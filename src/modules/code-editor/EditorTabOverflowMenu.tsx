import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, Pin, X } from 'lucide-react';

import { getFileIconData } from '@/modules/file-tree';
import { useLayerContainer } from '@/shared/context/WorkspaceHostContext';
import { cn } from '@/shared/utils';
import type { EditorTab, EditorTabId, TabDisplayMeta } from '@/modules/code-editor/types/editorTabs';

type EditorTabOverflowMenuProps = {
  tabs: readonly EditorTab[];
  activeTabId: EditorTabId | null;
  displayMeta: ReadonlyMap<EditorTabId, TabDisplayMeta>;
  onActivateTab: (tabId: EditorTabId) => void;
  onCloseTab: (tabId: EditorTabId) => void;
  onCloseSavedTabs: () => void;
  onCloseAllTabs: () => void;
  labels: {
    allTabs: string;
    closeTab: string;
    closeSaved: string;
    closeAll: string;
    unsavedChanges: string;
    diffBadge: string;
  };
};

/** Dropdown menu listing all open editor tabs (pinned first) plus quick Close Saved / Close All actions. */
export default function EditorTabOverflowMenu({
  tabs,
  activeTabId,
  displayMeta,
  onActivateTab,
  onCloseTab,
  onCloseSavedTabs,
  onCloseAllTabs,
  labels,
}: EditorTabOverflowMenuProps) {
  const [open, setOpen] = useState(false);
  const [menuPos, setMenuPos] = useState<{ top: number; right: number }>({ top: 0, right: 8 });
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const layerContainer = useLayerContainer();

  const close = useCallback(() => setOpen(false), []);

  const toggle = useCallback(() => {
    setOpen((previous) => {
      if (previous) {
        return false;
      }
      const rect = triggerRef.current?.getBoundingClientRect();
      if (rect) {
        const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1280;
        setMenuPos({
          top: rect.bottom + 4,
          right: Math.max(8, viewportWidth - rect.right),
        });
      }
      return true;
    });
  }, []);

  useEffect(() => {
    if (!open) {
      return undefined;
    }

    const handleOutsideClick = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!triggerRef.current?.contains(target) && !menuRef.current?.contains(target)) {
        close();
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close();
        triggerRef.current?.focus();
      }
    };

    const handleResize = () => close();

    document.addEventListener('mousedown', handleOutsideClick);
    document.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('resize', handleResize);
    return () => {
      document.removeEventListener('mousedown', handleOutsideClick);
      document.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('resize', handleResize);
    };
  }, [close, open]);

  const hasSavedCloseable = tabs.some((tab) => !tab.doc.isDirty && !tab.isPinned);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={toggle}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={labels.allTabs}
        title={labels.allTabs}
        className="flex h-7 items-center gap-0.5 rounded px-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
      >
        <span className="text-[11px] font-medium tabular-nums">{tabs.length}</span>
        <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
      </button>

      {open && createPortal(
        <div
          ref={menuRef}
          role="menu"
          data-escape-layer=""
          style={{ top: `${menuPos.top}px`, right: `${menuPos.right}px` }}
          className="fixed z-[10020] flex max-h-[70vh] w-72 flex-col overflow-hidden rounded-md border border-border bg-popover text-popover-foreground shadow-lg"
        >
          <div className="max-h-72 overflow-y-auto py-1">
            {tabs.map((tab) => {
              const { icon: FileIcon, color: iconColor } = getFileIconData(tab.file.name);
              const meta = displayMeta.get(tab.id);
              const isActive = tab.id === activeTabId;

              return (
                <div
                  key={tab.id}
                  role="menuitem"
                  tabIndex={0}
                  onClick={() => {
                    onActivateTab(tab.id);
                    close();
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      onActivateTab(tab.id);
                      close();
                    }
                  }}
                  className={cn(
                    'group flex cursor-pointer items-center justify-between gap-2 px-2.5 py-1.5 text-xs transition-colors',
                    isActive
                      ? 'bg-accent text-accent-foreground'
                      : 'hover:bg-accent/60 hover:text-accent-foreground',
                  )}
                >
                  <div className="flex min-w-0 flex-1 items-center gap-1.5">
                    <FileIcon className={cn('h-3.5 w-3.5 shrink-0', iconColor)} aria-hidden="true" />
                    {meta?.rootBadge && (
                      <span className="max-w-[64px] shrink-0 truncate rounded bg-muted px-1 py-0.5 font-mono text-[10px] leading-none text-muted-foreground">
                        {meta.rootBadge}
                      </span>
                    )}
                    <span className={cn('truncate font-medium', tab.isPreview && 'italic')}>
                      {tab.file.name}
                    </span>
                    {meta?.disambiguation && (
                      <span className="truncate text-[11px] text-muted-foreground">
                        {meta.disambiguation}
                      </span>
                    )}
                    {tab.mode === 'diff' && (
                      <span className="shrink-0 rounded bg-blue-100 px-1 py-0.5 text-[10px] leading-none text-blue-700 dark:bg-blue-900/60 dark:text-blue-300">
                        {labels.diffBadge}
                      </span>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-1">
                    {tab.doc.isDirty && (
                      <span
                        aria-label={labels.unsavedChanges}
                        title={labels.unsavedChanges}
                        className="h-2 w-2 rounded-full bg-amber-500"
                      />
                    )}
                    {tab.isPinned ? (
                      <Pin className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
                    ) : (
                      <button
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation();
                          onCloseTab(tab.id);
                        }}
                        title={labels.closeTab}
                        aria-label={`${labels.closeTab}: ${tab.file.name}`}
                        className="flex h-5 w-5 items-center justify-center rounded text-muted-foreground hover:bg-background hover:text-foreground"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          <div className="flex items-center justify-between border-t border-border bg-muted/40 px-2 py-1.5 text-xs">
            <button
              type="button"
              disabled={!hasSavedCloseable}
              onClick={() => {
                onCloseSavedTabs();
                close();
              }}
              className="rounded px-2 py-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
            >
              {labels.closeSaved}
            </button>
            <button
              type="button"
              onClick={() => {
                onCloseAllTabs();
                close();
              }}
              className="rounded px-2 py-1 text-red-600 transition-colors hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40"
            >
              {labels.closeAll}
            </button>
          </div>
        </div>,
        layerContainer,
      )}
    </>
  );
}

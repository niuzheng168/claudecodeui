import { useCallback, useEffect, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, ReactNode } from 'react';
import { Inbox, Menu, PanelLeftOpen, Search, X } from 'lucide-react';

import {
  useIsMobileViewport,
  useVisualViewportKeyboardInset,
} from '@/modules/workbench-shell/layout/useMobileViewport';
import {
  dismissWorkbenchToast,
  useWorkbenchKey,
  useWorkbenchStore,
} from '@/modules/workbench-shell/store';
import type { WorkbenchToast } from '@/modules/workbench-shell/store';
import { cn } from '@/shared/utils';

export const WORKBENCH_SIDEBAR_WIDTH_STORAGE_KEY = 'codey.workbench.sidebarWidth.v1';
export const WORKBENCH_SIDEBAR_DEFAULT_WIDTH = 320;
export const WORKBENCH_SIDEBAR_MIN_WIDTH = 220;
export const WORKBENCH_SIDEBAR_MAX_WIDTH = 640;
export const WORKBENCH_SIDEBAR_STEP_PX = 16;
/** What the page beside the sidebar keeps at least. */
const MAIN_MIN_WIDTH = 360;

function clampWidth(value: number): number {
  const max = Math.max(WORKBENCH_SIDEBAR_MIN_WIDTH, Math.min(WORKBENCH_SIDEBAR_MAX_WIDTH, window.innerWidth - MAIN_MIN_WIDTH));
  return Math.min(max, Math.max(WORKBENCH_SIDEBAR_MIN_WIDTH, Math.round(value)));
}

function readStoredSidebarWidth(): number | null {
  try {
    if (typeof window === 'undefined') return null;
    const raw = window.localStorage.getItem(WORKBENCH_SIDEBAR_WIDTH_STORAGE_KEY);
    if (!raw || raw.trim() === '') return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? clampWidth(parsed) : null;
  } catch {
    return null;
  }
}

function persistSidebarWidth(width: number): void {
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(WORKBENCH_SIDEBAR_WIDTH_STORAGE_KEY, String(width));
    }
  } catch {
    // Sandboxed or private storage.
  }
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return target.isContentEditable;
}

/** A notice leaves by itself; one with a button (undo) gives time to press it. */
export const WORKBENCH_TOAST_MS = 6_000;
export const WORKBENCH_TOAST_ACTION_MS = 12_000;

function ToastNotice({ toast, onDismiss }: { toast: WorkbenchToast; onDismiss: (id: string) => void }) {
  const { id, action } = toast;
  useEffect(() => {
    const timer = window.setTimeout(() => onDismiss(id), action ? WORKBENCH_TOAST_ACTION_MS : WORKBENCH_TOAST_MS);
    return () => window.clearTimeout(timer);
  }, [action, id, onDismiss]);
  return (
    <div role={toast.tone === 'error' ? 'alert' : 'status'} className={cn('wb-toast', `is-${toast.tone}`)}>
      <span className="wb-toast-message">{toast.message}</span>
      {action && (
        <button
          type="button"
          className="wb-toast-action"
          onClick={() => {
            onDismiss(id);
            action.run();
          }}
        >
          {action.label}
        </button>
      )}
      <button type="button" className="wb-toast-close" aria-label="关闭通知" onClick={() => onDismiss(id)}>
        <X className="h-3.5 w-3.5" aria-hidden />
      </button>
    </div>
  );
}

export type WorkbenchLayoutProps = {
  /** Left sidebar component (rendered inline on desktop, inside slide-out drawer on mobile). */
  sidebar: ReactNode;
  /** Primary main view region (Overview, Project Hub, RetainedWorkspaceHost, SharedSessionInline, etc.). */
  children: ReactNode;
  /** Optional title displayed in the compact mobile header (`<768px`). */
  mobileTitle?: string;
  /** Leaves the compact mobile header out, over a page with a header and menu button of its own. */
  hideMobileTopbar?: boolean;
  /** Optional right-side actions in the compact mobile header. */
  mobileHeaderActions?: ReactNode;
  /** Optional custom banner node rendered above the main region. */
  banner?: ReactNode;
  /** Controlled mobile drawer open state. Falls back to internal state when omitted. */
  mobileDrawerOpen?: boolean;
  /** Controlled mobile drawer state change callback. */
  onMobileDrawerOpenChange?: (open: boolean) => void;
  /** Opens the Unified Command Palette (triggered from collapsed rail or mobile topbar). */
  onOpenCommandPalette?: () => void;
  /** Navigates to the Overview / Focus view (triggered from collapsed rail). */
  onOpenOverview?: () => void;
  /** Navigates to the previous/next attention session (`Alt+ArrowUp` / `Alt+ArrowDown`). */
  onJumpAttentionSession?: (direction: 'prev' | 'next') => void;
  /** Optional extra CSS class on the outer shell wrapper. */
  className?: string;
};

/**
 * Calm, responsive Unified React Shell layout:
 * - Desktop (`>=768px`): resizable sidebar + subtle drag handle, collapsible to a 44px rail.
 * - Mobile (`<768px`): compact safe-area topbar + focus-restoring slide-out drawer.
 * - Renders global store banners and non-blocking toasts.
 * - Intentionally single-main-region (no N×M IDE split grids or top-level Terminal/Git tabs).
 */
export function WorkbenchLayout({
  sidebar,
  children,
  mobileTitle = 'Codey',
  hideMobileTopbar = false,
  mobileHeaderActions,
  banner,
  mobileDrawerOpen: controlledDrawerOpen,
  onMobileDrawerOpenChange,
  onOpenCommandPalette,
  onOpenOverview,
  onJumpAttentionSession,
  className,
}: WorkbenchLayoutProps) {
  const store = useWorkbenchStore();
  const sidebarCollapsed = useWorkbenchKey('sidebarCollapsed');
  const sidebarWidth = useWorkbenchKey('sidebarWidth');
  const toasts = useWorkbenchKey('toasts');
  const banners = useWorkbenchKey('banners');
  const isMobile = useIsMobileViewport();
  useVisualViewportKeyboardInset();

  const [internalDrawerOpen, setInternalDrawerOpen] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const menuButtonRef = useRef<HTMLButtonElement | null>(null);
  const drawerRef = useRef<HTMLDivElement | null>(null);

  const dismissToast = useCallback((id: string) => dismissWorkbenchToast(store, id), [store]);

  const isDrawerControlled = controlledDrawerOpen !== undefined;
  const drawerOpen = isDrawerControlled ? controlledDrawerOpen : internalDrawerOpen;

  const setDrawerOpen = useCallback(
    (next: boolean) => {
      if (!isDrawerControlled) {
        setInternalDrawerOpen(next);
      }
      onMobileDrawerOpenChange?.(next);
    },
    [isDrawerControlled, onMobileDrawerOpenChange],
  );

  // Hydrate persisted sidebar width into the store once on mount.
  useEffect(() => {
    const stored = readStoredSidebarWidth();
    if (stored !== null && stored !== store.getState().sidebarWidth) {
      store.setState({ sidebarWidth: stored });
    }
  }, [store]);

  const setSidebarCollapsed = useCallback(
    (collapsed: boolean) => {
      store.setState({ sidebarCollapsed: collapsed });
    },
    [store],
  );

  const toggleSidebar = useCallback(() => {
    if (isMobile) {
      setDrawerOpen(!drawerOpen);
      return;
    }
    store.setState((state) => ({ sidebarCollapsed: !state.sidebarCollapsed }));
  }, [drawerOpen, isMobile, setDrawerOpen, store]);

  // Global calm shortcuts: Ctrl/Cmd+B (sidebar toggle) and Alt+ArrowUp/Down (attention jump).
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const keyLower = event.key.toLowerCase();
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && keyLower === 'b') {
        event.preventDefault();
        toggleSidebar();
        return;
      }

      if (
        event.altKey
        && !event.metaKey
        && !event.ctrlKey
        && !event.shiftKey
        && !isEditableTarget(event.target)
        && (event.key === 'ArrowUp' || event.key === 'ArrowDown')
      ) {
        if (onJumpAttentionSession) {
          event.preventDefault();
          onJumpAttentionSession(event.key === 'ArrowUp' ? 'prev' : 'next');
        }
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [onJumpAttentionSession, toggleSidebar]);

  // Mobile drawer Escape dismissal and focus return.
  useEffect(() => {
    if (!isMobile || !drawerOpen) return undefined;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setDrawerOpen(false);
        menuButtonRef.current?.focus();
      }
    };

    drawerRef.current?.focus();
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [drawerOpen, isMobile, setDrawerOpen]);

  // Pointer resize drag for desktop sidebar.
  const handleResizeStart = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      if (isMobile || sidebarCollapsed) return;
      event.preventDefault();
      const startX = event.clientX;
      const startWidth = store.getState().sidebarWidth;
      let latestWidth = startWidth;
      setIsDragging(true);

      const handleMove = (moveEvent: MouseEvent) => {
        latestWidth = clampWidth(startWidth + (moveEvent.clientX - startX));
        store.setState({ sidebarWidth: latestWidth });
      };

      const handleUp = () => {
        setIsDragging(false);
        persistSidebarWidth(latestWidth);
        document.removeEventListener('mousemove', handleMove);
        document.removeEventListener('mouseup', handleUp);
      };

      document.addEventListener('mousemove', handleMove);
      document.addEventListener('mouseup', handleUp);
    },
    [isMobile, sidebarCollapsed, store],
  );

  const handleResizeKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        const delta = event.key === 'ArrowRight' ? WORKBENCH_SIDEBAR_STEP_PX : -WORKBENCH_SIDEBAR_STEP_PX;
        const next = clampWidth(store.getState().sidebarWidth + delta);
        store.setState({ sidebarWidth: next });
        persistSidebarWidth(next);
      } else if (event.key === 'Home') {
        event.preventDefault();
        store.setState({ sidebarWidth: WORKBENCH_SIDEBAR_DEFAULT_WIDTH });
        persistSidebarWidth(WORKBENCH_SIDEBAR_DEFAULT_WIDTH);
      }
    },
    [store],
  );

  const handleResizeReset = useCallback(() => {
    store.setState({ sidebarWidth: WORKBENCH_SIDEBAR_DEFAULT_WIDTH });
    persistSidebarWidth(WORKBENCH_SIDEBAR_DEFAULT_WIDTH);
  }, [store]);

  const dismissBanner = useCallback(
    (bannerId: string) => {
      store.setState((state) => ({
        banners: state.banners.filter((item) => item.id !== bannerId),
      }));
    },
    [store],
  );

  const shellStyle = {
    '--wb-sidebar-width': `${clampWidth(sidebarWidth)}px`,
  } as CSSProperties;

  return (
    <div
      data-codey-shell="unified"
      data-mobile={isMobile ? 'true' : 'false'}
      data-sidebar-collapsed={!isMobile && sidebarCollapsed ? 'true' : 'false'}
      className={cn(
        'wb-shell',
        !isMobile && sidebarCollapsed && 'wb-sidebar-hidden',
        isDragging && 'wb-is-resizing',
        className,
      )}
      style={shellStyle}
    >
      {/* Desktop collapsed rail */}
      {!isMobile && sidebarCollapsed && (
        <aside className="wb-rail" aria-label="已收起的侧栏快捷操作">
          <button
            type="button"
            className="wb-icon-button"
            aria-label="展开侧栏"
            title="展开侧栏 (Ctrl/Cmd+B)"
            onClick={() => setSidebarCollapsed(false)}
          >
            <PanelLeftOpen className="h-4 w-4" aria-hidden />
          </button>
          {onOpenOverview && (
            <button
              type="button"
              className="wb-icon-button"
              aria-label="打开总览"
              title="待处理 / 总览"
              onClick={onOpenOverview}
            >
              <Inbox className="h-4 w-4" aria-hidden />
            </button>
          )}
          {onOpenCommandPalette && (
            <button
              type="button"
              className="wb-icon-button"
              aria-label="打开命令面板"
              title="命令面板 (Ctrl/Cmd+K)"
              onClick={onOpenCommandPalette}
            >
              <Search className="h-4 w-4" aria-hidden />
            </button>
          )}
        </aside>
      )}

      {/* Desktop expanded sidebar + resizer */}
      {!isMobile && !sidebarCollapsed && (
        <div className="wb-sidebar-host">
          {sidebar}
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="调整侧栏宽度"
            aria-valuemin={WORKBENCH_SIDEBAR_MIN_WIDTH}
            aria-valuemax={WORKBENCH_SIDEBAR_MAX_WIDTH}
            aria-valuenow={clampWidth(sidebarWidth)}
            tabIndex={0}
            className="wb-sidebar-resizer"
            onMouseDown={handleResizeStart}
            onKeyDown={handleResizeKeyDown}
            onDoubleClick={handleResizeReset}
          />
        </div>
      )}

      {/* Mobile slide-out drawer */}
      {isMobile && drawerOpen && (
        <div className="wb-mobile-drawer-layer">
          <div
            className="wb-mobile-backdrop"
            aria-hidden="true"
            onClick={() => setDrawerOpen(false)}
          />
          <div
            ref={drawerRef}
            role="dialog"
            aria-modal="true"
            aria-label="工作台导航"
            tabIndex={-1}
            className="wb-mobile-drawer"
          >
            <div className="wb-mobile-drawer-close-row">
              <button
                type="button"
                className="wb-icon-button"
                aria-label="关闭侧栏"
                onClick={() => {
                  setDrawerOpen(false);
                  menuButtonRef.current?.focus();
                }}
              >
                <X className="h-4 w-4" aria-hidden />
              </button>
            </div>
            {sidebar}
          </div>
        </div>
      )}

      {/* Main region */}
      <div className="wb-main-column">
        {isMobile && !hideMobileTopbar && (
          <header className="wb-mobile-topbar">
            <button
              ref={menuButtonRef}
              type="button"
              className="wb-icon-button"
              aria-label="打开导航侧栏"
              aria-expanded={drawerOpen}
              onClick={() => setDrawerOpen(true)}
            >
              <Menu className="h-4 w-4" aria-hidden />
            </button>
            <span className="wb-mobile-topbar-title">{mobileTitle}</span>
            <div className="wb-mobile-topbar-actions">
              {mobileHeaderActions}
              {onOpenCommandPalette && (
                <button
                  type="button"
                  className="wb-icon-button"
                  aria-label="打开命令面板"
                  onClick={onOpenCommandPalette}
                >
                  <Search className="h-4 w-4" aria-hidden />
                </button>
              )}
            </div>
          </header>
        )}

        {(banner || banners.length > 0) && (
          <div className="wb-banner-stack" role="region" aria-label="系统提示">
            {banner}
            {banners.map((item) => (
              <div
                key={item.id}
                role="status"
                className={cn('wb-banner', `is-${item.tone}`)}
              >
                <span className="wb-banner-text">{item.message}</span>
                {item.dismissible !== false && (
                  <button
                    type="button"
                    className="wb-icon-button wb-banner-dismiss"
                    aria-label="关闭提示"
                    onClick={() => dismissBanner(item.id)}
                  >
                    <X className="h-3.5 w-3.5" aria-hidden />
                  </button>
                )}
              </div>
            ))}
          </div>
        )}

        <main className="wb-main" tabIndex={-1}>
          {children}
        </main>
      </div>

      {/* Floating toast notices */}
      {toasts.length > 0 && (
        <div className="wb-toast-stack" aria-live="polite" aria-atomic="false">
          {toasts.map((toast) => <ToastNotice key={toast.id} toast={toast} onDismiss={dismissToast} />)}
        </div>
      )}
    </div>
  );
}

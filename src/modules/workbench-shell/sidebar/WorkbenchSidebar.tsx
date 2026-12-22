import { useDeferredValue, useEffect, useRef } from 'react';

import '@/styles/workbench-sidebar.css';
import { SidebarFooter } from '@/modules/workbench-shell/sidebar/SidebarFooter';
import type { SidebarPrincipal } from '@/modules/workbench-shell/sidebar/SidebarFooter';
import { OverviewRow, SidebarHeader } from '@/modules/workbench-shell/sidebar/SidebarHeader';
import { SidebarTree } from '@/modules/workbench-shell/sidebar/SidebarTree';
import { useSidebarUi, useSidebarUiStore } from '@/modules/workbench-shell/sidebar/sidebarUi';
import { useWorkbenchKey, useWorkbenchStore } from '@/modules/workbench-shell/store';
import { cn } from '@/shared/utils';

export type WorkbenchSidebarProps = {
  principal?: SidebarPrincipal | null;
  onOpenCommandPalette?: () => void;
  /** Folds the sidebar away; without it there is no button for that (the phone's drawer has its own). */
  onCollapse?: () => void;
  isDarkMode?: boolean;
  onToggleTheme?: () => void;
  /** The page on screen in the classic Workbench; without it there is no switch back. */
  legacyUrl?: () => string;
  /** The time shown times are read at, for tests. */
  now?: number;
  className?: string;
};

/** Used by the shell app as the left side of the page, and on a phone as its drawer. */
export function WorkbenchSidebar({
  principal = null,
  onOpenCommandPalette,
  onCollapse,
  isDarkMode,
  onToggleTheme,
  legacyUrl,
  now,
  className,
}: WorkbenchSidebarProps) {
  const store = useWorkbenchStore();
  const ui = useSidebarUiStore();
  const search = useWorkbenchKey('sidebarSearch');
  const isProjectsSupported = useWorkbenchKey('projectsSupported') !== false;
  const view = useSidebarUi('view', (state) => state.view);
  // Typing stays quick while a long tree is searched.
  const query = useDeferredValue(search.trim().toLowerCase());
  const asideRef = useRef<HTMLElement>(null);

  // Escape leaves the ticking, unless it was for the search, a menu or a dialog.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || !ui.getState().selection || store.getState().dialog) return;
      const target = event.target instanceof Element ? event.target : null;
      const dialog = target?.closest('[role="dialog"]');
      if (dialog && !dialog.contains(asideRef.current)) return;
      if (target?.matches('[data-sidebar-search]') && store.getState().sidebarSearch) return;
      event.preventDefault();
      event.stopPropagation();
      ui.setState({ selection: null });
    };
    document.addEventListener('keydown', handleKeyDown, true);
    return () => document.removeEventListener('keydown', handleKeyDown, true);
  }, [store, ui]);

  return (
    <aside ref={asideRef} className={cn('wb-sidebar', className)} aria-label="工作台侧栏">
      <SidebarHeader onOpenCommandPalette={onOpenCommandPalette} onCollapse={onCollapse} />
      <OverviewRow />
      <SidebarTree query={query} view={isProjectsSupported ? view : 'machines'} now={now} />
      <SidebarFooter
        principal={principal}
        isDarkMode={isDarkMode}
        onToggleTheme={onToggleTheme}
        legacyUrl={legacyUrl}
      />
    </aside>
  );
}

import { ChevronLeft, ChevronRight, MessageSquareText } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';

import type { AppTab, Project, ProjectSession, SessionActivityState } from '@/shared/types';
import { Pill, Tooltip } from '@/shared/ui';
import { cn } from '@/shared/utils';
import { DeliveryMapTab, type SessionPullRequestsState } from '@/modules/delivery-map';
import BackgroundWorkMenu from '@/modules/project-workspace/BackgroundWorkMenu';
import MobileMenuButton from '@/modules/project-workspace/MobileMenuButton';
import WorkspaceConnectionStatus from '@/modules/project-workspace/WorkspaceConnectionStatus';
import WorkspaceTabs from '@/modules/project-workspace/WorkspaceTabs';
import WorkspaceTitle from '@/modules/project-workspace/WorkspaceTitle';

type WorkspaceHeaderProps = {
  activeTab: AppTab;
  setActiveTab: Dispatch<SetStateAction<AppTab>>;
  selectedProject: Project;
  selectedSession: ProjectSession | null;
  /** What the selected session is doing, drawn under its icon; null or absent while it is not busy. */
  sessionState?: SessionActivityState | null;
  shouldShowTasksTab: boolean;
  shouldShowBrowserTab: boolean;
  isMobile: boolean;
  onMenuClick: () => void;
  /** Persists a new title for a session; resolves false when the backend refuses it. */
  onRenameSession: (sessionId: string, summary: string) => Promise<boolean>;
  /** Whether Side Chat is available for the active session. */
  canOpenSideChat?: boolean;
  /** Whether the Side Chat drawer is currently open. */
  isSideChatOpen?: boolean;
  /** Toggles the Side Chat drawer open/closed. */
  onToggleSideChat?: () => void;
  /** The open session's PRs and drives, for the delivery map's tab and the background-work menu. */
  pullRequests: SessionPullRequestsState;
  /** Opens another session, e.g. the background session a PR drive works in. */
  onOpenSession?: (sessionId: string) => void;
};

/** Rendered by WorkspaceMain to show the workspace title and chat connection status alongside the scrollable tab bar, whose chat group holds the session's Side Chat, delivery map and background-work controls. */
export default function WorkspaceHeader({
  activeTab,
  setActiveTab,
  selectedProject,
  selectedSession,
  sessionState = null,
  shouldShowTasksTab,
  shouldShowBrowserTab,
  isMobile,
  onMenuClick,
  onRenameSession,
  canOpenSideChat = false,
  isSideChatOpen = false,
  onToggleSideChat,
  pullRequests,
  onOpenSession,
}: WorkspaceHeaderProps) {
  const { t } = useTranslation();
  const { t: tChat } = useTranslation('chat');
  const scrollRef = useRef<HTMLDivElement>(null);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);
  const hasOverflow = canScrollLeft || canScrollRight;
  const showChat = useCallback(() => setActiveTab('chat'), [setActiveTab]);

  const updateScrollState = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    setCanScrollLeft(el.scrollLeft > 2);
    setCanScrollRight(el.scrollLeft < el.scrollWidth - el.clientWidth - 2);
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    updateScrollState();

    const observer = new ResizeObserver(updateScrollState);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);

    return () => observer.disconnect();
  }, [updateScrollState]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    const handleWheel = (event: WheelEvent) => {
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;

      const maxScrollLeft = el.scrollWidth - el.clientWidth;
      const canMove = event.deltaY < 0 ? el.scrollLeft > 0 : el.scrollLeft < maxScrollLeft;
      if (!canMove) return;

      event.preventDefault();
      const lineMultiplier = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 20 : 1;
      el.scrollBy({ left: event.deltaY * lineMultiplier, behavior: 'auto' });
    };

    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleWheel);
  }, []);

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      const activeTabElement = scrollRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
      activeTabElement?.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
      updateScrollState();
    });

    return () => window.cancelAnimationFrame(frame);
  }, [activeTab, updateScrollState]);

  const scrollTabs = (direction: -1 | 1) => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollBy({ left: direction * Math.max(180, el.clientWidth * 0.65), behavior: 'smooth' });
  };

  return (
    <header
      data-slot="workspace-header"
      className="pwa-header-safe flex-shrink-0 border-b border-border/60 bg-background/95 px-3 py-1.5 backdrop-blur-sm sm:px-4 sm:py-2"
    >
      <div className="flex min-w-0 flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-3">
        <div className="flex min-w-0 items-center gap-2 sm:max-w-[min(34%,24rem)] sm:flex-[1_1_18rem]">
          {isMobile && <MobileMenuButton onMenuClick={onMenuClick} />}
          <WorkspaceTitle
            activeTab={activeTab}
            selectedProject={selectedProject}
            selectedSession={selectedSession}
            sessionState={sessionState}
            shouldShowTasksTab={shouldShowTasksTab}
            onRenameSession={onRenameSession}
          />
          <WorkspaceConnectionStatus />
        </div>

        <div className="-mx-3 flex min-w-0 items-center justify-end gap-1.5 sm:mx-0 sm:flex-1 sm:gap-2">
          <div className="relative min-w-0 max-w-full">
            {canScrollLeft && (
              <div className="pointer-events-none absolute inset-y-0 left-0 z-10 w-12 bg-gradient-to-r from-background via-background/90 to-transparent" />
            )}
            <div
              ref={scrollRef}
              onScroll={updateScrollState}
              className={cn(
                'scrollbar-hide max-w-full scroll-smooth overflow-x-auto overscroll-x-contain px-3 [-webkit-overflow-scrolling:touch]',
                hasOverflow ? 'sm:px-9' : 'sm:pl-3 sm:pr-0',
              )}
            >
              <WorkspaceTabs
                activeTab={activeTab}
                setActiveTab={setActiveTab}
                shouldShowTasksTab={shouldShowTasksTab}
                shouldShowBrowserTab={shouldShowBrowserTab}
                chatActions={selectedSession ? (onTabKeyDown) => (
                  <>
                    {canOpenSideChat && onToggleSideChat && (
                      <Tooltip
                        content={
                          isSideChatOpen
                            ? tChat('sideChat.closeTooltip', { defaultValue: 'Close and delete side chat' })
                            : tChat('sideChat.openTooltip', { defaultValue: 'Open Side Chat (isolated multi-turn thread)' })
                        }
                        position="bottom"
                      >
                        <Pill
                          isActive={isSideChatOpen}
                          onClick={onToggleSideChat}
                          aria-pressed={isSideChatOpen}
                          aria-label={tChat('sideChat.headerButton', { defaultValue: 'Side Chat' })}
                          className="h-8 px-2.5 py-[5px]"
                        >
                          <MessageSquareText className="h-3.5 w-3.5 shrink-0" aria-hidden />
                          <span className="hidden lg:inline">
                            {tChat('sideChat.headerButton', { defaultValue: 'Side Chat' })}
                          </span>
                        </Pill>
                      </Tooltip>
                    )}
                    <DeliveryMapTab
                      sessionId={selectedSession.id}
                      state={pullRequests}
                      isActive={activeTab === 'delivery'}
                      onSelect={() => setActiveTab('delivery')}
                      onKeyDown={onTabKeyDown}
                    />
                    <BackgroundWorkMenu
                      sessionId={selectedSession.id}
                      projectSessions={selectedProject.sessions}
                      drives={pullRequests.drives}
                      onOpenSession={onOpenSession}
                      onShowChat={showChat}
                    />
                  </>
                ) : undefined}
              />
            </div>
            {canScrollRight && (
              <div className="pointer-events-none absolute inset-y-0 right-0 z-10 w-12 bg-gradient-to-l from-background via-background/90 to-transparent" />
            )}

            {canScrollLeft && (
              <button
                type="button"
                onClick={() => scrollTabs(-1)}
                aria-label={t('navigation.scrollTabsLeft', { defaultValue: 'Scroll tabs left' })}
                className="absolute left-1 top-1/2 z-20 hidden h-7 w-7 -translate-y-1/2 items-center justify-center rounded-md border border-border/70 bg-background/95 text-muted-foreground shadow-sm outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/60 sm:flex"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
            )}
            {canScrollRight && (
              <button
                type="button"
                onClick={() => scrollTabs(1)}
                aria-label={t('navigation.scrollTabsRight', { defaultValue: 'Scroll tabs right' })}
                className="absolute right-1 top-1/2 z-20 hidden h-7 w-7 -translate-y-1/2 items-center justify-center rounded-md border border-border/70 bg-background/95 text-muted-foreground shadow-sm outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/60 sm:flex"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>
      </div>
    </header>
  );
}

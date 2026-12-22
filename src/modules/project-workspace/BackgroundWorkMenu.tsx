import {
  CheckCircle2,
  ChevronDown,
  CircleDashed,
  Clock,
  Eye,
  GitPullRequest,
  Layers,
  LocateFixed,
  MinusCircle,
  Square,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { useBackgroundTaskStops, useSessionBackgroundWork, type BackgroundWorkItem } from '@/modules/chat';
import { isDriveActive } from '@/modules/delivery-map';
import { useChildSessions } from '@/modules/project-workspace/hooks/useChildSessions';
import { useLayerContainer, useWorkspaceVisible } from '@/shared/context/WorkspaceHostContext';
import { useProcessingSessions } from '@/shared/context/SessionProtectionContext';
import type { ChildSessionSummary, PrAutoDriveState, ProjectSession, SessionActivity } from '@/shared/types';
import { LLMProviderLogo, Tooltip } from '@/shared/ui';
import { cn } from '@/shared/utils';

type BackgroundWorkMenuProps = {
  sessionId: string;
  /** The project's loaded sessions, for a node too old to list a session's children itself. */
  projectSessions: ProjectSession[] | undefined;
  /** The session's PR drives, as WorkspaceMain loaded them for the delivery map. */
  drives: PrAutoDriveState[];
  /** Opens a child session or a drive's worker. */
  onOpenSession?: (sessionId: string) => void;
  /** Brings the chat into view: a task's card and the transcript viewer live there. */
  onShowChat: () => void;
};

type PopoverCoords = { top: number; right: number };

const pulse = <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-purple-500 dark:bg-purple-400" aria-hidden="true" />;

/** When a child was last active: the time today, the date before that. */
function formatActivityTime(iso: string | null): string {
  if (!iso) return '';
  // SQLite timestamps come without a zone and are UTC.
  const date = new Date(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(iso) ? `${iso.replace(' ', 'T')}Z` : iso);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  return date.toDateString() === now.toDateString()
    ? date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

function SectionHeading({ children, count }: { children: ReactNode; count?: number }) {
  return (
    <div className="flex items-center gap-1.5 px-3 pb-1 pt-2.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
      <span>{children}</span>
      {count !== undefined && count > 0 && (
        <span className="rounded-full bg-muted px-1.5 text-[10px] font-medium tabular-nums">{count}</span>
      )}
    </div>
  );
}

function IconButton({ label, onClick, disabled, danger, children }: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  danger?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
      className={cn(
        'flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground/70 outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-primary/60 disabled:opacity-40',
        danger ? 'hover:text-destructive' : 'hover:text-foreground',
      )}
    >
      {children}
    </button>
  );
}

/**
 * Rendered by WorkspaceHeader in the chat group of the tab bar: everything the
 * open session has going on in the background in one list — the agents,
 * workflows and commands it launched (running, then the latest finished), the
 * tasks it scheduled, the sessions started under it and its PR drives. Each
 * opens what it is: an agent's transcript, a command's output, a session.
 */
export default function BackgroundWorkMenu({
  sessionId,
  projectSessions,
  drives,
  onOpenSession,
  onShowChat,
}: BackgroundWorkMenuProps) {
  const { t } = useTranslation();
  const layerContainer = useLayerContainer();
  const isWorkspaceVisible = useWorkspaceVisible();
  const work = useSessionBackgroundWork(sessionId);
  const stops = useBackgroundTaskStops(sessionId);
  const children = useChildSessions(sessionId, projectSessions);
  const activity = useProcessingSessions();
  const [coords, setCoords] = useState<{ sessionId: string; value: PopoverCoords } | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const popoverId = useId();

  const isOpen = coords?.sessionId === sessionId;
  const running = work?.running ?? [];
  const finished = work?.finished ?? [];
  const scheduled = activity.get(sessionId)?.scheduled ?? [];
  const activeDrives = useMemo(() => drives.filter(isDriveActive), [drives]);
  const childActivity = (child: ChildSessionSummary): SessionActivity | undefined => activity.get(child.sessionId);
  const busyChildren = children.filter((child) => childActivity(child));
  const runningCount = running.length + busyChildren.length;
  const hasAnything = running.length + finished.length + scheduled.length + children.length + activeDrives.length > 0;

  const measure = useCallback((): PopoverCoords | null => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return null;
    return { top: Math.round(rect.bottom + 6), right: Math.max(8, Math.round(window.innerWidth - rect.right)) };
  }, []);

  const close = useCallback((restoreFocus = false) => {
    setCoords(null);
    if (restoreFocus) {
      triggerRef.current?.focus();
    }
  }, []);

  useEffect(() => {
    if (!isOpen || !isWorkspaceVisible) return undefined;
    const handleMouseDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!triggerRef.current?.contains(target) && !popoverRef.current?.contains(target)) {
        close(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        close(true);
      }
    };
    const handleResize = () => {
      const next = measure();
      if (next) setCoords({ sessionId, value: next });
    };
    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('keydown', handleKeyDown);
    window.addEventListener('resize', handleResize);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('resize', handleResize);
    };
  }, [close, isOpen, isWorkspaceVisible, measure, sessionId]);

  const toggle = () => {
    if (isOpen) {
      close(false);
      return;
    }
    const next = measure();
    if (next) setCoords({ sessionId, value: next });
  };

  // A task's card and the viewer are in the chat, which another tab hides.
  const inChat = (action: () => void) => () => {
    close(false);
    onShowChat();
    action();
  };

  const openSession = onOpenSession
    ? (targetSessionId: string) => () => {
      close(false);
      onOpenSession(targetSessionId);
    }
    : null;

  const renderTask = (item: BackgroundWorkItem, isRunning: boolean) => {
    const primary = item.view ?? item.open;
    const isStopping = Boolean(item.taskId && stops.stopping.has(item.taskId));
    const statusIcon = isRunning
      ? pulse
      : item.status === 'completed'
        ? <CheckCircle2 className="h-3 w-3 shrink-0 text-emerald-500" aria-hidden="true" />
        : item.status === 'failed'
          ? <XCircle className="h-3 w-3 shrink-0 text-destructive" aria-hidden="true" />
          : item.status === 'stopped'
            ? <MinusCircle className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
            : <CircleDashed className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />;
    const statusLabel = isRunning
      ? t('subagent.status.running', 'Running')
      : item.status
        ? t(`subagent.status.${item.status}`)
        : t('backgroundWork.ended', 'Ended');
    const text = (
      <>
        <span className="flex min-w-0 items-center gap-1.5">
          {statusIcon}
          <span className="shrink-0 font-medium text-foreground">{item.kind}</span>
          {item.name && <span className="min-w-0 truncate text-muted-foreground">{item.name}</span>}
        </span>
        <span className="block truncate pl-[18px] text-[11px] text-muted-foreground/80">
          {[statusLabel, item.progress, item.nested ? t('workflow.taskOfAgent', 'Launched by one of this session\'s agents') : ''].filter(Boolean).join(' · ')}
        </span>
      </>
    );
    return (
      <li key={item.key} className="flex items-center gap-1 px-1.5">
        {primary ? (
          <button
            type="button"
            onClick={inChat(primary)}
            title={item.view ? `${item.title} · ${t('workflow.openTaskViewer', 'Click to see what it is doing')}` : item.title}
            className="min-w-0 flex-1 rounded-md px-1.5 py-1.5 text-left text-xs outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-primary/60"
          >
            {text}
          </button>
        ) : (
          <div title={item.title} className="min-w-0 flex-1 px-1.5 py-1.5 text-xs">{text}</div>
        )}
        {item.view && (
          <IconButton label={t('backgroundWork.view', 'See what it did')} onClick={inChat(item.view)}>
            <Eye className="h-3.5 w-3.5" />
          </IconButton>
        )}
        {item.open && (
          <IconButton label={t('workflow.revealTask', 'Show in conversation')} onClick={inChat(item.open)}>
            <LocateFixed className="h-3.5 w-3.5" />
          </IconButton>
        )}
        {isRunning && item.canStop && item.taskId && work?.stop && (
          <IconButton
            label={isStopping ? t('workflow.stoppingTask', 'Stopping…') : t('workflow.stopTask', 'Stop')}
            onClick={() => work.stop?.(item.taskId!)}
            disabled={isStopping}
            danger
          >
            <Square className="h-3 w-3" />
          </IconButton>
        )}
      </li>
    );
  };

  const renderChild = (child: ChildSessionSummary) => {
    const state = childActivity(child);
    const stateLabel = !state
      ? t('backgroundWork.sessionState.idle', 'Idle')
      : state.waitingForUser
        ? t('backgroundWork.sessionState.waiting', 'Waiting for you')
        : state.background
          ? t('backgroundWork.sessionState.background', 'Background work')
          : t('backgroundWork.sessionState.running', 'Running');
    const title = child.summary || t('backgroundWork.untitledSession', 'Untitled session');
    const body = (
      <>
        <span className="flex min-w-0 items-center gap-1.5">
          <LLMProviderLogo provider={child.provider} className="h-3.5 w-3.5 shrink-0" />
          <span className="min-w-0 truncate font-medium text-foreground">{title}</span>
        </span>
        <span className="flex items-center gap-1.5 pl-5 text-[11px] text-muted-foreground/80">
          {state && pulse}
          <span>{[stateLabel, formatActivityTime(child.lastActivity)].filter(Boolean).join(' · ')}</span>
        </span>
      </>
    );
    return (
      <li key={child.sessionId} className="px-1.5">
        {openSession ? (
          <button
            type="button"
            onClick={openSession(child.sessionId)}
            title={t('backgroundWork.openSession', 'Open this session')}
            className="w-full min-w-0 rounded-md px-1.5 py-1.5 text-left text-xs outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-primary/60"
          >
            {body}
          </button>
        ) : (
          <div className="px-1.5 py-1.5 text-xs">{body}</div>
        )}
      </li>
    );
  };

  const driveStatusLabel = (drive: PrAutoDriveState): string => {
    if (drive.deploy?.status === 'tracking') {
      return t('sessionPullRequests.deploy.status.tracking', 'Following the rollout');
    }
    switch (drive.status) {
      case 'driving': return t('sessionPullRequests.autoDrive.status.driving', 'Fixing PR…');
      case 'waiting_approval': return t('sessionPullRequests.autoDrive.status.waitingApproval', 'Waiting approval');
      default: return t('sessionPullRequests.autoDrive.status.watching', 'Watching');
    }
  };

  const renderDrive = (drive: PrAutoDriveState) => {
    const detail = drive.deploy?.status === 'tracking'
      ? drive.deploy.report?.summary
      : drive.lastError || drive.lastSummary?.detail;
    // With no worker at work, the node itself checks the PR: nothing runs until there is something to fix.
    const serverOnly = !drive.workerBusy && drive.status !== 'driving' && drive.deploy?.status !== 'tracking';
    return (
      <li key={drive.id} className="px-1.5">
        <div className="rounded-md px-1.5 py-1.5 text-xs">
          <span className="flex min-w-0 items-center gap-1.5">
            {drive.workerBusy || drive.status === 'driving' ? pulse : <GitPullRequest className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />}
            <span className="shrink-0 font-medium text-foreground">#{drive.prNumber}</span>
            <span className="min-w-0 truncate text-muted-foreground">{drive.title}</span>
          </span>
          <span className="block truncate pl-[18px] text-[11px] text-muted-foreground/80" title={detail ?? undefined}>
            {[driveStatusLabel(drive), detail].filter(Boolean).join(' · ')}
          </span>
          {serverOnly && (
            <span className="block pl-[18px] text-[11px] text-muted-foreground/70">
              {t('backgroundWork.driveServerOnly', 'The node is checking the PR; an agent starts once there is something to fix.')}
            </span>
          )}
          {drive.workerSessionId && openSession && (
            <button
              type="button"
              onClick={openSession(drive.workerSessionId)}
              className="ml-[18px] mt-1 inline-flex items-center gap-1 rounded px-1 py-0.5 text-[11px] font-medium text-primary outline-none hover:bg-primary/10 focus-visible:ring-2 focus-visible:ring-primary/60"
            >
              {t('sessionPullRequests.autoDrive.openWorker', 'Open background session')}
            </button>
          )}
        </div>
      </li>
    );
  };

  const triggerLabel = runningCount > 0
    ? t('backgroundWork.triggerRunning', { count: runningCount, defaultValue_one: '{{count}} running in the background', defaultValue_other: '{{count}} running in the background' })
    : t('backgroundWork.title', 'Background work');

  const popover = isOpen && coords
    ? createPortal(
      <div
        ref={popoverRef}
        id={popoverId}
        role="region"
        aria-label={t('backgroundWork.title', 'Background work')}
        style={{ top: `${coords.value.top}px`, right: `${coords.value.right}px` }}
        className="fixed z-50 w-80 max-w-[calc(100vw-1rem)] overflow-hidden rounded-xl border border-border/80 bg-popover text-popover-foreground shadow-lg sm:w-96"
      >
        <div className="flex items-center gap-1.5 border-b border-border/60 px-3 py-2 text-xs font-semibold text-foreground">
          <Layers className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
          <span>{t('backgroundWork.title', 'Background work')}</span>
        </div>
        {!hasAnything ? (
          <div className="px-4 py-6 text-center">
            <Layers className="mx-auto h-6 w-6 text-muted-foreground/50" aria-hidden="true" />
            <p className="mt-2 text-xs font-medium text-foreground">{t('backgroundWork.empty', 'Nothing in the background')}</p>
            <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
              {t('backgroundWork.emptyHint', 'Subagents, background commands, scheduled tasks, sessions started from this one and PR drives show up here.')}
            </p>
          </div>
        ) : (
          <div className="max-h-[min(32rem,70vh)] overflow-y-auto pb-1.5">
            {(running.length > 0 || scheduled.length > 0) && (
              <section>
                <SectionHeading count={running.length}>{t('backgroundWork.running', 'Running now')}</SectionHeading>
                <ul>
                  {running.map((item) => renderTask(item, true))}
                  {scheduled.map((task) => (
                    <li key={task.id} className="px-3 py-1.5 text-xs" title={task.prompt}>
                      <span className="flex min-w-0 items-center gap-1.5">
                        <Clock className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                        <span className="shrink-0 font-medium text-foreground">{t('backgroundWork.scheduled', 'Scheduled')}</span>
                        <span className="min-w-0 truncate text-muted-foreground">{task.prompt}</span>
                      </span>
                      <span className="block truncate pl-[18px] font-mono text-[11px] text-muted-foreground/80">
                        {task.schedule}{task.recurring ? '' : ` · ${t('backgroundWork.once', 'once')}`}
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            )}
            {children.length > 0 && (
              <section>
                <SectionHeading count={children.length}>{t('backgroundWork.childSessions', 'Background sessions')}</SectionHeading>
                <ul>{children.map(renderChild)}</ul>
              </section>
            )}
            {activeDrives.length > 0 && (
              <section>
                <SectionHeading count={activeDrives.length}>{t('backgroundWork.drives', 'PR drives')}</SectionHeading>
                <ul>{activeDrives.map(renderDrive)}</ul>
              </section>
            )}
            {finished.length > 0 && (
              <section>
                <SectionHeading>{t('backgroundWork.finished', 'Recently finished')}</SectionHeading>
                <ul>{finished.map((item) => renderTask(item, false))}</ul>
              </section>
            )}
          </div>
        )}
      </div>,
      layerContainer,
    )
    : null;

  return (
    <>
      <Tooltip content={isOpen ? undefined : triggerLabel} position="bottom">
        <button
          ref={triggerRef}
          type="button"
          onClick={toggle}
          aria-label={triggerLabel}
          aria-expanded={isOpen}
          aria-haspopup="true"
          aria-controls={isOpen ? popoverId : undefined}
          className={cn(
            'inline-flex h-8 shrink-0 touch-manipulation items-center gap-1.5 rounded-md px-2.5 py-[5px] text-sm font-medium outline-none transition-all duration-150 focus-visible:ring-2 focus-visible:ring-primary/60',
            isOpen
              ? 'bg-background text-foreground shadow-sm ring-1 ring-border/50'
              : runningCount > 0
                ? 'text-purple-600 hover:bg-background/50 dark:text-purple-300'
                : 'text-muted-foreground hover:bg-background/50 hover:text-foreground active:bg-background/70',
          )}
        >
          <Layers className="h-3.5 w-3.5 shrink-0" strokeWidth={runningCount > 0 || isOpen ? 2.1 : 1.8} />
          <span className="hidden lg:inline">{t('backgroundWork.button', 'Background')}</span>
          {runningCount > 0 && (
            <span className="inline-flex min-w-[18px] items-center justify-center gap-1 rounded-full bg-purple-500/15 px-1.5 py-0.5 text-[11px] font-semibold tabular-nums leading-none text-purple-700 dark:text-purple-300">
              {runningCount}
            </span>
          )}
          <ChevronDown className={cn('h-3 w-3 shrink-0 opacity-70 transition-transform duration-150', isOpen && 'rotate-180')} />
        </button>
      </Tooltip>
      {popover}
    </>
  );
}

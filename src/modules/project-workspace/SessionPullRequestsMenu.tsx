import {
  AlertCircle,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronDown,
  CircleDashed,
  Clock,
  Copy,
  ExternalLink,
  GitMerge,
  GitPullRequest,
  Hourglass,
  Link2,
  Loader2,
  MessageSquare,
  MinusCircle,
  Play,
  RefreshCw,
  Rocket,
  Send,
  Square,
  Unlink,
  Users,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import {
  ACTIVE_DRIVE_STATUSES,
  isDriveActive as driveHasWork,
  splitPullRequestLinks,
  usePrReviewChat,
  useSessionPullRequests,
} from '@/modules/project-workspace/hooks/useSessionPullRequests';
import type {
  PrAutoDriveState,
  PrDeployStage,
  PrDeployState,
  PrReviewChat,
  PullRequestLiveStatus,
  PullRequestPlatform,
  SessionPullRequest,
} from '@/shared/types';
import { Tooltip } from '@/shared/ui';
import { cn } from '@/shared/utils';

type SessionPullRequestsMenuProps = {
  sessionId: string;
  /** Opens a drive's background worker session, so its full work can be followed. */
  onOpenSession?: (sessionId: string) => void;
};

/** The session's PRs and drives, as useSessionPullRequests loads them. */
export type SessionPullRequestsState = ReturnType<typeof useSessionPullRequests>;

type PopoverCoords = {
  top: number;
  left: number;
  width: number;
  maxHeight: number;
};

type OpenMenuState = {
  sessionId: string;
  coords: PopoverCoords;
};

const VIEWPORT_MARGIN = 8;
const POPOVER_MAX_WIDTH = 416;

function PlatformIcon({ platform }: { platform: PullRequestPlatform }) {
  if (platform === 'github') {
    return (
      <svg viewBox="0 0 16 16" className="h-3 w-3 shrink-0 fill-current" aria-hidden="true">
        <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 16 16" className="h-3 w-3 shrink-0 fill-current" aria-hidden="true">
      <path d="M15 3.622v8.512L11.5 15l-5.425-1.975v1.958L3.004 10.97l8.951.7V4.005L15 3.622zm-2.984.428L6.994 1v2.001L2.382 4.356 1 6.13v4.029l1.978.873V5.869l9.038-1.818z" />
    </svg>
  );
}

function formatCreatedTime(iso?: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
  if (sameDay) {
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  return date.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

function normalizeDriveKey(url: string): string {
  return url.trim().toLowerCase().replace(/\/+$/, '');
}

/** Lists GitHub and Azure DevOps PRs created by one session and drives them to merge, loading them itself. */
export default function SessionPullRequestsMenu(props: SessionPullRequestsMenuProps) {
  const state = useSessionPullRequests(props.sessionId);
  return <SessionPullRequestsMenuView {...props} state={state} />;
}

/**
 * Rendered by WorkspaceHeader in the chat group of the tab bar, with the PR
 * list it loaded once and also hands to the background-work menu.
 */
export function SessionPullRequestsMenuView({
  sessionId,
  onOpenSession,
  state,
}: SessionPullRequestsMenuProps & { state: SessionPullRequestsState }) {
  const { t } = useTranslation();
  const {
    pullRequests,
    drives,
    canTrackDeployment,
    loading,
    statusLoading,
    error,
    busyPrUrl,
    actionError,
    refresh,
    startAutoDrive,
    stopAutoDrive,
    checkAutoDriveNow,
    canLinkPullRequests,
    canRequestReview,
    setReviewRequest,
    linkPullRequests,
    unlinkPullRequest,
  } = state;
  // Tracks which session has the PR popover open along with its anchored viewport coordinates; keying by sessionId automatically closes it on session switches.
  const [openMenu, setOpenMenu] = useState<OpenMenuState | null>(null);
  // Tracks which PR URL was just copied so its row can show brief checkmark confirmation feedback.
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);

  // The links typed into the "link a PR" box, and the inputs the node said were not PR links.
  const [linkInput, setLinkInput] = useState('');
  const [linkBusy, setLinkBusy] = useState(false);
  const [invalidLinks, setInvalidLinks] = useState<string[]>([]);
  // Editing the Teams review chat: the name typed, and the chats to choose from when several share it.
  const [chatEditing, setChatEditing] = useState(false);
  const [chatInput, setChatInput] = useState('');
  const [chatCandidates, setChatCandidates] = useState<PrReviewChat[]>([]);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const popoverId = useId();

  const isOpen = openMenu?.sessionId === sessionId;
  const coords = isOpen ? openMenu.coords : null;
  const reviewChat = usePrReviewChat(isOpen && canRequestReview);

  const drivesByKey = useMemo(() => {
    const map = new Map<string, PrAutoDriveState>();
    for (const drive of drives) {
      map.set(normalizeDriveKey(drive.prUrl), drive);
    }
    return map;
  }, [drives]);

  const activeDriveCount = useMemo(
    () => drives.filter(driveHasWork).length,
    [drives],
  );

  const isDrivingNow = useMemo(
    () => drives.some((drive) => drive.status === 'driving' || drive.workerBusy),
    [drives],
  );

  const measureCoords = useCallback((): PopoverCoords | null => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return null;
    // The PR button sits mid-toolbar, so right alignment alone can push the menu off screen.
    const width = Math.max(0, Math.min(POPOVER_MAX_WIDTH, window.innerWidth - 2 * VIEWPORT_MARGIN));
    const right = Math.min(Math.round(rect.right), window.innerWidth - VIEWPORT_MARGIN);
    const top = Math.round(rect.bottom + 6);
    return {
      top,
      left: Math.max(VIEWPORT_MARGIN, right - width),
      width,
      maxHeight: Math.max(0, window.innerHeight - top - VIEWPORT_MARGIN),
    };
  }, []);

  const closeMenu = useCallback((restoreFocus = false) => {
    setOpenMenu(null);
    if (restoreFocus) {
      triggerRef.current?.focus();
    }
  }, []);

  useEffect(() => () => {
    clearTimeout(copyTimerRef.current);
  }, []);

  useEffect(() => {
    if (!isOpen) return;

    const handleMouseDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!triggerRef.current?.contains(target) && !popoverRef.current?.contains(target)) {
        closeMenu(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeMenu(true);
      }
    };
    const handleResize = () => {
      const next = measureCoords();
      if (next) {
        setOpenMenu({ sessionId, coords: next });
      }
    };

    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('keydown', handleKeyDown);
    window.addEventListener('resize', handleResize);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('resize', handleResize);
    };
  }, [isOpen, sessionId, measureCoords, closeMenu]);

  const handleToggle = () => {
    if (isOpen) {
      closeMenu(false);
      return;
    }
    const nextCoords = measureCoords();
    if (!nextCoords) return;
    setOpenMenu({ sessionId, coords: nextCoords });
    refresh({ includeStatus: true });
  };

  const handleCopyUrl = async (url: string) => {
    try {
      await navigator.clipboard?.writeText(url);
      setCopiedUrl(url);
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        setCopiedUrl((current) => (current === url ? null : current));
      }, 1500);
    } catch {
      // Clipboard may be unavailable in non-secure contexts; ignore silently.
    }
  };

  const renderDriveStatusBadge = (drive: PrAutoDriveState) => {
    switch (drive.status) {
      case 'driving':
        return (
          <span className="inline-flex items-center gap-1 rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium leading-none text-primary">
            <Loader2 className="h-2.5 w-2.5 animate-spin" aria-hidden="true" />
            <span>{t('sessionPullRequests.autoDrive.status.driving', { defaultValue: 'Fixing PR…' })}</span>
          </span>
        );
      case 'watching':
        return (
          <span className="inline-flex items-center gap-1 rounded bg-sky-500/15 px-1.5 py-0.5 text-[10px] font-medium leading-none text-sky-700 dark:text-sky-300">
            <Clock className="h-2.5 w-2.5" aria-hidden="true" />
            <span>{t('sessionPullRequests.autoDrive.status.watching', { defaultValue: 'Watching' })}</span>
          </span>
        );
      case 'waiting_approval':
        return (
          <span className="inline-flex items-center gap-1 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium leading-none text-amber-700 dark:text-amber-300">
            <Clock className="h-2.5 w-2.5" aria-hidden="true" />
            <span>{t('sessionPullRequests.autoDrive.status.waitingApproval', { defaultValue: 'Waiting approval' })}</span>
          </span>
        );
      case 'merged':
        return (
          <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium leading-none text-emerald-700 dark:text-emerald-300">
            <GitMerge className="h-2.5 w-2.5" aria-hidden="true" />
            <span>{t('sessionPullRequests.autoDrive.status.merged', { defaultValue: 'Landed' })}</span>
          </span>
        );
      case 'closed':
        return (
          <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground">
            <span>{t('sessionPullRequests.autoDrive.status.closed', { defaultValue: 'Closed' })}</span>
          </span>
        );
      case 'error':
        return (
          <span className="inline-flex items-center gap-1 rounded bg-destructive/15 px-1.5 py-0.5 text-[10px] font-medium leading-none text-destructive">
            <AlertCircle className="h-2.5 w-2.5" aria-hidden="true" />
            <span>{t('sessionPullRequests.autoDrive.status.error', { defaultValue: 'Needs attention' })}</span>
          </span>
        );
      case 'stopped':
      default:
        return (
          <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground">
            <span>{t('sessionPullRequests.autoDrive.status.stopped', { defaultValue: 'Stopped' })}</span>
          </span>
        );
    }
  };

  const renderPrStatusBadge = (
    platform: PullRequestPlatform,
    status: PullRequestLiveStatus | null,
    isDraft: boolean,
  ) => {
    const state = status?.state ?? null;
    if (state === 'merged') {
      return (
        <span className="inline-flex items-center gap-1 rounded bg-violet-500/15 px-1.5 py-0.5 text-[10px] font-medium leading-none text-violet-700 dark:text-violet-300">
          <GitMerge className="h-2.5 w-2.5" aria-hidden="true" />
          <span>
            {platform === 'ado'
              ? t('sessionPullRequests.status.completed', { defaultValue: 'Completed' })
              : t('sessionPullRequests.status.merged', { defaultValue: 'Merged' })}
          </span>
        </span>
      );
    }
    if (state === 'closed') {
      return (
        <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground">
          <XCircle className="h-2.5 w-2.5" aria-hidden="true" />
          <span>
            {platform === 'ado'
              ? t('sessionPullRequests.status.abandoned', { defaultValue: 'Abandoned' })
              : t('sessionPullRequests.status.closed', { defaultValue: 'Closed' })}
          </span>
        </span>
      );
    }
    if (isDraft) {
      return (
        <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium leading-none text-amber-700 dark:text-amber-300">
          {t('sessionPullRequests.draft', { defaultValue: 'Draft' })}
        </span>
      );
    }
    if (state === 'open') {
      return (
        <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium leading-none text-emerald-700 dark:text-emerald-300">
          <span>
            {platform === 'ado'
              ? t('sessionPullRequests.status.active', { defaultValue: 'Active' })
              : t('sessionPullRequests.status.open', { defaultValue: 'Open' })}
          </span>
        </span>
      );
    }
    return null;
  };

  const renderDeployStatusBadge = (deploy: PrDeployState) => {
    const label = t(`sessionPullRequests.deploy.status.${deploy.status === 'needs_human' ? 'needsHuman' : deploy.status}`, {
      defaultValue: {
        tracking: 'Following rollout',
        succeeded: 'Rolled out',
        failed: 'Rollout failed',
        needs_human: 'Needs you',
        stopped: 'Paused',
        error: 'Needs attention',
      }[deploy.status],
    });
    const tone = deploy.status === 'tracking'
      ? 'bg-primary/15 text-primary'
      : deploy.status === 'succeeded'
        ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
        : deploy.status === 'stopped'
          ? 'bg-muted text-muted-foreground'
          : deploy.status === 'needs_human'
            ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
            : 'bg-destructive/15 text-destructive';
    return (
      <span className={cn('inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium leading-none', tone)}>
        {deploy.status === 'tracking' && <Rocket className="h-2.5 w-2.5" aria-hidden="true" />}
        <span>{label}</span>
      </span>
    );
  };

  const renderStageIcon = (stage: PrDeployStage) => {
    switch (stage.state) {
      case 'succeeded':
        return <CheckCircle2 className="h-3 w-3 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />;
      case 'deployed':
        return <CheckCircle2 className="h-3 w-3 shrink-0 text-sky-600 dark:text-sky-400" aria-hidden="true" />;
      case 'in_progress':
        return <Loader2 className="h-3 w-3 shrink-0 animate-spin text-primary" aria-hidden="true" />;
      case 'blocked':
        return <Hourglass className="h-3 w-3 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />;
      case 'failed':
        return <XCircle className="h-3 w-3 shrink-0 text-destructive" aria-hidden="true" />;
      case 'skipped':
        return <MinusCircle className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />;
      case 'pending':
      default:
        return <CircleDashed className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />;
    }
  };

  const renderDeployPanel = (deploy: PrDeployState) => {
    const stages = deploy.report?.stages ?? [];
    const nextCheck = deploy.status === 'tracking' ? formatCreatedTime(deploy.nextCheckAt) : '';
    const until = deploy.status === 'tracking' ? formatCreatedTime(deploy.endsAt) : '';
    const schedule = [
      nextCheck ? t('sessionPullRequests.deploy.nextCheck', { time: nextCheck, defaultValue: `Next check ${nextCheck}` }) : '',
      until ? t('sessionPullRequests.deploy.until', { time: until, defaultValue: `until ${until}` }) : '',
    ].filter(Boolean).join(' · ');
    return (
      <div className="rounded-md border border-border/60 bg-muted/30 px-2 py-1.5">
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          <Rocket className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
          <span className="font-medium text-foreground">{t('sessionPullRequests.deploy.title', { defaultValue: 'Rollout' })}</span>
          {renderDeployStatusBadge(deploy)}
          {schedule && <span className="ml-auto text-muted-foreground">{schedule}</span>}
        </div>
        {deploy.report?.summary && (
          <p className="mt-1 line-clamp-2 text-[11px] leading-snug text-muted-foreground">{deploy.report.summary}</p>
        )}
        {stages.length > 0 ? (
          <ol className="mt-1 space-y-0.5" aria-label={t('sessionPullRequests.deploy.stages', { defaultValue: 'Deployment rings' })}>
            {stages.map((stage, index) => (
              <li key={`${stage.name}-${index}`} className="text-[11px]">
                <div className="flex items-center gap-1.5">
                  {renderStageIcon(stage)}
                  <span className="font-medium text-foreground">{stage.name}</span>
                  <span className="text-muted-foreground">
                    {t(`sessionPullRequests.deploy.stage.${stage.state}`, { defaultValue: stage.state.replace('_', ' ') })}
                  </span>
                  {stage.e2e && stage.e2e !== 'n/a' && (
                    <span
                      className={cn(
                        'rounded px-1 py-px text-[10px] font-medium leading-none',
                        stage.e2e === 'passed'
                          ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                          : stage.e2e === 'failed'
                            ? 'bg-destructive/15 text-destructive'
                            : 'bg-muted text-muted-foreground',
                      )}
                    >
                      {t(`sessionPullRequests.deploy.e2e.${stage.e2e}`, { defaultValue: `E2E ${stage.e2e}` })}
                    </span>
                  )}
                  {stage.url && (
                    <a
                      href={stage.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label={t('sessionPullRequests.deploy.openStage', { name: stage.name, defaultValue: `Open ${stage.name}` })}
                      className="ml-auto text-muted-foreground hover:text-foreground"
                    >
                      <ExternalLink className="h-3 w-3" aria-hidden="true" />
                    </a>
                  )}
                </div>
                {stage.detail && (
                  <p className="ml-[18px] line-clamp-1 text-[10px] text-muted-foreground" title={stage.detail}>{stage.detail}</p>
                )}
              </li>
            ))}
          </ol>
        ) : deploy.status === 'tracking' ? (
          <p className="mt-1 text-[11px] text-muted-foreground">
            {t('sessionPullRequests.deploy.firstCheck', { defaultValue: 'The background worker is mapping how this repository deploys…' })}
          </p>
        ) : null}
      </div>
    );
  };

  const handleLinkSubmit = async (event: { preventDefault: () => void }) => {
    event.preventDefault();
    const urls = splitPullRequestLinks(linkInput);
    if (urls.length === 0 || linkBusy) return;
    setLinkBusy(true);
    setInvalidLinks([]);
    const result = await linkPullRequests(urls);
    setLinkBusy(false);
    if (result) {
      setLinkInput('');
      setInvalidLinks(result.invalid);
    }
  };

  const handleChatSubmit = async (event: React.FormEvent, chatId?: string) => {
    event.preventDefault();
    const topic = chatInput.trim();
    if (!topic) return;
    const candidates = await reviewChat.save(topic, chatId);
    if (candidates && candidates.length > 1) {
      setChatCandidates(candidates);
      return;
    }
    if (candidates) {
      setChatCandidates([]);
      setChatEditing(false);
    }
  };

  const renderReviewRequest = (drive: PrAutoDriveState, prUrl: string, isBusy: boolean) => {
    if (!canRequestReview) return null;
    const request = drive.reviewRequest;
    const topic = request?.chatTopic || reviewChat.chat?.topic || '';
    const lineClass = 'flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] leading-snug';
    const linkButtonClass = 'font-medium text-primary hover:underline disabled:opacity-50';
    if (request?.state === 'sent' || request?.state === 'already_posted') {
      const time = formatCreatedTime(request.at);
      return (
        <p className={cn(lineClass, 'text-muted-foreground')}>
          <Send className="h-3 w-3 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
          <span>
            {request.state === 'already_posted'
              ? t('sessionPullRequests.review.alreadyPosted', { topic, defaultValue: `Already in Teams "${topic}"; not posted again` })
              : request.again
                ? t('sessionPullRequests.review.sentAgain', { topic, defaultValue: `New commits: review requested again in Teams "${topic}"` })
                : t('sessionPullRequests.review.sent', { topic, defaultValue: `Review requested in Teams "${topic}"` })}
            {time ? ` · ${time}` : ''}
          </span>
          {request.messageUrl && (
            <a href={request.messageUrl} target="_blank" rel="noopener noreferrer" className={linkButtonClass}>
              {t('sessionPullRequests.review.openMessage', { defaultValue: 'Open message' })}
            </a>
          )}
        </p>
      );
    }
    if (!ACTIVE_DRIVE_STATUSES.has(drive.status)) return null;
    // Without a chat nobody is asked; say so where the request would show.
    if (!reviewChat.chat) {
      if (!reviewChat.loaded || !reviewChat.available || !drive.config.requestReview) return null;
      return (
        <p className={cn(lineClass, 'text-muted-foreground')}>
          <Users className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span>{t('sessionPullRequests.review.noChat', { defaultValue: 'No Teams review chat is set on this machine, so nobody is asked to review.' })}</span>
          <button
            type="button"
            onClick={() => {
              setChatEditing(true);
              setChatInput('');
              setChatCandidates([]);
            }}
            className={linkButtonClass}
          >
            {t('sessionPullRequests.review.setChat', { defaultValue: 'Set it' })}
          </button>
        </p>
      );
    }
    if (request?.state === 'failed') {
      const exhausted = (request.attempts ?? 1) >= 3;
      return (
        <p className={cn(lineClass, 'text-destructive')}>
          <span className="line-clamp-2">
            {t('sessionPullRequests.review.failed', { error: request.error ?? '', defaultValue: `Teams review request failed: ${request.error ?? ''}` })}
            {exhausted ? '' : ` ${t('sessionPullRequests.review.retrying', { defaultValue: '(retrying shortly)' })}`}
          </span>
          {exhausted && (
            <button type="button" disabled={isBusy} onClick={() => { void setReviewRequest(prUrl, true); }} className={linkButtonClass}>
              {t('buttons.retry', { defaultValue: 'Retry' })}
            </button>
          )}
        </p>
      );
    }
    return drive.config.requestReview ? (
      <p className={cn(lineClass, 'text-muted-foreground')}>
        <Users className="h-3 w-3 shrink-0" aria-hidden="true" />
        <span>{t('sessionPullRequests.review.pending', { topic, defaultValue: `Once CI passes and it needs approval, ask for review in Teams "${topic}" (again after new commits)` })}</span>
        <button type="button" disabled={isBusy} onClick={() => { void setReviewRequest(prUrl, false); }} className={linkButtonClass}>
          {t('sessionPullRequests.review.skip', { defaultValue: "Don't post" })}
        </button>
      </p>
    ) : (
      <p className={cn(lineClass, 'text-muted-foreground')}>
        <Users className="h-3 w-3 shrink-0" aria-hidden="true" />
        <span>{t('sessionPullRequests.review.off', { defaultValue: 'Not asking for review in Teams' })}</span>
        <button type="button" disabled={isBusy} onClick={() => { void setReviewRequest(prUrl, true); }} className={linkButtonClass}>
          {t('sessionPullRequests.review.turnOn', { defaultValue: 'Ask when ready' })}
        </button>
      </p>
    );
  };

  const renderLinkForm = () => (
    <form onSubmit={(event) => { void handleLinkSubmit(event); }} className="flex flex-col gap-1">
      <div className="flex items-center gap-1.5">
        <Link2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        {/* A textarea, because a text input drops the line breaks between pasted links. */}
        <textarea
          rows={linkInput.includes('\n') ? 3 : 1}
          value={linkInput}
          onChange={(event) => setLinkInput(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void handleLinkSubmit(event);
            }
          }}
          placeholder={t('sessionPullRequests.link.placeholder', { defaultValue: 'Paste PR links to link them to this session' })}
          aria-label={t('sessionPullRequests.link.placeholder', { defaultValue: 'Paste PR links to link them to this session' })}
          className="min-h-7 min-w-0 flex-1 resize-none rounded-md border border-border/80 bg-background px-2 py-1 text-xs leading-[18px] text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-primary/60"
        />
        <button
          type="submit"
          disabled={linkBusy || !linkInput.trim()}
          className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-primary/35 bg-primary/10 px-2 text-[11px] font-medium text-primary transition-colors hover:bg-primary/15 disabled:opacity-50"
        >
          {linkBusy && <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />}
          <span>{t('sessionPullRequests.link.submit', { defaultValue: 'Link' })}</span>
        </button>
      </div>
      {invalidLinks.length > 0 && (
        <p className="line-clamp-2 text-[11px] text-destructive">
          {t('sessionPullRequests.link.invalid', { links: invalidLinks.join(', '), defaultValue: `Not PR links: ${invalidLinks.join(', ')}` })}
        </p>
      )}
    </form>
  );

  const renderReviewChatSetting = () => {
    const chat = reviewChat.chat;
    const buttonClass = 'font-medium text-primary hover:underline disabled:opacity-50';
    return (
      <div className="flex flex-col gap-1 text-[11px] text-muted-foreground">
        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
          <Users className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{t('sessionPullRequests.reviewChat.label', { defaultValue: 'Teams review chat:' })}</span>
          <span className={cn('min-w-0 truncate', chat ? 'font-medium text-foreground' : '')}>
            {chat?.topic || (reviewChat.loaded ? t('sessionPullRequests.reviewChat.none', { defaultValue: 'not set' }) : '…')}
          </span>
          {!chatEditing && (
            <button
              type="button"
              onClick={() => {
                setChatEditing(true);
                setChatInput(chat?.topic ?? '');
                setChatCandidates([]);
              }}
              className={buttonClass}
            >
              {chat
                ? t('sessionPullRequests.reviewChat.change', { defaultValue: 'Change' })
                : t('sessionPullRequests.reviewChat.set', { defaultValue: 'Set' })}
            </button>
          )}
          {chat && !chatEditing && (
            <button type="button" disabled={reviewChat.saving} onClick={() => { void reviewChat.clear(); }} className={buttonClass}>
              {t('sessionPullRequests.reviewChat.clear', { defaultValue: 'Clear' })}
            </button>
          )}
        </div>
        {chatEditing && (
          <form onSubmit={(event) => { void handleChatSubmit(event); }} className="flex items-center gap-1.5">
            <input
              type="text"
              value={chatInput}
              onChange={(event) => setChatInput(event.target.value)}
              placeholder={t('sessionPullRequests.reviewChat.placeholder', { defaultValue: 'Group chat name' })}
              aria-label={t('sessionPullRequests.reviewChat.placeholder', { defaultValue: 'Group chat name' })}
              className="h-7 min-w-0 flex-1 rounded-md border border-border/80 bg-background px-2 text-xs text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-primary/60"
            />
            <button
              type="submit"
              disabled={reviewChat.saving || !chatInput.trim()}
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-primary/35 bg-primary/10 px-2 text-[11px] font-medium text-primary transition-colors hover:bg-primary/15 disabled:opacity-50"
            >
              {reviewChat.saving && <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />}
              <span>{t('sessionPullRequests.reviewChat.save', { defaultValue: 'Save' })}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setChatEditing(false);
                setChatCandidates([]);
              }}
              className="h-7 shrink-0 px-1 text-[11px] text-muted-foreground hover:text-foreground"
            >
              {t('buttons.cancel', { defaultValue: 'Cancel' })}
            </button>
          </form>
        )}
        {chatEditing && chatCandidates.length > 1 && (
          <div className="flex flex-col gap-0.5">
            <span>{t('sessionPullRequests.reviewChat.pick', { defaultValue: 'Several chats have that name; pick one:' })}</span>
            {chatCandidates.map((candidate) => (
              <button
                key={candidate.chatId}
                type="button"
                onClick={(event) => { void handleChatSubmit(event, candidate.chatId); }}
                className="truncate rounded px-1.5 py-0.5 text-left text-foreground hover:bg-accent"
                title={candidate.chatId}
              >
                {candidate.topic} <span className="text-muted-foreground">({candidate.chatId.slice(3, 11)}…)</span>
              </button>
            ))}
          </div>
        )}
        {reviewChat.error && <p className="text-destructive">{reviewChat.error}</p>}
        {reviewChat.loaded && !reviewChat.available && (
          <p>{t('sessionPullRequests.reviewChat.unavailable', { defaultValue: 'Agency is not installed on this machine, so it cannot post to Teams.' })}</p>
        )}
        {!chatEditing && (
          <p className="leading-snug">
            {t('sessionPullRequests.reviewChat.hint', {
              defaultValue: 'Auto-Land posts a PR there once its CI passes and it needs approval, and again when new commits need a fresh approval.',
            })}
          </p>
        )}
      </div>
    );
  };

  const count = pullRequests.length;
  const triggerAriaLabel = count > 0
    ? t('sessionPullRequests.ariaLabelWithCount', { count, defaultValue: `Pull requests created in this session (${count})` })
    : t('sessionPullRequests.ariaLabel', { defaultValue: 'Pull requests created in this session' });

  const renderPullRequestRow = (pr: SessionPullRequest) => {
    const isGitHub = pr.platform === 'github';
    const platformLabel = isGitHub
      ? t('sessionPullRequests.github', { defaultValue: 'GitHub' })
      : t('sessionPullRequests.ado', { defaultValue: 'ADO' });
    const displayTitle = pr.title || t('sessionPullRequests.fallbackTitle', {
      number: pr.number,
      defaultValue: `Pull Request #${pr.number}`,
    });
    const timestamp = formatCreatedTime(pr.createdAt);
    const isCopied = copiedUrl === pr.url;
    const drive = drivesByKey.get(normalizeDriveKey(pr.url)) ?? null;
    const isDriveActive = Boolean(drive && ACTIVE_DRIVE_STATUSES.has(drive.status));
    const deploy = drive?.deploy ?? null;
    const isTrackingDeploy = deploy?.status === 'tracking';
    const workerSessionId = drive?.workerSessionId ?? null;
    const isBusy = busyPrUrl === pr.url;
    const driveSummary = drive?.lastSummary ?? null;
    const effectiveStatus: PullRequestLiveStatus | null = pr.status ?? (driveSummary
      ? {
        state: driveSummary.prState,
        isDraft: driveSummary.isDraft,
        hasConflicts: driveSummary.hasConflicts,
        ciPending: driveSummary.ciPending,
        ciFailed: driveSummary.ciFailed,
        ciPassed: driveSummary.ciPassed,
        unresolvedComments: driveSummary.unresolvedComments,
        approvalSatisfied: driveSummary.approvalSatisfied,
        autoMergeEnabled: driveSummary.autoMergeEnabled,
      }
      : null);
    const isDraft = effectiveStatus ? effectiveStatus.isDraft : Boolean(pr.isDraft);
    const prState = effectiveStatus?.state ?? (drive?.status === 'merged' ? 'merged' : drive?.status === 'closed' ? 'closed' : null);
    const isMergedOrClosed = prState === 'merged' || prState === 'closed'
      || drive?.status === 'merged' || drive?.status === 'closed';
    const showConflictBadge = !isMergedOrClosed && Boolean(effectiveStatus?.hasConflicts);
    const showDriveBadge = Boolean(drive && !(drive.status === 'closed' && prState === 'closed'));

    const approvalDetail = effectiveStatus?.approvalDetail?.toLowerCase() ?? '';
    const isChangesRequested = approvalDetail === 'changes_requested' || approvalDetail === 'reviewer_rejected';
    const isExplicitlyApproved = Boolean(
      effectiveStatus?.approvalSatisfied && (approvalDetail === 'approved' || approvalDetail === 'approved_with_suggestions'),
    );
    const showApprovalPending = Boolean(
      effectiveStatus
      && effectiveStatus.state === 'open'
      && !isDraft
      && !isChangesRequested
      && !effectiveStatus.approvalSatisfied
      && drive?.status !== 'waiting_approval',
    );
    const showCiFailed = Boolean(!isMergedOrClosed && effectiveStatus && effectiveStatus.ciFailed > 0);
    const showCiPending = Boolean(!isMergedOrClosed && !showCiFailed && effectiveStatus && effectiveStatus.ciPending > 0);
    const showCiPassed = Boolean(!isMergedOrClosed && !showCiFailed && !showCiPending && effectiveStatus && effectiveStatus.ciPassed > 0);
    const showComments = Boolean(!isMergedOrClosed && effectiveStatus && effectiveStatus.unresolvedComments > 0);
    const showAutoMerge = Boolean(!isMergedOrClosed && effectiveStatus?.autoMergeEnabled);
    const showRounds = Boolean(drive && drive.wakeups > 0);
    const hasTelemetry = showCiFailed
      || showCiPending
      || showCiPassed
      || showComments
      || (!isMergedOrClosed && (isChangesRequested || isExplicitlyApproved || showApprovalPending))
      || showAutoMerge
      || showRounds;
    const isMerged = prState === 'merged' || drive?.status === 'merged';
    const canVerifyMerged = isMerged && canTrackDeployment && !isTrackingDeploy;
    const isLinked = pr.source === 'linked';
    const reviewLine = drive ? renderReviewRequest(drive, pr.url, isBusy) : null;
    const hasFooterSection = Boolean(reviewLine)
      || hasTelemetry
      || Boolean(drive?.lastError)
      || Boolean(!drive?.lastError && drive?.lastSummary?.detail)
      || !isMergedOrClosed
      || Boolean(deploy)
      || canVerifyMerged
      || Boolean(onOpenSession && workerSessionId);

    return (
      <li key={pr.url} className="group px-3 py-2.5 transition-colors hover:bg-accent/40">
        <div className="flex items-start gap-1.5">
          <a
            href={pr.url}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`${platformLabel} #${pr.number} ${displayTitle}`}
            onClick={() => closeMenu(false)}
            className="min-w-0 flex-1 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-primary/60"
          >
            <div className="flex flex-wrap items-center gap-1.5">
              <span
                className={cn(
                  'inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium leading-none',
                  isGitHub
                    ? 'bg-foreground/10 text-foreground'
                    : 'bg-sky-500/15 text-sky-700 dark:text-sky-300',
                )}
              >
                <PlatformIcon platform={pr.platform} />
                <span>{platformLabel}</span>
              </span>
              <span className="font-mono text-xs font-semibold text-foreground/90">
                #{pr.number}
              </span>
              {isLinked && (
                <span
                  className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground"
                  title={t('sessionPullRequests.link.badgeHint', { defaultValue: 'Linked to this session by hand' })}
                >
                  <Link2 className="h-2.5 w-2.5" aria-hidden="true" />
                  <span>{t('sessionPullRequests.link.badge', { defaultValue: 'Linked' })}</span>
                </span>
              )}
              {renderPrStatusBadge(pr.platform, effectiveStatus, isDraft)}
              {showConflictBadge && (
                <span className="inline-flex items-center gap-1 rounded bg-destructive/15 px-1.5 py-0.5 text-[10px] font-medium leading-none text-destructive">
                  <AlertCircle className="h-2.5 w-2.5" aria-hidden="true" />
                  <span>{t('sessionPullRequests.status.conflict', { defaultValue: 'Conflict' })}</span>
                </span>
              )}
              {statusLoading && !effectiveStatus && (
                <Loader2
                  className="h-3 w-3 animate-spin text-muted-foreground"
                  aria-label={t('sessionPullRequests.checkingStatus', { defaultValue: 'Checking status…' })}
                />
              )}
              {showDriveBadge && drive && renderDriveStatusBadge(drive)}
              {timestamp && (
                <span className="ml-auto text-[11px] text-muted-foreground">
                  {timestamp}
                </span>
              )}
            </div>
            <p className="mt-1 line-clamp-2 break-words text-sm font-medium leading-snug text-foreground group-hover:text-primary">
              {displayTitle}
            </p>
            <div className="mt-0.5 flex items-center gap-1 text-xs text-muted-foreground">
              <span className="truncate">{pr.repository || pr.url}</span>
              <ExternalLink className="h-3 w-3 shrink-0 opacity-60 transition-opacity group-hover:opacity-100" aria-hidden="true" />
            </div>
          </a>
          <button
            type="button"
            onClick={() => { void handleCopyUrl(pr.url); }}
            aria-label={isCopied
              ? t('sessionPullRequests.copied', { defaultValue: 'Copied' })
              : t('sessionPullRequests.copyUrl', { defaultValue: 'Copy PR link' })}
            title={isCopied
              ? t('sessionPullRequests.copied', { defaultValue: 'Copied' })
              : t('sessionPullRequests.copyUrl', { defaultValue: 'Copy PR link' })}
            className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-background hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/60"
          >
            {isCopied ? <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
          </button>
          {isLinked && (
            <button
              type="button"
              disabled={isBusy}
              onClick={() => { void unlinkPullRequest(pr.url); }}
              aria-label={t('sessionPullRequests.link.remove', { defaultValue: 'Unlink from this session' })}
              title={t('sessionPullRequests.link.remove', { defaultValue: 'Unlink from this session' })}
              className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-background hover:text-destructive focus-visible:ring-2 focus-visible:ring-primary/60 disabled:opacity-50"
            >
              <Unlink className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        {/* Live PR status telemetry and Auto-Drive one-click controls */}
        {hasFooterSection && (
          <div className="mt-2 flex flex-col gap-1.5">
            {hasTelemetry && (
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-muted-foreground">
                {showCiFailed && effectiveStatus ? (
                  <span className="inline-flex items-center gap-1 text-destructive">
                    <AlertCircle className="h-3 w-3" aria-hidden="true" />
                    <span>{t('sessionPullRequests.autoDrive.ciFailed', { count: effectiveStatus.ciFailed, defaultValue: `${effectiveStatus.ciFailed} CI failed` })}</span>
                  </span>
                ) : showCiPending && effectiveStatus ? (
                  <span className="inline-flex items-center gap-1 text-sky-600 dark:text-sky-400">
                    <Clock className="h-3 w-3" aria-hidden="true" />
                    <span>{t('sessionPullRequests.autoDrive.ciPending', { count: effectiveStatus.ciPending, defaultValue: `${effectiveStatus.ciPending} CI running` })}</span>
                  </span>
                ) : showCiPassed && effectiveStatus ? (
                  <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
                    <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                    <span>{t('sessionPullRequests.autoDrive.ciPassed', { count: effectiveStatus.ciPassed, defaultValue: `${effectiveStatus.ciPassed} CI passed` })}</span>
                  </span>
                ) : null}

                {showComments && effectiveStatus && (
                  <span className="inline-flex items-center gap-1 text-amber-600 dark:text-amber-400">
                    <MessageSquare className="h-3 w-3" aria-hidden="true" />
                    <span>{t('sessionPullRequests.autoDrive.comments', { count: effectiveStatus.unresolvedComments, defaultValue: `${effectiveStatus.unresolvedComments} comments` })}</span>
                  </span>
                )}

                {!isMergedOrClosed && isChangesRequested && (
                  <span className="inline-flex items-center gap-1 text-destructive">
                    <AlertCircle className="h-3 w-3" aria-hidden="true" />
                    <span>{t('sessionPullRequests.status.changesRequested', { defaultValue: 'Changes requested' })}</span>
                  </span>
                )}

                {!isMergedOrClosed && !isChangesRequested && isExplicitlyApproved && (
                  <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
                    <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                    <span>{t('sessionPullRequests.status.approved', { defaultValue: 'Approved' })}</span>
                  </span>
                )}

                {!isMergedOrClosed && showApprovalPending && (
                  <span className="inline-flex items-center gap-1 text-amber-600 dark:text-amber-400">
                    <Clock className="h-3 w-3" aria-hidden="true" />
                    <span>{t('sessionPullRequests.status.approvalPending', { defaultValue: 'Approval pending' })}</span>
                  </span>
                )}

                {showAutoMerge && (
                  <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
                    <GitMerge className="h-3 w-3" aria-hidden="true" />
                    <span>{t('sessionPullRequests.autoDrive.autoMergeOn', { defaultValue: 'Auto-merge on' })}</span>
                  </span>
                )}

                {showRounds && drive && (
                  <span className="ml-auto tabular-nums">
                    {t('sessionPullRequests.autoDrive.rounds', {
                      current: drive.wakeups,
                      max: drive.maxWakeups,
                      defaultValue: `Round ${drive.wakeups}/${drive.maxWakeups}`,
                    })}
                  </span>
                )}
              </div>
            )}

            {deploy && renderDeployPanel(deploy)}

            {drive?.lastError && (
              <p className="line-clamp-2 text-[11px] leading-snug text-destructive">
                {drive.lastError}
              </p>
            )}
            {!drive?.lastError && !deploy && drive?.lastSummary?.detail && (
              <p className="line-clamp-2 text-[11px] leading-snug text-muted-foreground">
                {drive.lastSummary.detail}
              </p>
            )}

            {reviewLine}

            {(!isMergedOrClosed || isTrackingDeploy || canVerifyMerged || (onOpenSession && workerSessionId)) && (
              <div className="flex flex-wrap items-center gap-1.5">
                {isMerged ? (
                  isTrackingDeploy ? (
                    <>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => { void checkAutoDriveNow(pr.url); }}
                        className="inline-flex h-6 items-center gap-1 rounded-md border border-border/80 bg-background px-2 text-[11px] font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
                      >
                        {isBusy
                          ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                          : <RefreshCw className="h-3 w-3" aria-hidden="true" />}
                        <span>{t('sessionPullRequests.autoDrive.checkNow', { defaultValue: 'Check now' })}</span>
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => { void stopAutoDrive(pr.url); }}
                        className="inline-flex h-6 items-center gap-1 rounded-md border border-destructive/30 bg-destructive/10 px-2 text-[11px] font-medium text-destructive transition-colors hover:bg-destructive/15 disabled:opacity-50"
                      >
                        <Square className="h-2.5 w-2.5 fill-current" aria-hidden="true" />
                        <span>{t('sessionPullRequests.deploy.stop', { defaultValue: 'Stop verifying' })}</span>
                      </button>
                    </>
                  ) : canVerifyMerged ? (
                    <button
                      type="button"
                      disabled={isBusy}
                      title={t('sessionPullRequests.deploy.hint', {
                        defaultValue: 'Follow the rollout (for example TIP → Canary → Prod) in a background session and run E2E checks in each ring; it checks every 2 hours, for up to a week',
                      })}
                      onClick={() => { void startAutoDrive(pr, { trackDeployment: true }); }}
                      className="inline-flex h-6 items-center gap-1 rounded-md border border-primary/35 bg-primary/10 px-2 text-[11px] font-medium text-primary transition-colors hover:bg-primary/15 disabled:opacity-50"
                    >
                      {isBusy
                        ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                        : <Rocket className="h-3 w-3" aria-hidden="true" />}
                      <span>
                        {deploy
                          ? t('sessionPullRequests.deploy.restart', { defaultValue: 'Verify rollout again' })
                          : t('sessionPullRequests.deploy.start', { defaultValue: 'Verify rollout' })}
                      </span>
                    </button>
                  ) : null
                ) : isMergedOrClosed ? null : isDriveActive ? (
                  <>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => { void checkAutoDriveNow(pr.url); }}
                      className="inline-flex h-6 items-center gap-1 rounded-md border border-border/80 bg-background px-2 text-[11px] font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
                    >
                      {isBusy
                        ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                        : <RefreshCw className="h-3 w-3" aria-hidden="true" />}
                      <span>{t('sessionPullRequests.autoDrive.checkNow', { defaultValue: 'Check now' })}</span>
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => { void stopAutoDrive(pr.url); }}
                      className="inline-flex h-6 items-center gap-1 rounded-md border border-destructive/30 bg-destructive/10 px-2 text-[11px] font-medium text-destructive transition-colors hover:bg-destructive/15 disabled:opacity-50"
                    >
                      <Square className="h-2.5 w-2.5 fill-current" aria-hidden="true" />
                      <span>{t('sessionPullRequests.autoDrive.stop', { defaultValue: 'Stop Auto-Land' })}</span>
                    </button>
                    {canTrackDeployment && drive && !drive.config.trackDeployment && (
                      <button
                        type="button"
                        disabled={isBusy}
                        title={t('sessionPullRequests.deploy.hint', {
                          defaultValue: 'Follow the rollout (for example TIP → Canary → Prod) in a background session and run E2E checks in each ring; it checks every 2 hours, for up to a week',
                        })}
                        onClick={() => { void startAutoDrive(pr, { ...drive.config, trackDeployment: true }); }}
                        className="inline-flex h-6 items-center gap-1 rounded-md border border-primary/35 bg-primary/10 px-2 text-[11px] font-medium text-primary transition-colors hover:bg-primary/15 disabled:opacity-50"
                      >
                        <Rocket className="h-3 w-3" aria-hidden="true" />
                        <span>{t('sessionPullRequests.deploy.add', { defaultValue: '+ Verify rollout' })}</span>
                      </button>
                    )}
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => { void startAutoDrive(pr); }}
                      className="inline-flex h-6 items-center gap-1 rounded-md border border-primary/35 bg-primary/10 px-2 text-[11px] font-medium text-primary transition-colors hover:bg-primary/15 disabled:opacity-50"
                    >
                      {isBusy
                        ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                        : <Play className="h-2.5 w-2.5 fill-current" aria-hidden="true" />}
                      <span>
                        {drive?.status === 'error' || drive?.status === 'stopped'
                          ? t('sessionPullRequests.autoDrive.resume', { defaultValue: 'Resume Auto-Land' })
                          : t('sessionPullRequests.autoDrive.start', { defaultValue: 'Auto-Land' })}
                      </span>
                    </button>
                    {canTrackDeployment && (
                      <button
                        type="button"
                        disabled={isBusy}
                        title={t('sessionPullRequests.deploy.hint', {
                          defaultValue: 'Follow the rollout (for example TIP → Canary → Prod) in a background session and run E2E checks in each ring; it checks every 2 hours, for up to a week',
                        })}
                        onClick={() => { void startAutoDrive(pr, { trackDeployment: true }); }}
                        className="inline-flex h-6 items-center gap-1 rounded-md border border-primary/35 bg-primary/10 px-2 text-[11px] font-medium text-primary transition-colors hover:bg-primary/15 disabled:opacity-50"
                      >
                        <Rocket className="h-3 w-3" aria-hidden="true" />
                        <span>{t('sessionPullRequests.autoDrive.startWithDeploy', { defaultValue: 'Land & verify rollout' })}</span>
                      </button>
                    )}
                  </>
                )}
                {onOpenSession && workerSessionId && (
                  <button
                    type="button"
                    onClick={() => {
                      closeMenu(false);
                      onOpenSession(workerSessionId);
                    }}
                    title={t('sessionPullRequests.autoDrive.openWorkerHint', {
                      defaultValue: 'The background session does the fixing and the rollout checks; open it to see everything it did',
                    })}
                    className="ml-auto inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  >
                    {drive?.workerBusy
                      ? <Loader2 className="h-3 w-3 animate-spin text-primary" aria-hidden="true" />
                      : <ArrowUpRight className="h-3 w-3" aria-hidden="true" />}
                    <span>
                      {drive?.workerBusy
                        ? t('sessionPullRequests.autoDrive.workerBusy', { defaultValue: 'Working in background' })
                        : t('sessionPullRequests.autoDrive.openWorker', { defaultValue: 'Background session' })}
                    </span>
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </li>
    );
  };

  const popover = isOpen && coords
    ? createPortal(
      <div
        ref={popoverRef}
        id={popoverId}
        role="region"
        aria-label={t('sessionPullRequests.title', { defaultValue: 'Session Pull Requests' })}
        style={coords}
        className="fixed z-50 flex flex-col overflow-hidden rounded-xl border border-border/80 bg-popover text-popover-foreground shadow-lg"
      >
        <div className="flex shrink-0 items-center justify-between border-b border-border/60 px-3 py-2">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
            <GitPullRequest className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
            <span>{t('sessionPullRequests.title', { defaultValue: 'Session Pull Requests' })}</span>
            {count > 0 && (
              <span className="rounded-full bg-muted px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-muted-foreground">
                {count}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={() => refresh({ includeStatus: true, forceRefresh: true })}
            disabled={loading}
            aria-label={t('sessionPullRequests.refresh', { defaultValue: 'Refresh pull requests and status' })}
            title={t('sessionPullRequests.refresh', { defaultValue: 'Refresh pull requests and status' })}
            className="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/60 disabled:opacity-50"
          >
            <RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />
          </button>
        </div>

        {actionError && (
          <div className="border-b border-destructive/20 bg-destructive/10 px-3 py-1.5 text-[11px] text-destructive">
            {actionError}
          </div>
        )}

        {loading && count === 0 ? (
          <div className="flex items-center justify-center gap-2 px-4 py-6 text-xs text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            <span>{t('sessionPullRequests.loading', { defaultValue: 'Loading pull requests…' })}</span>
          </div>
        ) : error && count === 0 ? (
          <div className="flex flex-col items-center gap-2 px-4 py-6 text-center">
            <p className="text-xs text-destructive">
              {t('sessionPullRequests.error', { defaultValue: 'Failed to load pull requests' })}
            </p>
            <button
              type="button"
              onClick={() => refresh({ includeStatus: true, forceRefresh: true })}
              className="rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent"
            >
              {t('buttons.retry', { defaultValue: 'Retry' })}
            </button>
          </div>
        ) : count === 0 ? (
          <div className="px-4 py-6 text-center">
            <GitPullRequest className="mx-auto h-6 w-6 text-muted-foreground/50" aria-hidden="true" />
            <p className="mt-2 text-xs font-medium text-foreground">
              {t('sessionPullRequests.empty', { defaultValue: 'No pull requests created in this session' })}
            </p>
            <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
              {t('sessionPullRequests.emptyHint', {
                defaultValue: 'GitHub and Azure DevOps PRs created during this session appear here.',
              })}
            </p>
          </div>
        ) : (
          <ul className="max-h-96 min-h-0 divide-y divide-border/50 overflow-y-auto overscroll-contain">
            {pullRequests.map(renderPullRequestRow)}
          </ul>
        )}

        {(canLinkPullRequests || canRequestReview) && (
          <div className="flex shrink-0 flex-col gap-2 border-t border-border/60 px-3 py-2">
            {canLinkPullRequests && renderLinkForm()}
            {canRequestReview && renderReviewChatSetting()}
          </div>
        )}
      </div>,
      document.body,
    )
    : null;

  return (
    <>
      <Tooltip content={isOpen ? undefined : triggerAriaLabel} position="bottom">
        <button
          ref={triggerRef}
          type="button"
          onClick={handleToggle}
          aria-label={triggerAriaLabel}
          aria-expanded={isOpen}
          aria-haspopup="true"
          aria-controls={isOpen ? popoverId : undefined}
          className={cn(
            'inline-flex h-8 shrink-0 touch-manipulation items-center gap-1.5 rounded-md px-2.5 py-[5px] text-sm font-medium outline-none transition-all duration-150 focus-visible:ring-2 focus-visible:ring-primary/60',
            isOpen
              ? 'bg-background text-foreground shadow-sm ring-1 ring-border/50'
              : activeDriveCount > 0
                ? 'text-primary hover:bg-background/50'
                : 'text-muted-foreground hover:bg-background/50 hover:text-foreground active:bg-background/70',
          )}
        >
          {isDrivingNow ? (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-primary" aria-hidden="true" />
          ) : (
            <GitPullRequest
              className={cn('h-3.5 w-3.5 shrink-0', (count > 0 || activeDriveCount > 0) && 'text-primary')}
              strokeWidth={count > 0 || isOpen ? 2.1 : 1.8}
            />
          )}
          <span className="hidden lg:inline">
            {t('sessionPullRequests.button', { defaultValue: 'PRs' })}
          </span>
          {count > 0 && (
            <span className="inline-flex min-w-[18px] items-center justify-center rounded-full bg-primary/15 px-1.5 py-0.5 text-[11px] font-semibold tabular-nums leading-none text-primary">
              {count}
            </span>
          )}
          {activeDriveCount > 0 && (
            <span
              className="h-1.5 w-1.5 rounded-full bg-primary"
              aria-label={t('sessionPullRequests.autoDrive.activeIndicator', { defaultValue: 'Auto-Land active' })}
            />
          )}
          <ChevronDown
            className={cn('h-3 w-3 shrink-0 opacity-70 transition-transform duration-150', isOpen && 'rotate-180')}
          />
        </button>
      </Tooltip>
      {popover}
    </>
  );
}

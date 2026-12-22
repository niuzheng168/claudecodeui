import { Loader2, Map as MapIcon, RefreshCw } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import AutoAdvanceControl from '@/modules/delivery-map/AutoAdvanceControl';
import DeliveryLaneCard from '@/modules/delivery-map/DeliveryLane';
import { LinkPullRequestsForm, ReviewChatSetting } from '@/modules/delivery-map/DeliverySettings';
import DeliveryStepPanel from '@/modules/delivery-map/DeliveryStepPanel';
import { TONE_TEXT } from '@/modules/delivery-map/DeliveryStatus';
import { useAutoAdvance } from '@/modules/delivery-map/hooks/useAutoAdvance';
import { normalizePrUrlKey, usePrReviewChat, type SessionPullRequestsState } from '@/modules/delivery-map/hooks/useSessionPullRequests';
import { buildDeliveryLanes, countPhases, DELIVERY_STEPS, orderLanes, type DeliveryPhase, type DeliveryStepId, type DeliveryTone } from '@/modules/delivery-map/utils/deliveryLanes';
import { cn } from '@/shared/utils';

/** How often live statuses are read again while the map is on screen; the node asks the platform at most once a minute. */
const STATUS_REFRESH_MS = 60_000;
const HEADLINE: Array<{ phase: DeliveryPhase; tone: DeliveryTone }> = [
  { phase: 'needsYou', tone: 'waiting' }, { phase: 'active', tone: 'active' }, { phase: 'waiting', tone: 'idle' },
  { phase: 'done', tone: 'done' }, { phase: 'closed', tone: 'idle' },
];

type DeliveryMapProps = {
  sessionId: string;
  /** The session's PRs and drives, loaded once by project-workspace for the whole header. */
  state: SessionPullRequestsState;
  /** Opens a drive's background session in the chat. */
  onOpenSession?: (sessionId: string) => void;
  /** A step to open at once, from the Workbench's project page; `onRequestShown` is called when it is. */
  request?: { prUrl: string; step: string } | null;
  onRequestShown?: () => void;
};

const isStep = (value: string): value is DeliveryStepId => (DELIVERY_STEPS as readonly string[]).includes(value);

/**
 * 全面贯彻, rendered by project-workspace as a view of its own beside Chat and
 * Files: every PR of the open session as a lane from submit to rollout, with
 * what each step waits for, and the controls that move it.
 */
export default function DeliveryMap({ sessionId, state, onOpenSession, request = null, onRequestShown }: DeliveryMapProps) {
  const { t } = useTranslation();
  const { pullRequests, drives, refresh, loading, error, loaded } = state;
  // The step whose panel is open, by its PR's key; gone when the PR is.
  const [selected, setSelected] = useState<{ key: string; step: DeliveryStepId } | null>(null);
  // Counts the times the review panel asked to set the Teams chat, which is edited at the foot of the page.
  const [chatFocus, setChatFocus] = useState(0);
  const settingsRef = useRef<HTMLDivElement | null>(null);

  const revision = `${pullRequests.length}/${drives.map((drive) => drive.id).join(',')}`;
  const autoAdvance = useAutoAdvance(sessionId, revision);
  const reviewChat = usePrReviewChat(state.canRequestReview);
  const lanes = useMemo(
    () => orderLanes(buildDeliveryLanes(pullRequests, drives, autoAdvance.state)),
    [autoAdvance.state, drives, pullRequests],
  );
  const counts = countPhases(lanes);
  const selectedLane = selected ? lanes.find((lane) => lane.key === selected.key) ?? null : null;
  const unsettled = lanes.some((lane) => lane.prState !== 'merged' && lane.prState !== 'closed');

  useEffect(() => {
    refresh({ includeStatus: true });
  }, [refresh, sessionId]);
  useEffect(() => {
    if (!unsettled) return undefined;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') refresh({ includeStatus: true });
    }, STATUS_REFRESH_MS);
    return () => clearInterval(timer);
  }, [refresh, unsettled]);
  useEffect(() => {
    if (!request) return;
    if (isStep(request.step)) setSelected({ key: normalizePrUrlKey(request.prUrl), step: request.step });
    onRequestShown?.();
  }, [onRequestShown, request]);
  useEffect(() => {
    if (!selected) return undefined;
    const close = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) setSelected(null);
    };
    document.addEventListener('keydown', close);
    return () => document.removeEventListener('keydown', close);
  }, [selected]);

  return (
    <div className="relative flex h-full min-h-0 bg-background">
      <div className="min-w-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex min-h-full w-full max-w-[1400px] flex-col gap-4 px-3 py-4 sm:px-6">
          <header className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0">
              <h2 className="flex items-center gap-2 text-base font-semibold text-foreground">
                <MapIcon className="h-4 w-4 text-primary" aria-hidden="true" />
                {t('deliveryMap.title')}
                <button
                  type="button"
                  onClick={() => refresh({ includeStatus: true, forceRefresh: true })}
                  disabled={loading}
                  aria-label={t('sessionPullRequests.refresh', { defaultValue: 'Refresh pull requests and status' })}
                  title={t('sessionPullRequests.refresh', { defaultValue: 'Refresh pull requests and status' })}
                  className="flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/60 disabled:opacity-50"
                >
                  <RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} aria-hidden="true" />
                </button>
              </h2>
              <p className="mt-0.5 flex flex-wrap gap-x-3 text-xs text-muted-foreground">
                {lanes.length === 0
                  ? t('deliveryMap.subtitle')
                  : HEADLINE.filter(({ phase }) => counts[phase] > 0).map(({ phase, tone }) => (
                    <span key={phase} className={cn('font-medium tabular-nums', TONE_TEXT[tone])}>{t(`deliveryMap.phase.${phase}`, { count: counts[phase] })}</span>
                  ))}
              </p>
            </div>
            <AutoAdvanceControl autoAdvance={autoAdvance} />
          </header>

          {state.actionError && (
            <p role="alert" className="rounded-md bg-red-500/10 px-3 py-2 text-xs text-red-700 dark:text-red-300">{state.actionError}</p>
          )}

          {lanes.length > 0 ? (
            <ul className="space-y-3">
              {lanes.map((lane) => (
                <li key={lane.key}>
                  <DeliveryLaneCard
                    lane={lane}
                    state={state}
                    selectedStep={selectedLane?.key === lane.key ? selected?.step ?? null : null}
                    onSelect={(step) => setSelected((current) => (current?.key === lane.key && current.step === step ? null : { key: lane.key, step }))}
                    onOpenSession={onOpenSession}
                  />
                </li>
              ))}
            </ul>
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 py-12 text-center">
              {error ? (
                <>
                  <p className="text-sm text-red-700 dark:text-red-300">{t('sessionPullRequests.error', { defaultValue: 'Failed to load pull requests' })}</p>
                  <button
                    type="button"
                    onClick={() => refresh({ includeStatus: true, forceRefresh: true })}
                    className="rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent"
                  >
                    {t('buttons.retry', { defaultValue: 'Retry' })}
                  </button>
                </>
              ) : !loaded ? (
                <p className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  {t('sessionPullRequests.loading', { defaultValue: 'Loading pull requests…' })}
                </p>
              ) : (
                <>
                  <MapIcon className="h-8 w-8 text-muted-foreground/40" aria-hidden="true" />
                  <p className="text-sm font-medium text-foreground">{t('deliveryMap.empty')}</p>
                  <p className="max-w-md text-xs leading-relaxed text-muted-foreground">{t('deliveryMap.emptyHint')}</p>
                </>
              )}
            </div>
          )}

          {(state.canLinkPullRequests || state.canRequestReview) && (
            <div ref={settingsRef} className="grid gap-x-8 gap-y-4 border-t border-border/60 pt-4 lg:grid-cols-2">
              {state.canLinkPullRequests && <LinkPullRequestsForm state={state} />}
              {state.canRequestReview && <ReviewChatSetting reviewChat={reviewChat} focus={chatFocus} />}
            </div>
          )}
        </div>
      </div>

      {selected && selectedLane && (
        <DeliveryStepPanel
          key={`${selected.key}/${selected.step}`}
          sessionId={sessionId}
          lane={selectedLane}
          stepId={selected.step}
          state={state}
          reviewChat={reviewChat}
          onClose={() => setSelected(null)}
          onSetChat={() => {
            // The panel covers the page on a phone.
            if (!window.matchMedia?.('(min-width: 1024px)').matches) setSelected(null);
            setChatFocus((count) => count + 1);
            settingsRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
          }}
          onOpenSession={onOpenSession}
        />
      )}
    </div>
  );
}

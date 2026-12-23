import { Loader2, Map as MapIcon, RefreshCw } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import AutoAdvanceControl from '@/modules/delivery-map/AutoAdvanceControl';
import { DeliveryGraph, PlanItemDetail } from '@/modules/delivery-map/DeliveryGraph';
import DeliveryLaneCard from '@/modules/delivery-map/DeliveryLane';
import { LinkPullRequestsForm, ReviewChatSetting } from '@/modules/delivery-map/DeliverySettings';
import DeliveryStepPanel from '@/modules/delivery-map/DeliveryStepPanel';
import { PlanRunBar } from '@/modules/delivery-map/PlanRun';
import { TONE_TEXT, ToneChip } from '@/modules/delivery-map/DeliveryStatus';
import { useAutoAdvance } from '@/modules/delivery-map/hooks/useAutoAdvance';
import { useDeliveryPlans } from '@/modules/delivery-map/hooks/useDeliveryPlans';
import { useSessionPlanRuns } from '@/modules/delivery-map/hooks/useSessionPlanRuns';
import { normalizePrUrlKey, usePrReviewChat, type SessionPullRequestsState } from '@/modules/delivery-map/hooks/useSessionPullRequests';
import { buildDeliveryLanes, countPhases, DELIVERY_STEPS, orderLanes, type DeliveryLane, type DeliveryPhase, type DeliveryStepId, type DeliveryTone } from '@/modules/delivery-map/utils/deliveryLanes';
import { lanesOf, plansOf, workedOn, type DeliveryPlans } from '@/modules/delivery-map/utils/deliveryPlans';
import { useWorkspaceVisible } from '@/shared/context/WorkspaceHostContext';
import { useNodeTransport } from '@/shared/transport';
import { cn, getCodeySessionAddress } from '@/shared/utils';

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

const NO_LISTED: DeliveryPlans['listed'] = new Map();

const isStep = (value: string): value is DeliveryStepId => (DELIVERY_STEPS as readonly string[]).includes(value);

/**
 * 全面贯彻, rendered by project-workspace as a view of its own beside Chat and
 * Files: the work the open session is part of as a graph of what waits for
 * what, each item with where its PR stands. The item picked in it, at first
 * the one that needs someone soonest, shows its PR's lane from submit to
 * rollout with the controls that move it. PRs no plan has are lanes below.
 */
export default function DeliveryMap({ sessionId, state, onOpenSession, request = null, onRequestShown }: DeliveryMapProps) {
  const { t } = useTranslation();
  const { pullRequests, drives, refresh, loading, error, loaded } = state;
  const isWorkspaceVisible = useWorkspaceVisible();
  const transport = useNodeTransport();
  const here = transport.nodeId !== 'standalone' && transport.isPortalSso
    ? transport.nodeId
    : getCodeySessionAddress(sessionId)?.slice('codey://'.length).split('/')[0];
  // The step whose panel is open, by its PR's key; gone when the PR is.
  const [selected, setSelected] = useState<{ key: string; step: DeliveryStepId } | null>(null);
  // Counts the times the review panel asked to set the Teams chat, which is edited at the foot of the page.
  const [chatFocus, setChatFocus] = useState(0);
  const settingsRef = useRef<HTMLDivElement | null>(null);
  // The item open below its graph: none picked yet opens the one that matters most, null keeps them all closed.
  const [picked, setPicked] = useState<{ sessionId: string; item: string | null } | null>(null);

  const revision = `${pullRequests.length}/${drives.map((drive) => drive.id).join(',')}`;
  const autoAdvance = useAutoAdvance(sessionId, revision);
  const reviewChat = usePrReviewChat(state.canRequestReview);
  const lanes = useMemo(
    () => orderLanes(buildDeliveryLanes(pullRequests, drives, autoAdvance.state)),
    [autoAdvance.state, drives, pullRequests],
  );
  const counts = countPhases(lanes);
  const made = useMemo(() => state.plans.map((plan) => `${plan.organization}/${plan.id}`), [state.plans]);
  const map = useDeliveryPlans(sessionId, String(pullRequests.length), made);
  const runs = useSessionPlanRuns(sessionId, map.plans?.projectId ?? '', map.refresh);
  const own = useMemo(() => new Map(lanes.map((lane) => [lane.key, lane])), [lanes]);
  const listed = map.plans?.listed ?? NO_LISTED;
  const working = useMemo(() => workedOn(sessionId, own, listed), [listed, own, sessionId]);
  const plans = useMemo(() => plansOf(map.plans?.plans ?? [], working, sessionId, made), [made, map.plans, sessionId, working]);
  const covered = useMemo(() => new Set(plans.flatMap((plan) => [plan.root, ...plan.nodes].flatMap((item) => item.pullRequests.map(normalizePrUrlKey)))), [plans]);
  const loose = lanes.filter((lane) => !covered.has(lane.key));
  /** `<plan>/<item>` of the item with a PR. */
  const itemOf = (key: string) => {
    for (const plan of plans) {
      const node = plan.nodes.find((entry) => entry.pullRequests.some((url) => normalizePrUrlKey(url) === key));
      if (node) return `${plan.key}/${node.id}`;
    }
    return null;
  };
  // Lanes come with what needs the user first.
  const first = lanes.find((lane) => lane.phase !== 'done' && lane.phase !== 'closed' && itemOf(lane.key))?.key
    ?? (lanes.length === 0 ? [...working].find(itemOf) : undefined);
  const openItem = picked?.sessionId === sessionId ? picked.item : first ? itemOf(first) : null;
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
  const selectedItem = selected ? itemOf(selected.key) : null;
  useEffect(() => {
    // A step opened from elsewhere opens its item too.
    if (selectedItem) setPicked({ sessionId, item: selectedItem });
  }, [selectedItem, sessionId]);
  useEffect(() => {
    if (!selected || !isWorkspaceVisible) return undefined;
    const close = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) setSelected(null);
    };
    document.addEventListener('keydown', close);
    return () => document.removeEventListener('keydown', close);
  }, [isWorkspaceVisible, selected]);

  const refreshAll = () => {
    refresh({ includeStatus: true, forceRefresh: true });
    map.refresh();
  };
  const laneCard = (lane: DeliveryLane) => (
    <DeliveryLaneCard
      key={lane.key}
      lane={lane}
      state={state}
      selectedStep={selectedLane?.key === lane.key ? selected?.step ?? null : null}
      onSelect={(step) => setSelected((current) => (current?.key === lane.key && current.step === step ? null : { key: lane.key, step }))}
      onOpenSession={onOpenSession}
    />
  );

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
                  onClick={refreshAll}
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

          {runs.message && (
            <p role="alert" className="rounded-md bg-red-500/10 px-3 py-2 text-xs text-red-700 dark:text-red-300">{runs.message}</p>
          )}

          {map.error && (
            <p className="text-xs text-muted-foreground">{t('deliveryMap.graph.failed', { reason: map.error })}</p>
          )}

          {plans.map((plan) => {
            const select = (id: number) => setPicked({ sessionId, item: openItem === `${plan.key}/${id}` ? null : `${plan.key}/${id}` });
            const item = plan.nodes.find((node) => openItem === `${plan.key}/${node.id}`);
            return (
              <section key={plan.key} className="space-y-2.5" aria-label={plan.root.title}>
                <div>
                  <a href={plan.root.url} target="_blank" rel="noopener noreferrer" className="text-sm font-semibold text-foreground outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-primary/60">
                    {plan.root.title}
                  </a>
                  <p className="mt-1 flex flex-wrap items-center gap-2 text-xs tabular-nums text-muted-foreground">
                    <ToneChip tone={plan.root.status === 'done' ? 'done' : plan.root.status === 'blocked' ? 'failed' : plan.root.status === 'active' ? 'active' : 'idle'}>
                      {t(`deliveryMap.graph.status.${plan.root.status}`)}
                    </ToneChip>
                    <span>#{plan.root.id}</span>
                    <span>{t('deliveryMap.graph.progress', { done: plan.counts.done, total: plan.counts.total })}</span>
                    {plan.counts.ready > 0 && <span>{t('deliveryMap.graph.readyCount', { count: plan.counts.ready })}</span>}
                    {plan.truncated && <span>{t('deliveryMap.graph.truncated')}</span>}
                  </p>
                  <PlanRunBar plan={plan} controls={runs.controls} unavailable={runs.unavailable} showNeeds />
                </div>
                <DeliveryGraph plan={plan} lanesOf={(entry) => lanesOf(entry, own, listed)} selectedId={item?.id ?? null} onSelect={select} />
                {item && (
                  <PlanItemDetail
                    plan={plan}
                    item={item}
                    listed={item.pullRequests.map(normalizePrUrlKey).flatMap((key) => (own.has(key) ? [] : listed.get(key) ?? []))}
                    hasPullRequest={item.pullRequests.length > 0}
                    onSelect={select}
                    onClose={() => setPicked({ sessionId, item: null })}
                    runControls={runs.controls}
                    openerOf={(session) => (session.nodeId === here && onOpenSession ? () => onOpenSession(session.sessionId) : null)}
                    unknown={item.pullRequests.filter((url) => !own.has(normalizePrUrlKey(url)) && !listed.has(normalizePrUrlKey(url)))}
                  >
                    {lanesOf(item, own, NO_LISTED).map(laneCard)}
                  </PlanItemDetail>
                )}
                {lanesOf(plan.root, own, NO_LISTED).map(laneCard)}
              </section>
            );
          })}

          {(lanes.length > 0 || made.length > 0) && !map.settled ? (
            <p className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              {t('deliveryMap.graph.loading')}
            </p>
          ) : lanes.length > 0 ? (loose.length > 0 && (
            <section className="space-y-3">
              {plans.length > 0 && loose.some((lane) => lane.phase !== 'closed') && (
                <h3 className="text-sm font-semibold text-foreground">{t('deliveryMap.graph.loose', { count: loose.filter((lane) => lane.phase !== 'closed').length })}</h3>
              )}
              {map.plans && !map.error && loose.some((lane) => lane.pr.platform === 'ado' && lane.phase !== 'closed') && (
                <p className="text-xs text-muted-foreground">{t('deliveryMap.graph.howTo')}</p>
              )}
              {loose.filter((lane) => plans.length === 0 || lane.phase !== 'closed').map(laneCard)}
              {plans.length > 0 && loose.some((lane) => lane.phase === 'closed') && (
                <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  <span>{t('deliveryMap.graph.closed')}</span>
                  {loose.filter((lane) => lane.phase === 'closed').map((lane) => (
                    <a key={lane.key} href={lane.pr.url} target="_blank" rel="noopener noreferrer" className="rounded-sm outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-primary/60">
                      #{lane.pr.number} {lane.pr.title}
                    </a>
                  ))}
                </p>
              )}
            </section>
          )) : plans.length === 0 && (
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

      {runs.dialog}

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

import { ExternalLink, Loader2, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import DeliveryActions from '@/modules/delivery-map/DeliveryActions';
import { DeliveryGraph, PlanItemDetail, PlanMark, StepStrip, useLaneText } from '@/modules/delivery-map/DeliveryGraph';
import DeliveryLaneCard from '@/modules/delivery-map/DeliveryLane';
import { DeployChip, DriveChip, ToneChip } from '@/modules/delivery-map/DeliveryStatus';
import { PlanRunBar, type PlanRunControls } from '@/modules/delivery-map/PlanRun';
import { useProjectDelivery, type ProjectDeliverySource } from '@/modules/delivery-map/hooks/useProjectDelivery';
import { normalizePrUrlKey } from '@/modules/delivery-map/hooks/useSessionPullRequests';
import { orderLanes, type DeliveryStepId } from '@/modules/delivery-map/utils/deliveryLanes';
import { lanesOf, type DeliveryPlan, type ListedLane, type PlanRunAction, type PlanStatus } from '@/modules/delivery-map/utils/deliveryPlans';
import type { NodeApiClient } from '@/shared/api';

type Session = { nodeId: string; sessionId: string };

export type ProjectDeliveryMapProps = {
  projectId: string;
  source: ProjectDeliverySource;
  /** The API of a machine, for the buttons that change a drive there. */
  apiOf: (nodeId: string) => NodeApiClient;
  machineName: (nodeId: string) => string;
  sessionTitle: (session: Session) => string;
  isUnwatched: (session: Session) => boolean;
  /** Takes a session off the user's watch, or puts it back. */
  onWatch: (session: Session, watched: boolean) => void;
  onOpenSession: (nodeId: string, sessionId: string) => void;
  /** Opens a session's own map at a step of a PR. */
  onOpenStep: (session: Session, request: { prUrl: string; step: DeliveryStepId }) => void;
  onNotify: (message: string, action?: { label: string; run: () => void }) => void;
  /** How many PRs are on their way and how many of them wait for the user, for the tab's badge. */
  onCountsChange?: (counts: { needsYou: number; total: number }) => void;
  /** Carries plans out (一键全面贯彻): the dialogs that start, change and stop a run, which call `refresh` when it changed, and the user's answers to it. */
  runs: {
    onOpen: (plan: DeliveryPlan, refresh: () => void) => void;
    onStop: (plan: DeliveryPlan, refresh: () => void) => void;
    act: (runId: string, itemId: number, action: PlanRunAction) => Promise<unknown>;
  };
  /** The project's other sessions under 取消关注, below their PRs; `skip` are those with a PR shown here. */
  unwatchedSessions: (skip: ReadonlySet<string>) => { rows: ReactNode; count: number };
};

const PLAN_LEGEND: PlanStatus[] = ['done', 'active', 'blocked', 'ready', 'new', 'skipped'];
const LINK = 'rounded-sm outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-primary/60';
const sessionKeyOf = ({ nodeId, sessionId }: Session) => `${nodeId}/${sessionId}`;

/**
 * 全面贯彻 of a whole project, rendered by the Workbench's project page as its
 * first tab: the plans its sessions work on as graphs of what waits for what,
 * an item's PRs opening below as the lanes a session's own map shows; then
 * the PRs no graph has, and last what the user took off their watch.
 */
export default function ProjectDeliveryMap({
  projectId, source, apiOf, machineName, sessionTitle, isUnwatched, onWatch, onOpenSession, onOpenStep, onNotify, onCountsChange, runs, unwatchedSessions,
}: ProjectDeliveryMapProps) {
  const { t, i18n } = useTranslation();
  const laneText = useLaneText();
  // `<plan>/<item>` of the item open below its graph.
  const [selected, setSelected] = useState<{ projectId: string; item: string } | null>(null);
  const onSettled = useCallback((entry: ListedLane, how: 'stop' | 'done', again: () => void) => {
    const { pr } = entry.lane;
    onNotify(t(`deliveryMap.project.${how === 'done' ? 'markedDone' : 'stopped'}`, { title: pr.title || `#${pr.number}` }), { label: t('sessionPullRequests.deploy.restart', { defaultValue: 'Verify rollout again' }), run: again });
  }, [onNotify, t]);
  const { data, loading, known, lanes, failures, controlsOf, refresh } = useProjectDelivery({ projectId, source, apiOf, onSettled });

  // The answer to a run's item being sent, and why the last one did not go through.
  const [acting, setActing] = useState<string | null>(null);
  const [actError, setActError] = useState('');
  const runControls: PlanRunControls = {
    acting,
    onOpen: (plan) => runs.onOpen(plan, refresh),
    onStop: (plan) => runs.onStop(plan, refresh),
    onAct: (plan, itemId, action) => {
      if (!plan.run || acting) return;
      setActing(`${plan.key}/${itemId}`);
      setActError('');
      runs.act(plan.run.id, itemId, action)
        .then(refresh, (error: unknown) => setActError(t('deliveryMap.run.failed', { id: itemId, reason: error instanceof Error ? error.message : String(error) })))
        .finally(() => setActing(null));
    },
  };

  const watched = useCallback((entry: ListedLane) => !entry.session || !isUnwatched(entry.session), [isUnwatched]);
  const ordered = useMemo(() => orderLanes([...lanes.values()].map((entry) => entry.lane)).map((lane) => lanes.get(lane.key)!), [lanes]);
  const needsYou = ordered.filter((entry) => watched(entry) && entry.lane.need).length;
  const total = ordered.filter(watched).length;
  useEffect(() => {
    if (data.lanes) onCountsChange?.({ needsYou, total });
  }, [data.lanes, needsYou, onCountsChange, total]);

  const none = useMemo(() => new Map(), []);
  /** The lanes of an item as its box shows them: a PR nobody watches asks for nobody. */
  const shownLanesOf = (item: { pullRequests: string[] }) => lanesOf(item, none, known)
    .map((lane) => (lane.need && !watched(known.get(lane.key)!) ? { ...lane, need: null } : lane));
  const needsOf = ({ nodes, run }: DeliveryPlan) => nodes.reduce((count, item) => count
    + (shownLanesOf(item).filter((lane) => lane.need).length || Number(run?.status === 'running' && run.steps.get(item.id)?.needsUser === true)), 0);
  // What waits for the user first; else as they were changed.
  const plans = [...(data.plans ?? [])].map((plan) => ({ plan, needs: needsOf(plan) })).sort((a, b) => Number(b.needs > 0) - Number(a.needs > 0));
  const covered = new Set(plans.flatMap(({ plan }) => [plan.root, ...plan.nodes].flatMap((item) => item.pullRequests.map(normalizePrUrlKey))));
  // Until the plans answered it is not known which PRs they leave.
  const settled = Boolean(data.lanes && (data.plans || data.plansError));
  const loose = settled ? ordered.filter((entry) => watched(entry) && !covered.has(entry.lane.key)) : [];
  const unwatched = ordered.filter((entry) => !watched(entry));
  const others = unwatchedSessions(new Set(unwatched.flatMap((entry) => (entry.session ? [sessionKeyOf(entry.session)] : []))));
  const unwatchedCount = unwatched.length + others.count;

  const watchButton = (entry: ListedLane) => {
    const { session } = entry;
    if (!session) return null;
    const on = watched(entry);
    return (
      <button
        type="button"
        onClick={() => onWatch(session, !on)}
        title={t(on ? 'deliveryMap.project.unwatchHint' : 'deliveryMap.project.rewatchHint')}
        className={`${LINK} shrink-0 text-muted-foreground`}
      >
        {t(on ? 'deliveryMap.project.unwatch' : 'deliveryMap.project.rewatch')}
      </button>
    );
  };
  const belongsTo = (entry: ListedLane) => (
    <>
      {entry.session && (
        <p className="mt-1 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          <button type="button" onClick={() => onOpenSession(entry.session!.nodeId, entry.session!.sessionId)} title={t('deliveryMap.project.openSession')} className={`${LINK} min-w-0 truncate text-left text-foreground/80`}>
            {sessionTitle(entry.session)} · {machineName(entry.session.nodeId)}
          </button>
          {watchButton(entry)}
        </p>
      )}
      {failures.has(entry.lane.key) && (
        <p role="alert" className="mt-1 text-xs text-red-700 dark:text-red-300">{t('deliveryMap.project.failed', { reason: failures.get(entry.lane.key) })}</p>
      )}
    </>
  );
  const openWorker = (entry: ListedLane) => (entry.session ? (id: string) => onOpenSession(entry.session!.nodeId, id) : undefined);
  const openStep = (entry: ListedLane, step: DeliveryStepId) => {
    if (entry.session) onOpenStep(entry.session, { prUrl: entry.lane.pr.url, step });
  };
  const laneCard = (entry: ListedLane) => (
    <DeliveryLaneCard key={entry.lane.key} lane={entry.lane} state={controlsOf(entry)} selectedStep={null} onSelect={(step) => openStep(entry, step)} onOpenSession={openWorker(entry)}>
      {belongsTo(entry)}
    </DeliveryLaneCard>
  );
  /** A PR in short: where it stands in one line, with its buttons. */
  const shortLane = (entry: ListedLane) => {
    const { lane } = entry;
    const { pr, drive, need, advance } = lane;
    const at = laneText(lane);
    const asks = need && watched(entry);
    return (
      <article key={lane.key} aria-label={`#${pr.number} ${pr.title ?? ''}`} className="space-y-2 rounded-xl border border-border/70 bg-card px-3 py-3 text-card-foreground sm:px-4">
        <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
          <div className="min-w-0 flex-1 basis-64">
            <a href={pr.url} target="_blank" rel="noopener noreferrer" className={`${LINK} inline-flex max-w-full items-center gap-1.5 text-sm font-semibold text-foreground`}>
              <span className="truncate">{pr.title || t('sessionPullRequests.fallbackTitle', { number: pr.number, defaultValue: `Pull Request #${pr.number}` })}</span>
              <ExternalLink className="h-3 w-3 shrink-0 opacity-50" aria-hidden="true" />
            </a>
            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              <span className="font-mono font-medium text-foreground/80">#{pr.number}</span>
              <span className="min-w-0 truncate">{pr.repository}</span>
              {drive && <DriveChip drive={drive} />}
              {drive?.deploy && <DeployChip deploy={drive.deploy} />}
            </div>
            {belongsTo(entry)}
          </div>
          <DeliveryActions lane={lane} state={controlsOf(entry)} onOpenSession={openWorker(entry)} />
        </div>
        <button type="button" onClick={() => openStep(entry, need?.step ?? (lane.prState === 'merged' ? 'rollout' : 'checks'))} className={`${LINK} flex w-full flex-wrap items-center gap-x-3 gap-y-1.5 text-left text-xs`}>
          <StepStrip lane={lane} />
          <ToneChip tone={asks ? 'waiting' : at.tone}>{at.text}</ToneChip>
          {asks && need.text && <span className="line-clamp-2 min-w-0 break-words text-amber-800 dark:text-amber-200">{need.text}</span>}
        </button>
        {!need && advance && (
          <p className="text-xs text-muted-foreground">{advance.state === 'failed' ? t('deliveryMap.auto.failed', { detail: advance.detail ?? '' }) : t('deliveryMap.auto.pending')}</p>
        )}
      </article>
    );
  };

  const problem = (what: string, error: string, read: boolean) => error && (
    <p role="alert" className="text-xs text-red-700 dark:text-red-300">{t(read ? 'deliveryMap.project.refreshFailed' : 'deliveryMap.project.readFailed', { what, reason: error })}</p>
  );
  const generated = Date.parse(data.generatedAt);
  const missing = data.nodes.filter((node) => !node.ok);

  return (
    <div className="space-y-6">
      <header className="space-y-1.5 text-xs text-muted-foreground">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="min-w-0 flex-1">
            {t('deliveryMap.project.hint')}
            {Number.isFinite(generated) && ` ${t('deliveryMap.project.readAt', { time: new Date(generated).toLocaleTimeString(i18n.language, { hour: '2-digit', minute: '2-digit' }) })}`}
          </span>
          <button
            type="button"
            onClick={refresh}
            disabled={loading}
            className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-border/80 bg-background px-2.5 font-medium text-foreground outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-primary/60 disabled:opacity-50"
          >
            {loading ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" /> : <RefreshCw className="h-3 w-3" aria-hidden="true" />}
            {t('deliveryMap.project.refresh')}
          </button>
        </div>
        {plans.length > 0 && (
          <p className="flex flex-wrap gap-x-3 gap-y-0.5">
            {PLAN_LEGEND.map((status) => <span key={status}><PlanMark status={status} /> {t(`deliveryMap.graph.status.${status}`)}</span>)}
          </p>
        )}
        {problem(t('deliveryMap.project.workItems'), data.plansError, Boolean(data.plans))}
        {problem('PR', data.lanesError, Boolean(data.lanes))}
        {actError && <p role="alert" className="text-xs text-red-700 dark:text-red-300">{actError}</p>}
        {data.organizations.filter((entry) => entry.error).map((entry) => <p key={entry.name}>{t('deliveryMap.project.organizationFailed', { name: entry.name, reason: entry.error })}</p>)}
        {missing.length > 0 && <p>{t('deliveryMap.project.machinesMissing', { machines: missing.map((node) => `${machineName(node.nodeId)}${node.error ? ` (${node.error})` : ''}`).join('、') })}</p>}
        {data.unknown > 0 && <p>{t('deliveryMap.project.unknownStates', { count: data.unknown })}</p>}
        {settled && plans.length === 0 && loose.length === 0 && <p>{t('deliveryMap.project.nothing')}</p>}
      </header>

      {!settled && !data.lanesError && (
        <p className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          {t('deliveryMap.project.loading')}
        </p>
      )}

      {plans.map(({ plan, needs }) => {
        const item = selected?.projectId === projectId ? plan.nodes.find((node) => selected.item === `${plan.key}/${node.id}`) ?? null : null;
        const select = (id: number) => setSelected(item?.id === id ? null : { projectId, item: `${plan.key}/${id}` });
        const entriesOf = (entry: { pullRequests: string[] }) => [...new Set(entry.pullRequests.map(normalizePrUrlKey))].flatMap((key) => known.get(key) ?? []);
        const going = item ? entriesOf(item).filter((entry) => lanes.has(entry.lane.key)) : [];
        return (
          <section key={plan.key} className="space-y-2.5" aria-label={plan.root.title}>
            <div>
              <a href={plan.root.url} target="_blank" rel="noopener noreferrer" className={`${LINK} inline-flex max-w-full items-center gap-1.5 text-sm font-semibold text-foreground`}>
                <span className="truncate">{plan.root.title}</span>
                <ExternalLink className="h-3 w-3 shrink-0 opacity-50" aria-hidden="true" />
              </a>
              <p className="mt-1 flex flex-wrap items-center gap-2 text-xs tabular-nums text-muted-foreground">
                <ToneChip tone={plan.root.status === 'done' ? 'done' : plan.root.status === 'blocked' ? 'failed' : plan.root.status === 'active' ? 'active' : 'idle'}>
                  {t(`deliveryMap.graph.status.${plan.root.status}`)}
                </ToneChip>
                <span>#{plan.root.id}</span>
                <span>{t('deliveryMap.graph.progress', { done: plan.counts.done, total: plan.counts.total })}</span>
                {plan.counts.ready > 0 && <span>{t('deliveryMap.graph.readyCount', { count: plan.counts.ready })}</span>}
                {needs > 0 && <ToneChip tone="waiting">{t('deliveryMap.needsYou')} {needs}</ToneChip>}
                {plan.truncated && <span>{t('deliveryMap.graph.truncated')}</span>}
              </p>
              <PlanRunBar plan={plan} controls={runControls} />
            </div>
            {plan.nodes.length > 0
              ? <DeliveryGraph plan={plan} lanesOf={shownLanesOf} selectedId={item?.id ?? null} onSelect={select} />
              : <p className="text-xs text-muted-foreground">{t('deliveryMap.project.noItems')}</p>}
            {item && (
              <PlanItemDetail
                plan={plan}
                item={item}
                listed={entriesOf(item).filter((entry) => !lanes.has(entry.lane.key))}
                hasPullRequest={item.pullRequests.length > 0}
                onSelect={select}
                onClose={() => setSelected(null)}
                openerOf={(session) => () => onOpenSession(session.nodeId, session.sessionId)}
                unknown={item.pullRequests.filter((url) => !known.has(normalizePrUrlKey(url)))}
                runControls={runControls}
              >
                {going.map(laneCard)}
              </PlanItemDetail>
            )}
            {entriesOf(plan.root).filter((entry) => lanes.has(entry.lane.key)).map(laneCard)}
          </section>
        );
      })}

      {loose.length > 0 && (
        <section className="space-y-3">
          <h3 className="text-sm font-semibold text-foreground">{t(plans.length > 0 ? 'deliveryMap.graph.loose' : 'deliveryMap.project.going', { count: loose.length })}</h3>
          {data.organizations.length > 0 && <p className="text-xs text-muted-foreground">{t('deliveryMap.project.howTo')}</p>}
          {loose.map(shortLane)}
        </section>
      )}

      {data.others.length > 0 && (
        <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span>{t('deliveryMap.project.others')}</span>
          {data.others.map((root) => <a key={root.url} href={root.url} target="_blank" rel="noopener noreferrer" className={LINK}>#{root.id} {root.title}</a>)}
        </p>
      )}

      {unwatchedCount > 0 && (
        <section className="space-y-3 border-t border-border/60 pt-4" aria-label={t('deliveryMap.project.unwatched', { count: unwatchedCount })}>
          <h3 className="text-sm font-semibold text-foreground">{t('deliveryMap.project.unwatched', { count: unwatchedCount })}</h3>
          <p className="text-xs text-muted-foreground">{t('deliveryMap.project.unwatchedHint')}</p>
          {unwatched.map(shortLane)}
          {others.rows}
        </section>
      )}
    </div>
  );
}

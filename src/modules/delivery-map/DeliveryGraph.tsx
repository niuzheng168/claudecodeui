import { ArrowUpRight, ExternalLink } from 'lucide-react';
import { useId, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { STEP_ICONS, TONE_TEXT, ToneChip } from '@/modules/delivery-map/DeliveryStatus';
import { PlanRunItem, type PlanRunControls } from '@/modules/delivery-map/PlanRun';
import { useStepText } from '@/modules/delivery-map/hooks/useStepText';
import type { DeliveryLane, DeliveryStepId, DeliveryTone } from '@/modules/delivery-map/utils/deliveryLanes';
import { shownStep, stepText, type DeliveryPlan, type ListedLane, type PlanNode, type PlanStatus } from '@/modules/delivery-map/utils/deliveryPlans';
import { cn } from '@/shared/utils';

const PLAN_TONES: Record<PlanStatus, DeliveryTone> = { done: 'done', active: 'active', blocked: 'failed', ready: 'active', new: 'idle', skipped: 'idle' };
const PLAN_MARKS: Record<PlanStatus, string> = { done: '✓', active: '●', blocked: '!', ready: '▷', new: '○', skipped: '–' };
const PLAN_BORDERS: Record<PlanStatus, string> = {
  done: 'border-emerald-500/40',
  active: 'border-sky-500/50',
  blocked: 'border-red-500/60',
  ready: 'border-dashed border-sky-500/60',
  new: 'border-dashed border-border',
  skipped: 'border-dashed border-border opacity-60',
};
/** Once a PR is merged or closed, what had to pass before the merge has nothing left to say. */
const SETTLED_STEPS: DeliveryStepId[][] = [['submit'], ['merge'], ['rollout']];
const OPEN_STEPS: DeliveryStepId[][] = [['submit'], ['checks', 'discussion', 'review'], ['merge'], ['rollout']];
const LINK = 'inline-flex max-w-full items-center gap-1 rounded-sm outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-primary/60';

/** The sign of an item's status, colored by it. */
export function PlanMark({ status }: { status: PlanStatus }) {
  return <span aria-hidden="true" className={cn('font-bold', TONE_TEXT[PLAN_TONES[status]])}>{PLAN_MARKS[status]}</span>;
}

/** Used by a node, the item's details and a lane in short: the step a PR is at, in words. */
export function useLaneText() {
  const { t } = useTranslation();
  const stepText = useStepText();
  return (lane: DeliveryLane): { tone: DeliveryTone; text: string } => {
    if (lane.need) return { tone: 'waiting', text: `${t('deliveryMap.needsYou')} · ${t(`deliveryMap.need.${lane.need.kind}`)}` };
    const at = lane.prState === 'merged' ? (lane.drive?.deploy ? 'rollout' : 'merge')
      : lane.prState === 'closed' ? 'merge'
        : (['submit', 'checks', 'discussion', 'review', 'merge'] as const).find((id) => lane.steps[id].tone !== 'done') ?? 'merge';
    return { tone: lane.steps[at].tone, text: `${t(`deliveryMap.step.${at}`)} · ${stepText(lane.steps[at])}` };
  };
}

/** A PR's way out in one row: an icon per step in its state's color, side by side where the steps are. */
export function StepStrip({ lane }: { lane: DeliveryLane }) {
  const { t } = useTranslation();
  const stepText = useStepText();
  const groups = lane.prState === 'merged' || lane.prState === 'closed' ? SETTLED_STEPS : OPEN_STEPS;
  return (
    <span className="flex items-center" aria-hidden="true">
      {groups.map((group, index) => (
        <span key={group[0]} className="flex items-center">
          {index > 0 && <span className={cn('mx-1 w-3 border-t', groups[index - 1]!.every((id) => lane.steps[id].tone === 'done') ? 'border-emerald-500/60' : 'border-dashed border-border')} />}
          <span className={cn('flex items-center gap-1', group.length > 1 && 'rounded border border-dashed border-border px-1 py-0.5')}>
            {group.map((id) => {
              const Icon = STEP_ICONS[id];
              return (
                <span key={id} title={`${t(`deliveryMap.step.${id}`)}: ${stepText(lane.steps[id])}`}>
                  <Icon className={cn('h-3.5 w-3.5', TONE_TEXT[lane.steps[id].tone], lane.steps[id].working && 'animate-pulse')} />
                </span>
              );
            })}
          </span>
        </span>
      ))}
    </span>
  );
}

type DeliveryGraphProps = {
  plan: DeliveryPlan;
  /** The PRs of an item, the one to show first. */
  lanesOf: (item: { pullRequests: string[] }) => DeliveryLane[];
  selectedId: number | null;
  onSelect: (id: number) => void;
};

/**
 * Rendered by DeliveryMap for each plan this session works on: its work items
 * left to right by what waits for what, side by side where they can run in
 * parallel, each with the way out of its PR. The boxes and arrows come laid
 * out from the Portal; a node opens its item below the graph.
 */
export function DeliveryGraph({ plan, lanesOf, selectedId, onSelect }: DeliveryGraphProps) {
  const { t, i18n } = useTranslation();
  const laneText = useLaneText();
  const marker = `plan-arrow-${useId().replace(/[^a-z0-9]/gi, '')}`;
  const nodes = new Map(plan.nodes.map((node) => [node.id, node]));
  const { width, height, boxes, edges } = plan.layout;

  const node = (item: PlanNode, box: DeliveryPlan['layout']['boxes'][number]) => {
    const [lane, ...more] = lanesOf(item);
    const at = lane ? laneText(lane) : null;
    const step = shownStep(plan, item.id, Boolean(lane));
    const doing = step ? `${step.needsUser ? `${t('deliveryMap.needsYou')} · ` : ''}${stepText(step, t, i18n.language)}` : '';
    const status = t(`deliveryMap.graph.status.${item.status}`);
    const added = plan.run?.status === 'running' && plan.run.steps.get(item.id)?.added ? t('deliveryMap.run.addedShort') : '';
    const owner = item.assignedTo && item.assignedTo !== plan.root.assignedTo ? item.assignedTo : '';
    return (
      <button
        key={item.id}
        type="button"
        onClick={() => onSelect(item.id)}
        aria-pressed={selectedId === item.id}
        aria-label={[`#${item.id} ${item.title}`, status, doing || at?.text].filter(Boolean).join(', ')}
        title={[`#${item.id} ${item.title}`, [item.type, item.state, item.assignedTo].filter(Boolean).join(' · '), lane ? `PR #${lane.pr.number}${lane.pr.repository ? ` · ${lane.pr.repository}` : ''}` : ''].filter(Boolean).join('\n')}
        style={{ left: box.x, top: box.y, width: box.width, height: item.group ? box.head : box.height }}
        className={cn(
          'absolute flex min-w-0 flex-col overflow-hidden rounded-lg text-left outline-none transition-colors hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-primary/60',
          item.group ? 'justify-center px-3' : cn('justify-between border bg-background px-2.5 py-2', PLAN_BORDERS[item.status], (lane?.need || step?.needsUser) && 'border-solid border-amber-500'),
          selectedId === item.id && 'ring-2 ring-primary',
        )}
      >
        <span className={cn('text-xs font-medium leading-snug text-foreground', item.group ? 'truncate' : 'line-clamp-2', item.status === 'skipped' && 'line-through')}>
          <PlanMark status={item.status} /> {item.title}
        </span>
        <span className="block w-full truncate text-[11px] text-muted-foreground">
          {[`#${item.id}`, status, added, owner, lane ? '' : item.pullRequests.length > 0 ? t('deliveryMap.tab.count', { count: item.pullRequests.length }) : ''].filter(Boolean).join(' · ')}
        </span>
        {lane && <StepStrip lane={lane} />}
        {step ? (
          <span className={cn('block w-full truncate text-[11px] font-medium', TONE_TEXT[step.needsUser ? 'waiting' : step.step === 'queued' ? 'idle' : 'active'])} title={step.detail || undefined}>{doing}</span>
        ) : at && (
          <span className={cn('block w-full truncate text-[11px] font-medium', TONE_TEXT[at.tone])}>
            {at.text}{more.length > 0 && ` · +${more.length}`}
          </span>
        )}
      </button>
    );
  };

  return (
    <div className="overflow-x-auto rounded-xl border border-border/70 bg-card p-4" role="group" aria-label={t('deliveryMap.graph.label', { title: plan.root.title })} tabIndex={0}>
      <div className="relative" style={{ width, height }}>
        {boxes.filter((box) => box.head !== undefined && nodes.has(box.id)).map((box) => (
          <div
            key={box.id}
            style={{ left: box.x, top: box.y, width: box.width, height: box.height }}
            className={cn('absolute rounded-lg border border-dashed bg-muted/20', PLAN_BORDERS[nodes.get(box.id)!.status])}
          />
        ))}
        <svg className="pointer-events-none absolute inset-0 overflow-visible" width={width} height={height} aria-hidden="true">
          <defs>
            <marker id={marker} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto">
              <path d="M 0 0 L 8 4 L 0 8 z" className="fill-muted-foreground" />
            </marker>
          </defs>
          {edges.map((edge) => (
            <path
              key={`${edge.from}>${edge.to}`}
              d={edge.path}
              fill="none"
              strokeWidth={1.5}
              strokeDasharray={edge.open ? '4 3' : undefined}
              markerEnd={`url(#${marker})`}
              className={edge.open ? 'stroke-muted-foreground/70' : 'stroke-emerald-500/60'}
            />
          ))}
        </svg>
        {boxes.map((box) => (nodes.has(box.id) ? node(nodes.get(box.id)!, box) : null))}
      </div>
    </div>
  );
}

type PlanItemDetailProps = {
  plan: DeliveryPlan;
  item: PlanNode;
  /** The item's PRs of other sessions, with where they run. */
  listed: ListedLane[];
  /** Whether any of the item's PRs is shown at all. */
  hasPullRequest: boolean;
  onSelect: (id: number) => void;
  onClose: () => void;
  /** Opens a session on this page; null for one this page cannot show, which gets a link instead. */
  openerOf: (session: { nodeId: string; sessionId: string }) => (() => void) | null;
  /** The item's PRs nobody here opened. */
  unknown?: string[];
  /** Changes the plan's run; without them its state is only shown. */
  runControls?: PlanRunControls;
  /** The PRs this page can move on, as lanes. */
  children?: ReactNode;
};

/** Rendered by DeliveryMap below a graph: the item picked in it, what it waits for and what waits for it, and its PRs. */
export function PlanItemDetail({ plan, item, listed, hasPullRequest, onSelect, onClose, openerOf, unknown = [], runControls, children }: PlanItemDetailProps) {
  const { t } = useTranslation();
  const laneText = useLaneText();
  const inside = new Map(plan.nodes.map((node) => [node.id, node]));
  const outside = new Map(plan.outside.map((node) => [node.id, node]));
  const related = (label: string, ids: number[]) => (ids.length === 0 ? null : (
    <p className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs">
      <span className="text-muted-foreground">{label}</span>
      {ids.map((id) => {
        const node = inside.get(id);
        if (node) return <button key={id} type="button" onClick={() => onSelect(id)} className={cn(LINK, 'text-left')}><PlanMark status={node.status} /> {node.title}</button>;
        const other = outside.get(id);
        return other ? <a key={id} href={other.url} target="_blank" rel="noopener noreferrer" className={LINK}><PlanMark status={other.status} /> {other.title}</a> : null;
      })}
    </p>
  ));
  return (
    <section className="space-y-2.5 rounded-xl border border-primary/40 p-3 sm:p-4" aria-label={item.title}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <a href={item.url} target="_blank" rel="noopener noreferrer" className={cn(LINK, 'text-sm font-semibold text-foreground')}>
            <span className="truncate">{item.title}</span>
            <ExternalLink className="h-3 w-3 shrink-0 opacity-50" aria-hidden="true" />
          </a>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {[`#${item.id}`, item.type, t(`deliveryMap.graph.status.${item.status}`), t('deliveryMap.graph.itemState', { state: item.state }), item.assignedTo].filter(Boolean).join(' · ')}
          </p>
        </div>
        <button type="button" onClick={onClose} className="shrink-0 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/60">
          {t('deliveryMap.graph.collapse')}
        </button>
      </div>
      {related(t('deliveryMap.graph.waitsFor'), item.after)}
      {related(t('deliveryMap.graph.before'), plan.nodes.filter((node) => node.after.includes(item.id)).map((node) => node.id))}
      <PlanRunItem plan={plan} item={item} controls={runControls} openerOf={openerOf} onSelect={onSelect} />
      {children}
      {listed.map(({ lane, session }) => {
        const at = laneText(lane);
        const open = session && openerOf(session);
        return (
          <div key={lane.key} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border border-border/70 px-3 py-2 text-xs">
            <a href={lane.pr.url} target="_blank" rel="noopener noreferrer" className={cn(LINK, 'min-w-0 font-medium text-foreground')}>
              <span className="truncate">#{lane.pr.number} {lane.pr.title}</span>
              <ExternalLink className="h-3 w-3 shrink-0 opacity-50" aria-hidden="true" />
            </a>
            <StepStrip lane={lane} />
            <ToneChip tone={at.tone}>{at.text}</ToneChip>
            {session && (open ? (
              <button type="button" onClick={open} className={cn(LINK, 'text-muted-foreground')}>
                {t('deliveryMap.graph.otherSession')}<ArrowUpRight className="h-3 w-3" aria-hidden="true" />
              </button>
            ) : (
              <a href={`/workbench?node=${encodeURIComponent(session.nodeId)}&session=${encodeURIComponent(session.sessionId)}`} target="_blank" rel="noopener noreferrer" className={cn(LINK, 'text-muted-foreground')}>
                {t('deliveryMap.graph.otherSession')}<ArrowUpRight className="h-3 w-3" aria-hidden="true" />
              </a>
            ))}
          </div>
        );
      })}
      {unknown.length > 0 && (
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {unknown.map((url) => (
            <a key={url} href={url} target="_blank" rel="noopener noreferrer" className={LINK}>
              PR #{/(\d+)\/?$/.exec(url)?.[1] ?? ''}<ExternalLink className="h-3 w-3 shrink-0 opacity-50" aria-hidden="true" />
            </a>
          ))}
          <span>{t('deliveryMap.graph.unknownPullRequest')}</span>
        </p>
      )}
      {!hasPullRequest && !item.group && plan.run?.status !== 'running' && <p className="text-xs text-muted-foreground">{t('deliveryMap.graph.noPullRequest')}</p>}
    </section>
  );
}

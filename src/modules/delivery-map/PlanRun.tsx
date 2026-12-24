import { ArrowUpRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { ActionButton } from '@/modules/delivery-map/DeliveryActions';
import { ToneChip } from '@/modules/delivery-map/DeliveryStatus';
import { stepText, type DeliveryPlan, type PlanNode, type PlanRunAction } from '@/modules/delivery-map/utils/deliveryPlans';
import { cn } from '@/shared/utils';

const LINK = 'inline-flex items-center gap-1 rounded-sm outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-primary/60';
const COUNTS = ['working', 'pullRequests', 'queued', 'waiting'] as const;

/** What a page can do with a plan: the project's always, a session's when it is in a project. */
export type PlanRunControls = {
  /** Opens the dialog that starts the plan's run, changes it or has it go on. */
  onOpen: (plan: DeliveryPlan) => void;
  onStop: (plan: DeliveryPlan) => void;
  /** The user's answer for an item whose session needs them. */
  onAct: (plan: DeliveryPlan, itemId: number, action: PlanRunAction) => void;
  /** `<plan>/<item>` of the answer being sent. */
  acting: string | null;
};

type PlanRunBarProps = {
  plan: DeliveryPlan;
  controls?: PlanRunControls;
  /** Why a plan cannot be started from here, on a page without `controls`. */
  unavailable?: string;
  /** Says how many items need the user, on a page whose heading does not. */
  showNeeds?: boolean;
};

/** Rendered in a plan's heading and by the chat's notice: starts 一键全面贯彻, and says how far it is while it runs. */
export function PlanRunBar({ plan, controls, unavailable, showNeeds = false }: PlanRunBarProps) {
  const { t } = useTranslation();
  const { run, counts } = plan;
  const open = (label: string, tone: 'primary' | 'plain' = 'plain') => controls && (
    <ActionButton tone={tone} onClick={() => controls.onOpen(plan)}>{t(`deliveryMap.run.${label}`)}</ActionButton>
  );
  const left = counts.done < counts.total;
  if (!run) {
    if (!left) return null;
    return controls ? <div className="mt-2 flex">{open('start', 'primary')}</div> : unavailable ? <p className="mt-2 text-xs text-muted-foreground">{unavailable}</p> : null;
  }
  if (run.status !== 'running') {
    return (
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-muted-foreground">
        <span>{t(`deliveryMap.run.${run.status}`)}{run.detail && `：${run.detail}`}</span>
        {run.status === 'stopped' ? open('resume', 'primary') : left && open('more', 'primary')}
      </div>
    );
  }
  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg bg-primary/5 px-3 py-2 text-xs">
      <strong className="font-semibold text-foreground">{t('deliveryMap.run.running')}</strong>
      <span className="tabular-nums text-foreground/80">
        {[t('deliveryMap.run.progress', { done: run.counts.done, total: run.counts.total }),
          ...COUNTS.filter((name) => run.counts[name] > 0).map((name) => t(`deliveryMap.run.${name}`, { count: run.counts[name] }))].join(' · ')}
      </span>
      {showNeeds && run.counts.needsUser > 0 && <ToneChip tone="waiting">{t('deliveryMap.needsYou')} {run.counts.needsUser}</ToneChip>}
      {controls && (
        <span className="flex items-center gap-1.5">
          {open('change')}
          <ActionButton onClick={() => controls.onStop(plan)}>{t('deliveryMap.run.stop')}</ActionButton>
        </span>
      )}
      {run.problem && <span className="basis-full text-red-700 dark:text-red-300">{t('deliveryMap.run.problem', { reason: run.problem })}</span>}
    </div>
  );
}

type PlanRunItemProps = {
  plan: DeliveryPlan;
  item: PlanNode;
  controls?: PlanRunControls;
  /** Opens a session on this page; null for one this page cannot show, which gets a link instead. */
  openerOf: (session: { nodeId: string; sessionId: string }) => (() => void) | null;
  onSelect: (id: number) => void;
};

/** Rendered in an item's details: what the plan's run does with it, its session, the answers the user can give, and where it came from when it was not there at the start. */
export function PlanRunItem({ plan, item, controls, openerOf, onSelect }: PlanRunItemProps) {
  const { t, i18n } = useTranslation();
  const step = plan.run?.steps.get(item.id);
  const running = plan.run?.status === 'running';
  if (!step || (!running && !step.session) || (!step.session && ['done', 'skipped', 'excluded'].includes(step.step))) return null;
  const open = step.session && openerOf(step.session);
  const busy = controls?.acting === `${plan.key}/${item.id}`;
  const { added } = step, source = added?.source ? plan.nodes.find((node) => node.id === added.source) : null;
  return (
    <div className={cn('flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg px-3 py-2 text-xs', step.needsUser ? 'bg-amber-500/10' : 'bg-primary/5')}>
      <p className="min-w-0 flex-1 basis-60 break-words">
        <strong className="font-semibold">{t(step.needsUser ? 'deliveryMap.needsYou' : 'deliveryMap.title')}</strong>
        {' '}{stepText(step, t, i18n.language)}
        {step.waitsFor.length > 0 && ` ${step.waitsFor.map((id) => `#${id}`).join(', ')}`}
        {step.detail && <span className="block text-muted-foreground">{step.detail}</span>}
      </p>
      <span className="flex flex-wrap items-center gap-1.5">
        {step.session && (open
          ? <ActionButton onClick={open}>{t('deliveryMap.run.openSession')}</ActionButton>
          : (
            <a href={`/workbench?node=${encodeURIComponent(step.session.nodeId)}&session=${encodeURIComponent(step.session.sessionId)}`} target="_blank" rel="noopener noreferrer" className={cn(LINK, 'text-muted-foreground')}>
              {t('deliveryMap.run.openSession')}<ArrowUpRight className="h-3 w-3" aria-hidden="true" />
            </a>
          ))}
        {running && controls && step.actions.map((action) => (
          <ActionButton key={action} busy={busy} title={t(`deliveryMap.run.${action}Hint`)} onClick={() => controls.onAct(plan, item.id, action)}>
            {t(`deliveryMap.run.${action}`)}
          </ActionButton>
        ))}
      </span>
      {added && (
        <p className="basis-full break-words text-muted-foreground">
          <strong className="font-semibold">{t('deliveryMap.run.added')}</strong> {added.by}
          {added.source && <> · {t('deliveryMap.run.addedFrom')} {source ? <button type="button" className={LINK} title={source.title} onClick={() => onSelect(source.id)}>#{source.id}</button> : `#${added.source}`}</>}
          {added.why && ` · ${added.why}`}
          {added.source && added.needed && ` · ${t('deliveryMap.run.addedNeeded', { id: added.source })}`}
        </p>
      )}
    </div>
  );
}

import { Map as MapIcon, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ActionButton } from '@/modules/delivery-map/DeliveryActions';
import { ToneChip } from '@/modules/delivery-map/DeliveryStatus';
import { useDeliveryPlans } from '@/modules/delivery-map/hooks/useDeliveryPlans';
import type { SessionPullRequestsState } from '@/modules/delivery-map/hooks/useSessionPullRequests';
import { useSessionPlanRuns } from '@/modules/delivery-map/hooks/useSessionPlanRuns';
import type { DeliveryPlan } from '@/modules/delivery-map/utils/deliveryPlans';

/** The plans the user closed the notice of, by their key; for good, as the map still has them. */
const DISMISSED_KEY = 'codey.planRun.dismissed.v1';
const KEPT = 50;

function readDismissed(): string[] {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(DISMISSED_KEY) ?? '[]');
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
  } catch {
    return [];
  }
}

type PlanRunNoticeProps = {
  sessionId: string;
  state: SessionPullRequestsState;
  /** Opens the session's 全面贯彻 view, with the graph. */
  onOpenMap: () => void;
};

/**
 * Rendered by project-workspace above the chat of a session that made a plan
 * (统筹规划): starts it (一键全面贯彻) without leaving the conversation it came
 * from, and says how far it is while it runs. Nothing for any other session.
 */
export default function PlanRunNotice({ sessionId, state, onOpenMap }: PlanRunNoticeProps) {
  const made = useMemo(() => state.plans.map((plan) => `${plan.organization}/${plan.id}`), [state.plans]);
  return made.length > 0 ? <Notice key={sessionId} sessionId={sessionId} made={made} revision={String(state.pullRequests.length)} onOpenMap={onOpenMap} /> : null;
}

function Notice({ sessionId, made, revision, onOpenMap }: { sessionId: string; made: string[]; revision: string; onOpenMap: () => void }) {
  const { t } = useTranslation();
  const { plans, refresh } = useDeliveryPlans(sessionId, revision, made);
  const { controls, dialog, message } = useSessionPlanRuns(sessionId, plans?.projectId ?? '', refresh);
  // Those the user closed; one being carried out is shown again, as it may need them.
  const [dismissed, setDismissed] = useState(readDismissed);
  const dismiss = (plan: DeliveryPlan) => {
    const next = [plan.key, ...readDismissed().filter((key) => key !== plan.key)].slice(0, KEPT);
    setDismissed(next);
    try { window.localStorage.setItem(DISMISSED_KEY, JSON.stringify(next)); } catch { /* Closed for this page only. */ }
  };
  const shown = (plans?.plans ?? []).filter((plan) => made.includes(plan.key) && plan.counts.done < plan.counts.total
    && (plan.run?.status === 'running' || !dismissed.includes(plan.key)));
  if (!controls || (shown.length === 0 && !dialog)) return null;
  return (
    <div className="shrink-0 divide-y divide-border/60 border-b border-border/60 bg-muted/30">
      {shown.map((plan) => {
        const { run, counts } = plan;
        const running = run?.status === 'running';
        const needs = running ? run.counts.needsUser : 0;
        return (
          <section key={plan.key} aria-label={plan.root.title} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-1.5 text-xs sm:px-4">
            <MapIcon className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
            <p className="min-w-0 flex-1 basis-52 truncate text-muted-foreground" title={plan.root.title}>
              <strong className="font-medium text-foreground">{plan.root.title}</strong>
              {' · '}
              {running ? `${t('deliveryMap.run.running')} · ${t('deliveryMap.run.progress', { done: run.counts.done, total: run.counts.total })}`
                : run?.status === 'stopped' ? t('deliveryMap.run.stopped') : t(`deliveryMap.run.${run ? 'noticeMore' : 'notice'}`, { count: counts.total - counts.done })}
            </p>
            {needs > 0 && <ToneChip tone="waiting">{t('deliveryMap.needsYou')} {needs}</ToneChip>}
            <span className="flex items-center gap-1.5">
              {!running && <ActionButton tone="primary" onClick={() => controls.onOpen(plan)}>{t(`deliveryMap.run.${!run ? 'start' : run.status === 'done' ? 'more' : 'resume'}`)}</ActionButton>}
              <ActionButton onClick={onOpenMap}>{t('deliveryMap.run.openMap')}</ActionButton>
              {!running && (
                <button
                  type="button"
                  aria-label={t('deliveryMap.run.dismiss')}
                  title={t('deliveryMap.run.dismiss')}
                  onClick={() => dismiss(plan)}
                  className="flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/60"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              )}
            </span>
          </section>
        );
      })}
      {message && <p role="alert" className="px-3 py-1.5 text-xs text-red-700 dark:text-red-300 sm:px-4">{message}</p>}
      {dialog}
    </div>
  );
}

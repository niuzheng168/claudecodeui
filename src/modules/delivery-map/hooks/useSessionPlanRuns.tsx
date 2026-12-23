import { useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import type { PlanRunControls } from '@/modules/delivery-map/PlanRun';
import { PlanRunDialog, StopPlanRunDialog } from '@/modules/delivery-map/PlanRunDialogs';
import { usePlanRunApi } from '@/modules/delivery-map/hooks/usePlanRunApi';
import type { DeliveryPlan } from '@/modules/delivery-map/utils/deliveryPlans';
import { useNodeTransport } from '@/shared/transport';
import { getCodeySessionAddress } from '@/shared/utils';

type SessionPlanRuns = {
  /** Undefined when plans cannot be carried out from here; `unavailable` says why. */
  controls: PlanRunControls | undefined;
  unavailable: string;
  /** The open dialog, to be rendered by the page. */
  dialog: ReactNode;
  /** What the last stop or answer has to say: that something did not work, or did not stop. */
  message: string;
};

/**
 * Used by a session's map and its chat: starts, changes and stops the runs of
 * its plans (一键全面贯彻). The sessions a run opens work beside this one, and
 * it fills in their settings, so nothing here asks for a machine or a folder.
 * `projectId` is the Codey project the session is in, which a run belongs to;
 * empty when it is in none. `refresh` reads the plans again.
 */
export function useSessionPlanRuns(sessionId: string, projectId: string, refresh: () => void): SessionPlanRuns {
  const { t } = useTranslation();
  const transport = useNodeTransport();
  const nodeId = transport.nodeId !== 'standalone' && transport.isPortalSso
    ? transport.nodeId
    : getCodeySessionAddress(sessionId)?.slice('codey://'.length).split('/')[0] ?? '';
  const session = useMemo(() => (nodeId ? { nodeId, sessionId } : null), [nodeId, sessionId]);
  const api = usePlanRunApi();
  // What went wrong last, until something is changed again.
  const [message, setMessage] = useState('');
  // `<plan>/<item>` of the answer being sent.
  const [acting, setActing] = useState<string | null>(null);
  // The dialog that is open, and its plan.
  const [open, setOpen] = useState<{ kind: 'run' | 'stop'; plan: DeliveryPlan } | null>(null);
  const show = (kind: 'run' | 'stop') => (plan: DeliveryPlan) => {
    setMessage('');
    setOpen({ kind, plan });
  };
  const Shown = open?.kind === 'stop' ? StopPlanRunDialog : PlanRunDialog;
  const dialog = open && (
    <Shown
      projectId={projectId}
      plan={open.plan}
      session={session}
      api={api}
      onNotify={(text, failed) => setMessage(failed ? text : '')}
      onSaved={refresh}
      onClose={() => setOpen(null)}
    />
  );
  const available = Boolean(projectId && session);
  const controls: PlanRunControls = {
    acting,
    onOpen: show('run'),
    onStop: show('stop'),
    onAct: (plan, itemId, action) => {
      if (!plan.run || acting) return;
      setActing(`${plan.key}/${itemId}`);
      setMessage('');
      api.act(projectId, plan.run.id, itemId, action)
        .then(refresh, (error: unknown) => setMessage(t('deliveryMap.run.failed', { id: itemId, reason: error instanceof Error ? error.message : String(error) })))
        .finally(() => setActing(null));
    },
  };
  return { controls: available ? controls : undefined, unavailable: projectId ? '' : t('deliveryMap.run.noProject'), dialog, message };
}

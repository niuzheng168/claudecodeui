import { useCallback, useMemo } from 'react';

import { ProjectDeliveryMap } from '@/modules/delivery-map';
import type { ProjectDeliverySource } from '@/modules/delivery-map';
import { useWorkbenchActions } from '@/modules/workbench-shell/actions';
import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import { sessionKey } from '@/modules/workbench-shell/model';
import { UnwatchedList } from '@/modules/workbench-shell/panels/overview';
import { useWorkbenchKey } from '@/modules/workbench-shell/store';
import type { NodeTransportRegistry } from '@/shared/transport';

export type ProjectDeliveryTabProps = {
  projectId: string;
  portalApi: PortalApiClient;
  registry: NodeTransportRegistry;
  onCountsChange: (counts: { needsYou: number; total: number }) => void;
};

type Session = { nodeId: string; sessionId: string };

/** 全面贯彻, a project page's first tab: its plans as graphs and the pull requests on their way, driven from here. */
export function ProjectDeliveryTab({ projectId, portalApi, registry, onCountsChange }: ProjectDeliveryTabProps) {
  const actions = useWorkbenchActions();
  const nodesById = useWorkbenchKey('nodesById');
  const sessionsByKey = useWorkbenchKey('sessionsByKey');
  const activityByKey = useWorkbenchKey('activityByKey');
  const overview = useWorkbenchKey('overview');
  const unwatchedTree = useWorkbenchKey('unwatchedTree');

  const source = useMemo<ProjectDeliverySource>(() => ({
    pullRequests: (id, refresh) => portalApi.projects.pullRequests(id, { active: true, refresh }),
    plans: (id, refresh) => portalApi.projects.plans(id, { refresh }),
  }), [portalApi]);
  const apiOf = useCallback((nodeId: string) => registry.getTransport(nodeId).api, [registry]);
  const machineName = useCallback((nodeId: string) => nodesById[nodeId]?.name ?? nodeId, [nodesById]);
  const sessionTitle = useCallback(({ nodeId, sessionId }: Session) => {
    const key = sessionKey(nodeId, sessionId);
    return sessionsByKey[key]?.title || activityByKey[key]?.title
      || overview?.unwatched.find((entry) => entry.key === key)?.title || `会话 ${sessionId.slice(0, 8)}`;
  }, [activityByKey, overview, sessionsByKey]);
  const isUnwatched = useCallback(
    ({ nodeId, sessionId }: Session) => Boolean(unwatchedTree[sessionKey(nodeId, sessionId)]),
    [unwatchedTree],
  );
  const unwatchedSessions = useCallback((skip: ReadonlySet<string>) => ({
    count: (overview?.unwatched ?? []).filter((entry) => entry.projectId === projectId && !skip.has(entry.key)).length,
    rows: <UnwatchedList projectId={projectId} skip={skip} />,
  }), [overview, projectId]);

  return (
    <ProjectDeliveryMap
      projectId={projectId}
      source={source}
      apiOf={apiOf}
      machineName={machineName}
      sessionTitle={sessionTitle}
      isUnwatched={isUnwatched}
      onWatch={({ nodeId, sessionId }, watched) => {
        const key = sessionKey(nodeId, sessionId);
        void (watched ? actions.rewatchSession(key) : actions.unwatchSession(key));
      }}
      onOpenSession={actions.openSession}
      onOpenStep={({ nodeId, sessionId }, step) => actions.openSession(nodeId, sessionId, { step })}
      onNotify={(message, action) => actions.notify(message, 'success', action)}
      onCountsChange={onCountsChange}
      unwatchedSessions={unwatchedSessions}
    />
  );
}

import { useContext, useEffect } from 'react';

import { WorkbenchActionsContext } from '@/modules/workbench-shell/actions';
import { useWorkbenchStore } from '@/modules/workbench-shell/store';
import { useNodeTransportRegistry } from '@/shared/transport';

/**
 * Opens the session of a clicked notification. The machine's service worker
 * (`public/sw.js`) found this page open and names itself by its scope, the
 * machine's address; without the answer it opens a page of its own.
 */
export function useNotificationNavigation(): void {
  const store = useWorkbenchStore();
  const registry = useNodeTransportRegistry();
  const actions = useContext(WorkbenchActionsContext);

  useEffect(() => {
    if (!actions || !registry || !('serviceWorker' in navigator)) return undefined;
    const onMessage = (event: MessageEvent) => {
      const { type, scope, sessionId } = (event.data ?? {}) as Record<string, unknown>;
      if (type !== 'notification:navigate' || typeof scope !== 'string') return;
      const nodeId = store.getState().nodeIds.find((id) => registry.getTransport(id).basePath === scope);
      if (!nodeId) return;
      event.ports[0]?.postMessage(true);
      if (typeof sessionId === 'string' && sessionId) actions.openSession(nodeId, sessionId);
      else actions.navigate({ kind: 'machine', nodeId });
    };
    navigator.serviceWorker.addEventListener('message', onMessage);
    return () => navigator.serviceWorker.removeEventListener('message', onMessage);
  }, [actions, registry, store]);
}

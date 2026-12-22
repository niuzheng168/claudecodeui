import { hasWorkbenchDeliveryRequest } from '@/shared/codeyWorkbench';
import type { WorkbenchHostBridge, WorkbenchNewSession } from '@/shared/codeyWorkbench';
import type { WorkspaceRequest } from '@/modules/workbench-shell/workspace/retainedSlots';

/**
 * Hands one listener's kind of request over; a request made before the
 * workspace listens (it is still mounting) waits for it.
 */
function createChannel<Args extends unknown[]>() {
  const listeners = new Set<(...args: Args) => void>();
  let waiting: Args | null = null;
  return {
    send: (...args: Args) => {
      if (listeners.size === 0) {
        waiting = args;
        return;
      }
      for (const listener of [...listeners]) listener(...args);
    },
    drop: () => {
      waiting = null;
    },
    listen: (listener: (...args: Args) => void) => {
      listeners.add(listener);
      if (waiting) {
        const args = waiting;
        waiting = null;
        listener(...args);
      }
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export type SlotRequests = Required<Pick<WorkbenchHostBridge, 'onOpenSession' | 'onNewSession' | 'onOpenSettings'>> & {
  show: (request: WorkspaceRequest) => void;
  openSettings: (tab: string) => void;
};

/** What the shell asks of one mounted workspace, as the Workbench's messages ask a frame. */
export function createSlotRequests(): SlotRequests {
  const openSession = createChannel<[sessionId: string, delivery: boolean]>();
  const newSession = createChannel<[request: WorkbenchNewSession]>();
  const settings = createChannel<[tab?: string]>();
  return {
    onOpenSession: openSession.listen,
    onNewSession: newSession.listen,
    onOpenSettings: settings.listen,
    openSettings: settings.send,
    show: (request) => {
      // Only the last page asked for counts.
      openSession.drop();
      newSession.drop();
      if (request.kind === 'session') {
        openSession.send(request.sessionId, hasWorkbenchDeliveryRequest(request.sessionId));
      } else {
        newSession.send(request.newSession);
      }
    },
  };
}

import {
  createChunkedStore,
  createLiveStateView,
  createPausedStateView,
} from '@/modules/workbench-shell/store';
import type { ChunkedStore, WorkbenchStore } from '@/modules/workbench-shell/store';
import {
  evictRetainedSlots,
  getDefaultSlotLimits,
  isSameWorkspaceTarget,
} from '@/modules/workbench-shell/workspace/retainedSlots';
import type {
  ActiveWorkspaceTarget,
  RetainedSlotLimits,
  RetainedSlotRecord,
  WorkspaceRequest,
} from '@/modules/workbench-shell/workspace/retainedSlots';
import type { WorkbenchDirectories } from '@/shared/codeyWorkbench';
import type { NodeId, NodeTransportRegistry } from '@/shared/transport';
import type { WorkbenchFileContext } from '@/shared/types';

function collectActiveRunNodeIds(
  store: WorkbenchStore,
  registry: NodeTransportRegistry,
  slots: readonly RetainedSlotRecord[],
): Set<NodeId> {
  const result = new Set<NodeId>();
  for (const activity of Object.values(store.getState().activityByKey)) {
    if (activity.state !== 'idle') {
      result.add(activity.nodeId);
    }
  }
  for (const slot of slots) {
    const { nodeId } = slot.entry;
    if (registry.hasTransport(nodeId) && registry.getTransport(nodeId).runBuffer.hasRunningOrWaiting()) {
      result.add(nodeId);
    }
  }
  return result;
}

type SlotManagerState = {
  slots: readonly RetainedSlotRecord[];
};

type ReconcileArgs = {
  target: ActiveWorkspaceTarget | null;
  limits: RetainedSlotLimits;
  directories: WorkbenchDirectories | null;
  files: WorkbenchFileContext | null;
};

export type RetainedSlotManager = {
  store: ChunkedStore<SlotManagerState>;
  /** Puts the target's slot on screen, asks it for what it does not show yet, and drops slots over the limits. */
  reconcile: (args: ReconcileArgs) => void;
  setNodeDirty: (nodeId: NodeId, hasDirtyTabs: boolean) => void;
  /** The session a workspace went to by itself; `null` is a new session page or none. */
  noteSession: (nodeId: NodeId, sessionId: string | null) => void;
  slotOf: (nodeId: NodeId) => RetainedSlotRecord | undefined;
  /** Asks for the machine's settings dialog, in a hidden workspace when it has none yet. */
  openSettings: (nodeId: NodeId, tab: string) => void;
};

/** Which machines' workspaces are mounted, and what each was last asked to show. */
export function createRetainedSlotManager(
  store: WorkbenchStore,
  registry: NodeTransportRegistry,
): RetainedSlotManager {
  const liveView = createLiveStateView(store);
  const dirtyNodeIds = new Set<NodeId>();
  const internalStore = createChunkedStore<SlotManagerState>({ slots: [] });
  let last: ReconcileArgs = { target: null, limits: getDefaultSlotLimits(false), directories: null, files: null };
  let requests = 0;

  /** A machine that left the account takes its workspace, which would go on asking for it. */
  const isGone = (nodeId: NodeId) => {
    const { nodesLoaded, nodesError, nodesById } = store.getState();
    return nodesLoaded && !nodesError && !nodesById[nodeId];
  };

  const slotOf = (nodeId: NodeId) => internalStore.getState().slots.find((slot) => slot.entry.nodeId === nodeId);

  const publish = (slots: readonly RetainedSlotRecord[]) => {
    internalStore.setState({ slots });
    const entries = slots.map((slot) => slot.entry);
    store.setState((prev) => {
      if (
        prev.retainedSlots.length === entries.length
        && prev.retainedSlots.every((item, index) => item === entries[index])
      ) {
        return null;
      }
      return { retainedSlots: entries };
    });
  };

  const patchSlot = (nodeId: NodeId, patch: (slot: RetainedSlotRecord) => RetainedSlotRecord) => {
    publish(internalStore.getState().slots.map((slot) => (slot.entry.nodeId === nodeId ? patch(slot) : slot)));
  };

  const newSlot = (nodeId: NodeId): RetainedSlotRecord => ({
    entry: { slotKey: nodeId, nodeId, sessionId: null, projectId: null, lastActivatedAt: Date.now() },
    isActive: false,
    showSidebar: false,
    view: createPausedStateView(store),
    request: null,
    settings: null,
    directories: null,
    files: null,
  });

  /** What to ask of a slot whose page was just opened; null when it shows it already. */
  const requestFor = (slot: RetainedSlotRecord, target: ActiveWorkspaceTarget): WorkspaceRequest | null => {
    if (target.kind === 'new-session') return { id: ++requests, kind: 'new-session', newSession: target.newSession };
    if (target.kind === 'session' && target.sessionId !== slot.entry.sessionId) {
      return { id: ++requests, kind: 'session', sessionId: target.sessionId };
    }
    return null;
  };

  const activate = (
    slot: RetainedSlotRecord,
    { target, directories, files }: ReconcileArgs & { target: ActiveWorkspaceTarget },
    isTargetNew: boolean,
  ): RetainedSlotRecord => {
    const request = isTargetNew ? requestFor(slot, target) : null;
    const showSidebar = target.kind === 'machine';
    if (slot.isActive && !request && slot.showSidebar === showSidebar
      && slot.directories === directories && slot.files === files) {
      return slot;
    }
    const draft = request?.kind === 'new-session' ? request.newSession : null;
    return {
      ...slot,
      entry: !slot.isActive || request
        ? {
            slotKey: slot.entry.slotKey,
            nodeId: slot.entry.nodeId,
            sessionId: request ? (request.kind === 'session' ? request.sessionId : null) : slot.entry.sessionId,
            projectId: request ? draft?.projectId ?? null : slot.entry.projectId,
            directory: request ? draft?.path : slot.entry.directory,
            lastActivatedAt: Date.now(),
          }
        : slot.entry,
      isActive: true,
      showSidebar,
      view: liveView,
      request: request ?? slot.request,
      directories,
      files,
    };
  };

  const reconcile = (args: ReconcileArgs) => {
    const { target, limits } = args;
    const isTargetNew = !isSameWorkspaceTarget(target, last.target);
    last = args;

    const current = internalStore.getState().slots;
    const there = current.filter((slot) => slot.entry.nodeId === target?.nodeId || !isGone(slot.entry.nodeId));
    const mounted = !target || there.some((slot) => slot.entry.nodeId === target.nodeId)
      ? there
      : [...there, newSlot(target.nodeId)];
    const updated = mounted.map((slot) => {
      if (target && slot.entry.nodeId === target.nodeId) return activate(slot, { ...args, target }, isTargetNew);
      // A slot already in the background keeps its exact reference, so React.memo skips it.
      return slot.isActive ? { ...slot, isActive: false, view: createPausedStateView(store) } : slot;
    });
    const kept = evictRetainedSlots({
      slots: updated,
      activeNodeId: target?.nodeId ?? null,
      dirtyNodeIds,
      activeRunNodeIds: collectActiveRunNodeIds(store, registry, updated),
      limits,
    });
    if (kept.length !== current.length || kept.some((slot, index) => slot !== current[index])) {
      publish(kept);
    }
  };

  return {
    store: internalStore,
    reconcile,
    slotOf,
    setNodeDirty: (nodeId, hasDirtyTabs) => {
      if (dirtyNodeIds.has(nodeId) === hasDirtyTabs) return;
      if (hasDirtyTabs) {
        dirtyNodeIds.add(nodeId);
        return;
      }
      dirtyNodeIds.delete(nodeId);
      // A background slot kept only for its unsaved files may go now.
      reconcile(last);
    },
    noteSession: (nodeId, sessionId) => {
      if (!slotOf(nodeId) || slotOf(nodeId)?.entry.sessionId === sessionId) return;
      patchSlot(nodeId, (slot) => ({ ...slot, entry: { ...slot.entry, sessionId } }));
    },
    openSettings: (nodeId, tab) => {
      if (!slotOf(nodeId)) publish([...internalStore.getState().slots, newSlot(nodeId)]);
      patchSlot(nodeId, (slot) => ({ ...slot, settings: { id: ++requests, tab } }));
    },
  };
}

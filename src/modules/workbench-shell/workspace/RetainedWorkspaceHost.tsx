import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';

import { EmbeddedWorkspace } from '@/modules/project-workspace';
import type { EmbeddedWorkspaceProps } from '@/modules/project-workspace';
import {
  WorkbenchStateViewContext,
  createChunkedStore,
  createLiveStateView,
  createPausedStateView,
  useWorkbenchStore,
} from '@/modules/workbench-shell/store';
import type {
  WorkbenchRoute,
  WorkbenchStore,
} from '@/modules/workbench-shell/store';
import {
  evictRetainedSlots,
  extractWorkspaceTarget,
  getDefaultSlotLimits,
} from '@/modules/workbench-shell/workspace/retainedSlots';
import type {
  ActiveWorkspaceTarget,
  RetainedSlotLimits,
  RetainedSlotRecord,
} from '@/modules/workbench-shell/workspace/retainedSlots';
import type {
  WorkbenchDirectories,
  WorkbenchHostBridge,
  WorkbenchNewSession,
} from '@/shared/codeyWorkbench';
import { useNodeTransportRegistry } from '@/shared/transport';
import type {
  NodeId,
  NodeTransport,
  NodeTransportRegistry,
  WorkbenchRuntimePrincipal,
} from '@/shared/transport';
import type { WorkbenchFileContext } from '@/shared/types';

function collectActiveRunNodeIds(
  store: WorkbenchStore,
  registry: NodeTransportRegistry,
  slots: readonly RetainedSlotRecord[],
): Set<NodeId> {
  const result = new Set<NodeId>();
  const { activityByKey } = store.getState();
  for (const activity of Object.values(activityByKey)) {
    if (activity.status === 'running' || activity.status === 'waiting') {
      result.add(activity.nodeId);
    }
  }
  for (const slot of slots) {
    if (registry.hasTransport(slot.entry.nodeId)) {
      const transport = registry.getTransport(slot.entry.nodeId);
      if (transport.runBuffer.hasRunningOrWaiting()) {
        result.add(slot.entry.nodeId);
      }
    }
  }
  return result;
}

type SlotEventBus = {
  onOpenSession: (listener: (sessionId: string) => void) => () => void;
  onNewSession: (listener: (request: WorkbenchNewSession) => void) => () => void;
  emitOpenSession: (sessionId: string) => void;
  emitNewSession: (request: WorkbenchNewSession) => void;
};

function createSlotEventBus(): SlotEventBus {
  const openSessionListeners = new Set<(sessionId: string) => void>();
  const newSessionListeners = new Set<(request: WorkbenchNewSession) => void>();
  return {
    onOpenSession(listener) {
      openSessionListeners.add(listener);
      return () => {
        openSessionListeners.delete(listener);
      };
    },
    onNewSession(listener) {
      newSessionListeners.add(listener);
      return () => {
        newSessionListeners.delete(listener);
      };
    },
    emitOpenSession(sessionId) {
      for (const listener of openSessionListeners) {
        listener(sessionId);
      }
    },
    emitNewSession(request) {
      for (const listener of newSessionListeners) {
        listener(request);
      }
    },
  };
}

type SlotManagerState = {
  slots: readonly RetainedSlotRecord[];
};

type SyncManagerArgs = {
  target: ActiveWorkspaceTarget | null;
  limits: RetainedSlotLimits;
  directories: WorkbenchDirectories | null;
  files: WorkbenchFileContext | null;
  now?: number;
};

function createRetainedSlotManager(
  store: WorkbenchStore,
  registry: NodeTransportRegistry,
) {
  const liveView = createLiveStateView(store);
  const dirtyNodeIds = new Set<NodeId>();
  const internalStore = createChunkedStore<SlotManagerState>({ slots: [] });
  let lastTargetSignature = '';
  let lastLimits: RetainedSlotLimits = getDefaultSlotLimits(false);
  let lastTarget: ActiveWorkspaceTarget | null = null;
  let lastDirectories: WorkbenchDirectories | null = null;
  let lastFiles: WorkbenchFileContext | null = null;

  const publishStoreSlots = (slots: readonly RetainedSlotRecord[]) => {
    const nextEntries = slots.map((slot) => slot.entry);
    store.setState((prev) => {
      if (
        prev.retainedSlots.length === nextEntries.length
        && prev.retainedSlots.every((item, idx) => item === nextEntries[idx])
      ) {
        return null;
      }
      return { retainedSlots: nextEntries };
    });
  };

  const reconcile = (args: SyncManagerArgs) => {
    const { target, limits, directories, files } = args;
    const now = args.now ?? Date.now();
    lastLimits = limits;
    lastTarget = target;
    lastDirectories = directories;
    lastFiles = files;

    const targetSig = target
      ? `${target.kind}|${target.nodeId}|${target.sessionId ?? ''}|${target.projectId ?? ''}|${target.directory ?? ''}|${target.workbenchProjectId ?? ''}`
      : 'none';
    const targetChanged = targetSig !== lastTargetSignature;
    lastTargetSignature = targetSig;

    const activeNodeId = target?.nodeId ?? null;
    const currentSlots = internalStore.getState().slots;

    let changed = false;
    let foundActive = false;

    const updated: RetainedSlotRecord[] = currentSlots.map((slot) => {
      const isTarget = activeNodeId !== null && slot.entry.nodeId === activeNodeId;
      if (isTarget && target) {
        foundActive = true;
        const isNewSessionBump = targetChanged && target.kind === 'new-session';
        const nextSessionId = target.kind === 'session' ? target.sessionId : null;
        const nextProjectId = target.projectId ?? slot.entry.projectId;
        const nextDirectory = target.directory ?? slot.entry.directory;
        const nextWorkbenchProjectId =
          target.kind === 'new-session'
            ? target.workbenchProjectId
            : slot.workbenchProjectId;

        const entryChanged =
          !slot.isActive
          || slot.entry.sessionId !== nextSessionId
          || slot.entry.projectId !== nextProjectId
          || slot.entry.directory !== nextDirectory
          || isNewSessionBump;

        const contextChanged =
          slot.directories !== directories
          || slot.files !== files
          || slot.workbenchProjectId !== nextWorkbenchProjectId
          || slot.view !== liveView;

        if (!entryChanged && !contextChanged) {
          return slot;
        }

        changed = true;
        return {
          entry: entryChanged
            ? {
                slotKey: slot.entry.slotKey,
                nodeId: slot.entry.nodeId,
                sessionId: nextSessionId,
                projectId: nextProjectId,
                ...(nextDirectory ? { directory: nextDirectory } : {}),
                lastActivatedAt: now,
              }
            : slot.entry,
          isActive: true,
          view: liveView,
          workbenchProjectId: nextWorkbenchProjectId,
          newSessionNonce: isNewSessionBump ? slot.newSessionNonce + 1 : slot.newSessionNonce,
          directories,
          files,
        };
      }

      // Already paused background slot -> keep EXACT reference so React.memo skips it with 0 renders!
      if (!slot.isActive && slot.view.isPaused) {
        return slot;
      }

      // Transitioning active -> background: freeze a stable paused StateView snapshot.
      changed = true;
      return {
        ...slot,
        isActive: false,
        view: createPausedStateView(store),
      };
    });

    if (target && !foundActive) {
      changed = true;
      updated.push({
        entry: {
          slotKey: target.nodeId,
          nodeId: target.nodeId,
          sessionId: target.kind === 'session' ? target.sessionId : null,
          projectId: target.projectId,
          ...(target.directory ? { directory: target.directory } : {}),
          lastActivatedAt: now,
        },
        isActive: true,
        view: liveView,
        workbenchProjectId: target.workbenchProjectId,
        newSessionNonce: target.kind === 'new-session' ? 1 : 0,
        directories,
        files,
      });
    }

    const activeRunNodeIds = collectActiveRunNodeIds(store, registry, updated);
    const evicted = evictRetainedSlots({
      slots: updated,
      activeNodeId,
      dirtyNodeIds,
      activeRunNodeIds,
      limits,
    });

    if (evicted.length !== updated.length) {
      changed = true;
    }

    if (!changed) {
      return;
    }

    internalStore.setState({ slots: evicted });
    publishStoreSlots(evicted);
  };

  const setNodeDirty = (nodeId: NodeId, hasDirtyTabs: boolean) => {
    const wasDirty = dirtyNodeIds.has(nodeId);
    if (wasDirty === hasDirtyTabs) return;
    if (hasDirtyTabs) {
      dirtyNodeIds.add(nodeId);
    } else {
      dirtyNodeIds.delete(nodeId);
      // Re-run eviction check when a previously-protected background slot becomes clean.
      reconcile({
        target: lastTarget,
        limits: lastLimits,
        directories: lastDirectories,
        files: lastFiles,
      });
    }
  };

  return {
    store: internalStore,
    reconcile,
    setNodeDirty,
  };
}

type RetainedSlotFrameProps = {
  slot: RetainedSlotRecord;
  transport: NodeTransport;
  portalPrincipal: WorkbenchRuntimePrincipal | null;
  isMobile: boolean;
  onChooseDirectory?: (index: number) => void;
  onSessionNavigate?: (
    nodeId: string,
    sessionId: string | null,
    options?: { replace?: boolean },
  ) => void;
  onEditorDirtyStateChange: (nodeId: NodeId, hasDirtyTabs: boolean) => void;
  onEmbeddedMenuClick?: () => void;
  onSlotReadyChange?: (nodeId: NodeId, ready: boolean) => void;
  renderWorkspace?: (props: EmbeddedWorkspaceProps) => ReactNode;
};

function RetainedSlotFrame({
  slot,
  transport,
  portalPrincipal,
  isMobile,
  onChooseDirectory,
  onSessionNavigate,
  onEditorDirtyStateChange,
  onEmbeddedMenuClick,
  onSlotReadyChange,
  renderWorkspace,
}: RetainedSlotFrameProps) {
  const { nodeId, sessionId, projectId, directory } = slot.entry;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const savedScrollTopRef = useRef<number | null>(null);
  const wasActiveRef = useRef<boolean>(slot.isActive);
  const prevSessionIdRef = useRef<string | null>(sessionId);
  const prevNewSessionNonceRef = useRef<number>(slot.newSessionNonce);
  const [eventBus] = useState<SlotEventBus>(() => createSlotEventBus());

  const handleDirtyChange = useCallback(
    (hasDirtyTabs: boolean) => {
      onEditorDirtyStateChange(nodeId, hasDirtyTabs);
    },
    [nodeId, onEditorDirtyStateChange],
  );

  const handleReadyChange = useCallback(
    (ready: boolean) => {
      onSlotReadyChange?.(nodeId, ready);
    },
    [nodeId, onSlotReadyChange],
  );

  const hostBridge = useMemo<WorkbenchHostBridge>(
    () => ({
      directories: slot.directories,
      files: slot.files,
      onChooseDirectory,
      onOpenSession: eventBus.onOpenSession,
      onNewSession: eventBus.onNewSession,
      onReadyChange: handleReadyChange,
    }),
    [
      slot.directories,
      slot.files,
      onChooseDirectory,
      eventBus,
      handleReadyChange,
    ],
  );

  // Preserve and restore `.chat-messages-pane` scroll position across visibility flips.
  useLayoutEffect(() => {
    const container = containerRef.current;
    const wasActive = wasActiveRef.current;
    wasActiveRef.current = slot.isActive;
    if (!container) return undefined;

    if (wasActive && !slot.isActive) {
      const pane = container.querySelector<HTMLElement>('.chat-messages-pane');
      if (pane) {
        savedScrollTopRef.current = pane.scrollTop;
      }
      return undefined;
    }

    if (!wasActive && slot.isActive && savedScrollTopRef.current !== null) {
      const targetScroll = savedScrollTopRef.current;
      const restore = () => {
        const pane = container.querySelector<HTMLElement>('.chat-messages-pane');
        if (pane) {
          pane.scrollTop = targetScroll;
        }
      };
      restore();
      const rafId =
        typeof requestAnimationFrame === 'function' ? requestAnimationFrame(restore) : null;
      return () => {
        if (rafId !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(rafId);
        }
      };
    }

    return undefined;
  }, [slot.isActive]);

  // Notify an already-mounted slot when switching to another session on the same machine.
  useEffect(() => {
    const prev = prevSessionIdRef.current;
    prevSessionIdRef.current = sessionId;
    if (!slot.isActive || !sessionId || sessionId === prev) {
      return;
    }
    eventBus.emitOpenSession(sessionId);
  }, [eventBus, sessionId, slot.isActive]);

  // Notify an already-mounted slot when asked to start a new session in a project directory.
  useEffect(() => {
    const prevNonce = prevNewSessionNonceRef.current;
    prevNewSessionNonceRef.current = slot.newSessionNonce;
    if (!slot.isActive || slot.newSessionNonce === prevNonce || !projectId) {
      return;
    }
    const request: WorkbenchNewSession = {
      projectId,
      path: directory ?? '',
      name: directory ? directory.split(/[\\/]/).filter(Boolean).pop() ?? directory : projectId,
      ...(slot.workbenchProjectId ? { workbenchProjectId: slot.workbenchProjectId } : {}),
    };
    eventBus.emitNewSession(request);
  }, [directory, eventBus, projectId, slot.isActive, slot.newSessionNonce, slot.workbenchProjectId]);

  const workspaceProps: EmbeddedWorkspaceProps = {
    nodeId,
    transport,
    portalPrincipal,
    activeSessionId: sessionId,
    initialProjectId: projectId,
    initialWorkbenchProjectId: slot.workbenchProjectId ?? null,
    isMobile,
    hostBridge,
    editorPersistenceScopeKey: `node:${nodeId}`,
    onEditorDirtyStateChange: handleDirtyChange,
    onSessionNavigate,
    onEmbeddedMenuClick,
  };

  return (
    <div
      ref={containerRef}
      className="wb-retained-slot relative h-full w-full flex-col overflow-hidden"
      style={{ display: slot.isActive ? 'flex' : 'none' }}
      aria-hidden={!slot.isActive}
      data-testid={`retained-slot-${nodeId}`}
      data-retained-slot-node={nodeId}
      data-retained-slot-active={slot.isActive ? 'true' : 'false'}
      data-retained-slot-paused={slot.view.isPaused ? 'true' : 'false'}
    >
      <WorkbenchStateViewContext.Provider value={slot.view}>
        {renderWorkspace ? renderWorkspace(workspaceProps) : <EmbeddedWorkspace {...workspaceProps} />}
      </WorkbenchStateViewContext.Provider>
    </div>
  );
}

const MemoizedRetainedSlotFrame = memo(RetainedSlotFrame);

export type RetainedWorkspaceHostProps = {
  route: WorkbenchRoute;
  portalPrincipal: WorkbenchRuntimePrincipal | null;
  isMobile: boolean;
  directories?: WorkbenchDirectories | null;
  files?: WorkbenchFileContext | null;
  limits?: RetainedSlotLimits;
  onChooseDirectory?: (index: number) => void;
  onSessionNavigate?: (
    nodeId: string,
    sessionId: string | null,
    options?: { replace?: boolean },
  ) => void;
  onEmbeddedMenuClick?: () => void;
  onSlotReadyChange?: (nodeId: NodeId, ready: boolean) => void;
  /** Optional custom workspace renderer for isolated unit tests. */
  renderWorkspace?: (props: EmbeddedWorkspaceProps) => ReactNode;
};

/**
 * Zero-iframe retained workspace host for Unified React Shell.
 *
 * Mounts one native React `EmbeddedWorkspace` per visited remote machine (`nodeId`),
 * keeps background slots hidden via `display: none` with a paused `WorkbenchStateView`
 * (0 background re-renders), preserves chat scroll position across switches, and
 * applies LRU eviction with strict protection for active runs and unsaved editor tabs.
 */
function useRequiredNodeTransportRegistry(): NodeTransportRegistry {
  const registry = useNodeTransportRegistry();
  if (!registry) {
    throw new Error('RetainedWorkspaceHost must be rendered inside NodeTransportRegistryProvider');
  }
  return registry;
}

export function RetainedWorkspaceHost({
  route,
  portalPrincipal,
  isMobile,
  directories = null,
  files = null,
  limits,
  onChooseDirectory,
  onSessionNavigate,
  onEmbeddedMenuClick,
  onSlotReadyChange,
  renderWorkspace,
}: RetainedWorkspaceHostProps) {
  const store = useWorkbenchStore();
  const registry = useRequiredNodeTransportRegistry();
  const effectiveLimits = useMemo(
    () => limits ?? getDefaultSlotLimits(isMobile),
    [isMobile, limits],
  );
  const target = useMemo(() => extractWorkspaceTarget(route), [route]);

  const [manager] = useState(() => createRetainedSlotManager(store, registry));

  const subscribeSlots = useCallback(
    (onStoreChange: () => void) => manager.store.subscribeKeys(['slots'], onStoreChange),
    [manager],
  );
  const getSlotsSnapshot = useCallback(() => manager.store.getState().slots, [manager]);
  const slots = useSyncExternalStore(subscribeSlots, getSlotsSnapshot, getSlotsSnapshot);

  // Sync active node in the shared NodeTransportRegistry (drives WS pool priority & fallback basePath).
  useEffect(() => {
    registry.setActiveNode(target?.nodeId ?? null);
  }, [registry, target?.nodeId]);

  // Reconcile retained slots on route / limits / host context changes.
  useEffect(() => {
    manager.reconcile({
      target,
      limits: effectiveLimits,
      directories,
      files,
    });
  }, [directories, effectiveLimits, files, manager, target]);

  const handleEditorDirtyStateChange = useCallback(
    (nodeId: NodeId, hasDirtyTabs: boolean) => {
      manager.setNodeDirty(nodeId, hasDirtyTabs);
    },
    [manager],
  );

  const hasVisibleSlot = target !== null;

  return (
    <div
      className="wb-retained-workspace-host relative h-full w-full flex-col overflow-hidden"
      style={{ display: hasVisibleSlot ? 'flex' : 'none' }}
      aria-hidden={!hasVisibleSlot}
      data-testid="retained-workspace-host"
      data-active-node={target?.nodeId ?? ''}
    >
      {slots.map((slot) => {
        const nodeMeta = store.getState().nodesById[slot.entry.nodeId];
        const transport = registry.getTransport(slot.entry.nodeId, {
          nodeName: nodeMeta?.name,
        });
        return (
          <MemoizedRetainedSlotFrame
            key={slot.entry.slotKey}
            slot={slot}
            transport={transport}
            portalPrincipal={portalPrincipal}
            isMobile={isMobile}
            onChooseDirectory={onChooseDirectory}
            onSessionNavigate={onSessionNavigate}
            onEditorDirtyStateChange={handleEditorDirtyStateChange}
            onEmbeddedMenuClick={onEmbeddedMenuClick}
            onSlotReadyChange={onSlotReadyChange}
            renderWorkspace={renderWorkspace}
          />
        );
      })}
    </div>
  );
}

export default RetainedWorkspaceHost;

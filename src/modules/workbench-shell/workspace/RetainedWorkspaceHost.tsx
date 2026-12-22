import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';

import { EmbeddedWorkspace } from '@/modules/project-workspace';
import type { EmbeddedWorkspaceProps, WorkspaceNavigation } from '@/modules/project-workspace';
import {
  WorkbenchStateViewContext,
  useWorkbenchStore,
} from '@/modules/workbench-shell/store';
import type { WorkbenchRoute } from '@/modules/workbench-shell/store';
import { onOpenNodeSettings } from '@/modules/workbench-shell/workspace/nodeSettings';
import {
  extractWorkspaceTarget,
  getDefaultSlotLimits,
} from '@/modules/workbench-shell/workspace/retainedSlots';
import type { RetainedSlotLimits, RetainedSlotRecord } from '@/modules/workbench-shell/workspace/retainedSlots';
import { createRetainedSlotManager } from '@/modules/workbench-shell/workspace/slotManager';
import { createSlotRequests } from '@/modules/workbench-shell/workspace/slotRequests';
import { useNotificationNavigation } from '@/modules/workbench-shell/workspace/useNotificationNavigation';
import type { WorkbenchDirectories, WorkbenchHostBridge } from '@/shared/codeyWorkbench';
import { useNodeTransportRegistry } from '@/shared/transport';
import type {
  NodeId,
  NodeTransport,
  NodeTransportRegistry,
  WorkbenchRuntimePrincipal,
} from '@/shared/transport';
import type { WorkbenchFileContext } from '@/shared/types';

type RetainedSlotFrameProps = {
  slot: RetainedSlotRecord;
  transport: NodeTransport;
  portalPrincipal: WorkbenchRuntimePrincipal | null;
  isMobile: boolean;
  onChooseDirectory?: (index: number) => void;
  onSessionNavigate: NonNullable<EmbeddedWorkspaceProps['onSessionNavigate']>;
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
  const { request, settings, isActive } = slot;
  const { nodeId, sessionId } = slot.entry;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const savedScrollRef = useRef<{ sessionId: string | null; top: number } | null>(null);
  const wasActiveRef = useRef(isActive);
  const [requests] = useState(createSlotRequests);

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
      onOpenSession: requests.onOpenSession,
      onNewSession: requests.onNewSession,
      onOpenSettings: requests.onOpenSettings,
      onReadyChange: handleReadyChange,
    }),
    [slot.directories, slot.files, onChooseDirectory, requests, handleReadyChange],
  );

  // The workspace opens on the session of its first request by itself
  // (`activeSessionId`). In the layout phase, so a mounted one switches before
  // the session it showed last is painted.
  const shownRequestRef = useRef(request?.kind === 'session' ? request : null);
  useLayoutEffect(() => {
    if (!request || shownRequestRef.current === request) return;
    shownRequestRef.current = null;
    savedScrollRef.current = null;
    requests.show(request);
  }, [request, requests]);

  useEffect(() => {
    if (settings) requests.openSettings(settings.tab);
  }, [requests, settings]);

  // A hidden pane may lose its scroll position; the conversation comes back where the user left it.
  useLayoutEffect(() => {
    const wasActive = wasActiveRef.current;
    wasActiveRef.current = isActive;
    const pane = () => containerRef.current?.querySelector<HTMLElement>('.chat-messages-pane');

    if (wasActive && !isActive) {
      const top = pane()?.scrollTop;
      savedScrollRef.current = top === undefined ? null : { sessionId, top };
      return undefined;
    }
    const saved = savedScrollRef.current;
    if (wasActive || !isActive || !saved || saved.sessionId !== sessionId) {
      return undefined;
    }
    const restore = () => {
      const element = pane();
      if (element) element.scrollTop = saved.top;
    };
    restore();
    const frame = requestAnimationFrame(restore);
    return () => cancelAnimationFrame(frame);
  }, [isActive, sessionId]);

  const workspaceProps: EmbeddedWorkspaceProps = {
    nodeId,
    transport,
    portalPrincipal,
    activeSessionId: sessionId,
    isMobile,
    isVisible: isActive,
    showSidebar: slot.showSidebar,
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
      style={{ display: isActive ? 'flex' : 'none' }}
      hidden={!isActive}
      aria-hidden={!isActive}
      data-testid={`retained-slot-${nodeId}`}
      data-retained-slot-node={nodeId}
      data-retained-slot-active={isActive ? 'true' : 'false'}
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
  /**
   * The workspace on screen went somewhere the route does not say yet: a draft
   * became a session, a link opened another one, or (`null`) it shows the new
   * session page of `navigation.draft`. A machine's whole workspace moves
   * without it; `retainedSlots` in the store has the session it shows.
   */
  onSessionNavigate?: (nodeId: string, sessionId: string | null, navigation: WorkspaceNavigation) => void;
  /** A draft became a session after the user left its page, which stays as it is; `workbenchProjectId` is the project it was for. */
  onBackgroundSession?: (nodeId: string, sessionId: string, workbenchProjectId: string | null) => void;
  onEmbeddedMenuClick?: () => void;
  onSlotReadyChange?: (nodeId: NodeId, ready: boolean) => void;
  /** Optional custom workspace renderer for isolated unit tests. */
  renderWorkspace?: (props: EmbeddedWorkspaceProps) => ReactNode;
};

function useRequiredNodeTransportRegistry(): NodeTransportRegistry {
  const registry = useNodeTransportRegistry();
  if (!registry) {
    throw new Error('RetainedWorkspaceHost must be rendered inside NodeTransportRegistryProvider');
  }
  return registry;
}

/**
 * Zero-iframe retained workspace host for Unified React Shell.
 *
 * Mounts one native React `EmbeddedWorkspace` per visited remote machine (`nodeId`),
 * keeps background slots hidden via `display: none` with a paused `WorkbenchStateView`
 * (0 background re-renders), preserves chat scroll position across switches, and
 * applies LRU eviction with strict protection for active runs and unsaved editor tabs.
 */
export function RetainedWorkspaceHost({
  route,
  portalPrincipal,
  isMobile,
  directories = null,
  files = null,
  limits,
  onChooseDirectory,
  onSessionNavigate,
  onBackgroundSession,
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

  // The machine on screen keeps its socket when the pool has too many.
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

  useEffect(() => onOpenNodeSettings(manager.openSettings), [manager]);
  useNotificationNavigation();

  const targetRef = useRef(target);
  const navigateRef = useRef({ onSessionNavigate, onBackgroundSession });
  useLayoutEffect(() => {
    targetRef.current = target;
    navigateRef.current = { onSessionNavigate, onBackgroundSession };
  }, [onBackgroundSession, onSessionNavigate, target]);

  const handleSessionNavigate = useCallback(
    (nodeId: NodeId, sessionId: string | null, navigation: WorkspaceNavigation) => {
      const slot = manager.slotOf(nodeId);
      const page = targetRef.current;
      manager.noteSession(nodeId, sessionId);
      if (!slot || page?.nodeId !== nodeId) {
        // Not on screen, so the page stays; a draft sent before the user left starts its session now.
        if (sessionId && slot?.request?.kind === 'new-session' && !slot.entry.sessionId) {
          navigateRef.current.onBackgroundSession?.(nodeId, sessionId, slot.request.newSession.workbenchProjectId ?? null);
        }
        return;
      }
      const isThere = page.kind === 'machine'
        || (page.kind === 'session' && page.sessionId === sessionId)
        || (page.kind === 'new-session' && !sessionId && page.newSession.projectId === navigation.draft?.projectId);
      if (!isThere) navigateRef.current.onSessionNavigate?.(nodeId, sessionId, navigation);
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
            onSessionNavigate={handleSessionNavigate}
            onEditorDirtyStateChange={manager.setNodeDirty}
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

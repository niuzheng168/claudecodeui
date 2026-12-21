import type { RetainedSlotEntry, WorkbenchRoute, WorkbenchStateView, WorkbenchStoreState } from '@/modules/workbench-shell/store';
import type { WorkbenchDirectories } from '@/shared/codeyWorkbench';
import type { NodeId } from '@/shared/transport';
import type { WorkbenchFileContext } from '@/shared/types';

export const DEFAULT_DESKTOP_SOFT_MAX = 8;
export const DEFAULT_DESKTOP_HARD_MAX = 12;
export const DEFAULT_MOBILE_SOFT_MAX = 3;
export const DEFAULT_MOBILE_HARD_MAX = 5;

export type RetainedSlotLimits = {
  softMax: number;
  hardMax: number;
};

export type ActiveWorkspaceTarget = {
  kind: 'session' | 'new-session';
  nodeId: NodeId;
  sessionId: string | null;
  projectId: string | null;
  directory?: string;
  workbenchProjectId?: string;
};

export type RetainedSlotRecord = {
  entry: RetainedSlotEntry;
  isActive: boolean;
  view: WorkbenchStateView<WorkbenchStoreState>;
  workbenchProjectId?: string;
  newSessionNonce: number;
  directories: WorkbenchDirectories | null;
  files: WorkbenchFileContext | null;
};

export function extractWorkspaceTarget(route: WorkbenchRoute): ActiveWorkspaceTarget | null {
  if (route.kind === 'session') {
    return {
      kind: 'session',
      nodeId: route.nodeId,
      sessionId: route.sessionId,
      projectId: route.projectId ?? null,
    };
  }
  if (route.kind === 'new-session') {
    return {
      kind: 'new-session',
      nodeId: route.nodeId,
      sessionId: null,
      projectId: route.projectId ?? null,
      directory: route.directory,
      workbenchProjectId: route.workbenchProjectId,
    };
  }
  return null;
}

export function getDefaultSlotLimits(isMobile: boolean): RetainedSlotLimits {
  return isMobile
    ? { softMax: DEFAULT_MOBILE_SOFT_MAX, hardMax: DEFAULT_MOBILE_HARD_MAX }
    : { softMax: DEFAULT_DESKTOP_SOFT_MAX, hardMax: DEFAULT_DESKTOP_HARD_MAX };
}

export type EvictRetainedSlotsInput<T extends { entry: RetainedSlotEntry }> = {
  slots: readonly T[];
  activeNodeId: NodeId | null;
  dirtyNodeIds: ReadonlySet<NodeId>;
  activeRunNodeIds: ReadonlySet<NodeId>;
  limits: RetainedSlotLimits;
};

/**
 * Pure LRU eviction selector for retained per-node workspace slots.
 *
 * Guarantees:
 * 1. Never evicts `activeNodeId`.
 * 2. Never evicts any node with unsaved dirty editor tabs (`dirtyNodeIds`).
 * 3. Above `softMax`: evicts oldest unprotected background slots (no dirty tabs, no active runs).
 * 4. Above `hardMax`: if still over cap due to active background runs, evicts oldest
 *    active-run slots without dirty editor tabs until `<= hardMax` or only active + dirty remain.
 */
export function evictRetainedSlots<T extends { entry: RetainedSlotEntry }>({
  slots,
  activeNodeId,
  dirtyNodeIds,
  activeRunNodeIds,
  limits,
}: EvictRetainedSlotsInput<T>): T[] {
  const softMax = Math.max(1, limits.softMax);
  const hardMax = Math.max(softMax, limits.hardMax);

  if (slots.length <= softMax) {
    return [...slots];
  }

  const evicted = new Set<NodeId>();
  let remainingCount = slots.length;

  const isProtected = (nodeId: NodeId) =>
    nodeId === activeNodeId || dirtyNodeIds.has(nodeId);

  // Pass 1: Evict oldest unprotected background slots until <= softMax.
  const unprotected = slots
    .filter(
      (slot) =>
        !isProtected(slot.entry.nodeId) && !activeRunNodeIds.has(slot.entry.nodeId),
    )
    .sort((a, b) => a.entry.lastActivatedAt - b.entry.lastActivatedAt);

  for (const candidate of unprotected) {
    if (remainingCount <= softMax) break;
    evicted.add(candidate.entry.nodeId);
    remainingCount -= 1;
  }

  // Pass 2: If still above hardMax, evict oldest active-run background slots (never dirty or active).
  if (remainingCount > hardMax) {
    const activeRunBackground = slots
      .filter(
        (slot) =>
          !evicted.has(slot.entry.nodeId)
          && !isProtected(slot.entry.nodeId)
          && activeRunNodeIds.has(slot.entry.nodeId),
      )
      .sort((a, b) => a.entry.lastActivatedAt - b.entry.lastActivatedAt);

    for (const candidate of activeRunBackground) {
      if (remainingCount <= hardMax) break;
      evicted.add(candidate.entry.nodeId);
      remainingCount -= 1;
    }
  }

  if (evicted.size === 0) {
    return [...slots];
  }

  return slots.filter((slot) => !evicted.has(slot.entry.nodeId));
}

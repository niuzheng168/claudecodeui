import type { RetainedSlotEntry, WorkbenchRoute, WorkbenchStateView, WorkbenchStoreState } from '@/modules/workbench-shell/store';
import type { WorkbenchDirectories, WorkbenchNewSession } from '@/shared/codeyWorkbench';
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

/** The page of a machine the shell is at. */
export type ActiveWorkspaceTarget =
  | { kind: 'session'; nodeId: NodeId; sessionId: string }
  | { kind: 'new-session'; nodeId: NodeId; newSession: WorkbenchNewSession }
  | { kind: 'machine'; nodeId: NodeId };

/** What a workspace is asked to show. Each has its own `id`, so asking for the same draft again starts a fresh one. */
export type WorkspaceRequest =
  | { id: number; kind: 'session'; sessionId: string }
  | { id: number; kind: 'new-session'; newSession: WorkbenchNewSession };

export type RetainedSlotRecord = {
  /** Its `sessionId` is the session the workspace shows, wherever it went by itself. */
  entry: RetainedSlotEntry;
  isActive: boolean;
  /** The machine's whole workspace, with its own sidebar. */
  showSidebar: boolean;
  view: WorkbenchStateView<WorkbenchStoreState>;
  request: WorkspaceRequest | null;
  /** Asks for the machine's settings dialog at one of its pages. */
  settings: { id: number; tab: string } | null;
  directories: WorkbenchDirectories | null;
  files: WorkbenchFileContext | null;
};

export function extractWorkspaceTarget(route: WorkbenchRoute): ActiveWorkspaceTarget | null {
  switch (route.kind) {
    case 'session':
      return { kind: 'session', nodeId: route.nodeId, sessionId: route.sessionId };
    case 'new-session':
      return {
        kind: 'new-session',
        nodeId: route.nodeId,
        newSession: {
          projectId: route.projectId,
          path: route.directory,
          name: route.name || route.directory.split(/[\\/]/).filter(Boolean).pop() || route.directory,
          ...(route.workbenchProjectId ? { workbenchProjectId: route.workbenchProjectId } : {}),
        },
      };
    case 'machine':
      return { kind: 'machine', nodeId: route.nodeId };
    default:
      return null;
  }
}

/** Whether two routes are the same page, so a slot is not asked for it twice. */
export function isSameWorkspaceTarget(left: ActiveWorkspaceTarget | null, right: ActiveWorkspaceTarget | null): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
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

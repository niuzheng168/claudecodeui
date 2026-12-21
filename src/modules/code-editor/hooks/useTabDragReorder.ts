import { useCallback, useEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent, RefObject } from 'react';

import type { EditorTab, EditorTabId } from '@/modules/code-editor/types/editorTabs';

const DRAG_THRESHOLD_PX = 5;
const EDGE_SCROLL_ZONE_PX = 24;
const EDGE_SCROLL_STEP_PX = 6;

export type TabDropIndicator = {
  targetTabId: EditorTabId;
  edge: 'left' | 'right';
};

type UseTabDragReorderOptions = {
  tabs: readonly EditorTab[];
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  onReorderTab: (tabId: EditorTabId, targetIndex: number) => void;
};

type DragSession = {
  tabId: EditorTabId;
  isPinned: boolean;
  startX: number;
  startY: number;
  active: boolean;
  insertIndex: number;
  lastClientX: number;
};

function getPinnedCount(tabs: readonly EditorTab[]): number {
  let count = 0;
  for (const tab of tabs) {
    if (tab.isPinned) count += 1;
    else break;
  }
  return count;
}

/**
 * Zero-dependency Pointer Events tab drag-to-reorder hook:
 * - 5px movement threshold so clicks and double-clicks are never blocked
 * - Strict partition isolation (pinned tabs stay in pinned prefix; unpinned stay after)
 * - 2px drop indicator calculation and edge auto-scrolling
 */
export function useTabDragReorder({
  tabs,
  scrollContainerRef,
  onReorderTab,
}: UseTabDragReorderOptions) {
  const [draggingTabId, setDraggingTabId] = useState<EditorTabId | null>(null);
  const [dropIndicator, setDropIndicator] = useState<TabDropIndicator | null>(null);

  const tabsRef = useRef(tabs);
  const onReorderTabRef = useRef(onReorderTab);
  const sessionRef = useRef<DragSession | null>(null);
  const suppressClickRef = useRef(false);
  const autoScrollFrameRef = useRef<number | null>(null);

  useEffect(() => {
    tabsRef.current = tabs;
    onReorderTabRef.current = onReorderTab;
  }, [onReorderTab, tabs]);

  const stopAutoScroll = useCallback(() => {
    if (autoScrollFrameRef.current !== null) {
      cancelAnimationFrame(autoScrollFrameRef.current);
      autoScrollFrameRef.current = null;
    }
  }, []);

  const computeDropSlot = useCallback(
    (clientX: number, isPinned: boolean): { insertIndex: number; indicator: TabDropIndicator | null } => {
      const currentTabs = tabsRef.current;
      const container = scrollContainerRef.current;
      const pinnedCount = getPinnedCount(currentTabs);
      const minIndex = isPinned ? 0 : pinnedCount;
      const maxIndex = isPinned ? Math.max(0, pinnedCount - 1) : Math.max(0, currentTabs.length - 1);

      if (!container || currentTabs.length === 0 || minIndex > maxIndex) {
        return { insertIndex: minIndex, indicator: null };
      }

      const nodes = Array.from(
        container.querySelectorAll<HTMLElement>('[data-editor-tab-id]'),
      );
      if (nodes.length === 0) {
        return { insertIndex: minIndex, indicator: null };
      }

      // Only measure tabs inside the dragged tab's own partition.
      const partitionNodes: Array<{ index: number; tabId: EditorTabId; rect: DOMRect }> = [];
      for (const node of nodes) {
        const id = node.dataset.editorTabId;
        if (!id) continue;
        const index = currentTabs.findIndex((tab) => tab.id === id);
        if (index < minIndex || index > maxIndex) continue;
        partitionNodes.push({ index, tabId: id, rect: node.getBoundingClientRect() });
      }

      if (partitionNodes.length === 0) {
        return { insertIndex: minIndex, indicator: null };
      }

      for (let i = 0; i < partitionNodes.length; i += 1) {
        const entry = partitionNodes[i];
        const midpoint = entry.rect.left + entry.rect.width / 2;
        if (clientX < midpoint) {
          return {
            insertIndex: entry.index,
            indicator: { targetTabId: entry.tabId, edge: 'left' },
          };
        }
      }

      const last = partitionNodes[partitionNodes.length - 1];
      return {
        insertIndex: last.index,
        indicator: { targetTabId: last.tabId, edge: 'right' },
      };
    },
    [scrollContainerRef],
  );

  const finishDrag = useCallback(
    (commit: boolean) => {
      stopAutoScroll();
      const session = sessionRef.current;
      sessionRef.current = null;
      document.body.style.userSelect = '';

      if (!session) {
        return;
      }

      setDraggingTabId(null);
      setDropIndicator(null);

      if (session.active) {
        suppressClickRef.current = true;
        // Clear click suppression after the current event tick finishes.
        setTimeout(() => {
          suppressClickRef.current = false;
        }, 0);

        if (commit) {
          onReorderTabRef.current(session.tabId, session.insertIndex);
        }
      }
    },
    [stopAutoScroll],
  );

  const runEdgeAutoScroll = useCallback(() => {
    const step = () => {
      autoScrollFrameRef.current = null;
      const session = sessionRef.current;
      const container = scrollContainerRef.current;
      if (!session || !session.active || !container) {
        return;
      }

      const rect = container.getBoundingClientRect();
      let delta = 0;
      if (session.lastClientX < rect.left + EDGE_SCROLL_ZONE_PX) {
        delta = -EDGE_SCROLL_STEP_PX;
      } else if (session.lastClientX > rect.right - EDGE_SCROLL_ZONE_PX) {
        delta = EDGE_SCROLL_STEP_PX;
      }

      if (delta !== 0) {
        container.scrollLeft += delta;
        const slot = computeDropSlot(session.lastClientX, session.isPinned);
        session.insertIndex = slot.insertIndex;
        setDropIndicator(slot.indicator);
        autoScrollFrameRef.current = requestAnimationFrame(step);
      }
    };
    step();
  }, [computeDropSlot, scrollContainerRef]);

  useEffect(() => {
    const handlePointerMove = (event: PointerEvent) => {
      const session = sessionRef.current;
      if (!session) {
        return;
      }

      session.lastClientX = event.clientX;
      if (!session.active) {
        const distance = Math.hypot(event.clientX - session.startX, event.clientY - session.startY);
        if (distance < DRAG_THRESHOLD_PX) {
          return;
        }
        session.active = true;
        document.body.style.userSelect = 'none';
        setDraggingTabId(session.tabId);
      }

      const slot = computeDropSlot(event.clientX, session.isPinned);
      session.insertIndex = slot.insertIndex;
      setDropIndicator(slot.indicator);

      const container = scrollContainerRef.current;
      if (container && autoScrollFrameRef.current === null) {
        const rect = container.getBoundingClientRect();
        if (
          event.clientX < rect.left + EDGE_SCROLL_ZONE_PX
          || event.clientX > rect.right - EDGE_SCROLL_ZONE_PX
        ) {
          autoScrollFrameRef.current = requestAnimationFrame(runEdgeAutoScroll);
        }
      }
    };

    const handlePointerUp = () => {
      if (sessionRef.current) {
        finishDrag(true);
      }
    };

    const handleCancel = () => {
      if (sessionRef.current) {
        finishDrag(false);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && sessionRef.current?.active) {
        event.preventDefault();
        finishDrag(false);
      }
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handleCancel);
    window.addEventListener('blur', handleCancel);
    window.addEventListener('keydown', handleKeyDown);

    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handleCancel);
      window.removeEventListener('blur', handleCancel);
      window.removeEventListener('keydown', handleKeyDown);
      stopAutoScroll();
      document.body.style.userSelect = '';
    };
  }, [computeDropSlot, finishDrag, runEdgeAutoScroll, scrollContainerRef, stopAutoScroll]);

  const handleTabPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>, tab: EditorTab) => {
      if (event.button !== 0) {
        return;
      }
      const target = event.target as HTMLElement | null;
      if (target?.closest('[data-tab-close-button]')) {
        return;
      }

      const index = tabsRef.current.findIndex((item) => item.id === tab.id);
      sessionRef.current = {
        tabId: tab.id,
        isPinned: tab.isPinned,
        startX: event.clientX,
        startY: event.clientY,
        active: false,
        insertIndex: Math.max(0, index),
        lastClientX: event.clientX,
      };
    },
    [],
  );

  const shouldSuppressClick = useCallback(() => suppressClickRef.current, []);

  return {
    draggingTabId,
    dropIndicator,
    handleTabPointerDown,
    shouldSuppressClick,
  };
}

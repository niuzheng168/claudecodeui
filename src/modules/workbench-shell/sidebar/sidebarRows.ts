import { childrenKey, useSidebarContext } from '@/modules/workbench-shell/sidebar/SidebarContext';
import { shownTreeKeys } from '@/modules/workbench-shell/sidebar/sidebarModel';
import type { SidebarTree } from '@/modules/workbench-shell/sidebar/sidebarModel';
import { useWorkbenchFields } from '@/modules/workbench-shell/store';

type DragRow = {
  kind: 'session' | 'repo' | 'project';
  /** The list the row is ordered in; `recent` never is. */
  list: string;
  /** The row's key in that list. */
  id: string;
};

type DragRowAttributes = {
  draggable: boolean;
  'data-drag-kind': string;
  'data-drag-list': string;
  'data-drag-id': string;
};

/** Attributes of a row that can be dragged; `useSidebarDrag` reads them. */
export function useDragRow({ kind, list, id }: DragRow): DragRowAttributes {
  const { canDrag } = useSidebarContext();
  return { draggable: canDrag, 'data-drag-kind': kind, 'data-drag-list': list, 'data-drag-id': id };
}

/** The ⋯ button of a right-clicked row, which gets the focus back once the menu closes. */
export function menuButtonOf(row: Element): HTMLElement | null {
  return row.querySelector<HTMLElement>('[data-row-action][aria-haspopup="menu"]');
}

/** The keys of a list's rows on screen, read again when one is folded. */
export function useShownKeys(trees: readonly SidebarTree[]): readonly string[] {
  const { query } = useSidebarContext();
  return useWorkbenchFields(
    ['sidebarCollapsedSections'],
    ({ sidebarCollapsedSections }) => shownTreeKeys(trees, (key) => !query && Boolean(sidebarCollapsedSections[childrenKey(key)])),
    (left, right) => left.length === right.length && left.every((key, index) => key === right[index]),
  );
}

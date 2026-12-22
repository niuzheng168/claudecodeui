import { createContext, useContext } from 'react';

import { useWorkbenchEntry } from '@/modules/workbench-shell/store';

export type SidebarContextValue = {
  /** The search, trimmed and in lower case; empty while not searching. */
  query: string;
  /** The minute the times on the rows are read at. */
  now: number;
  /** Rows can be dragged: desktop pointers only; touch devices file rows through the menus. */
  canDrag: boolean;
};

export const SidebarContext = createContext<SidebarContextValue>({ query: '', now: 0, canDrag: false });

export function useSidebarContext(): SidebarContextValue {
  return useContext(SidebarContext);
}

export function childrenKey(sessionKey: string): string {
  return `children:${sessionKey}`;
}

/** Whether a list is folded; none is while searching. */
export function useIsFolded(list: string): boolean {
  const { query } = useSidebarContext();
  const folded = useWorkbenchEntry('sidebarCollapsedSections', list);
  return !query && Boolean(folded);
}

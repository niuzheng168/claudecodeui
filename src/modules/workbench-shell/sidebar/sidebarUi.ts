import { useCallback, useSyncExternalStore } from 'react';

import type { WorkbenchActions } from '@/modules/workbench-shell/actions';
import type { SidebarView } from '@/modules/workbench-shell/sidebar/sidebarModel';
import { createChunkedStore, useWorkbenchStore } from '@/modules/workbench-shell/store';
import type { ChunkedStore, WorkbenchStore } from '@/modules/workbench-shell/store';

/** Ticked sessions of one list: one list at a time, so a bulk action stays inside the list it was started in. */
export type SidebarSelection = { list: string; keys: ReadonlySet<string> };

/**
 * What the sidebar itself remembers. It is kept with the store rather than in
 * the component, which goes away with the phone's drawer and when folded.
 */
export type SidebarUiState = {
  view: SidebarView;
  /** How many sessions each list shows, where "more" was pressed. */
  limits: Readonly<Record<string, number>>;
  selection: SidebarSelection | null;
};

export type SidebarUi = ChunkedStore<SidebarUiState>;

/** Shared with the classic Workbench. */
const VIEW_STORAGE_KEY = 'codey.workbench.view.v1';
const GROUP_LIMIT = 6;
const PROJECT_LIMIT = 10;
const MORE_STEP = 20;

const uis = new WeakMap<WorkbenchStore, SidebarUi>();

function readStoredView(): SidebarView {
  try {
    return window.localStorage.getItem(VIEW_STORAGE_KEY) === 'machines' ? 'machines' : 'projects';
  } catch {
    return 'projects';
  }
}

export function useSidebarUiStore(): SidebarUi {
  const store = useWorkbenchStore();
  let ui = uis.get(store);
  if (!ui) {
    ui = createChunkedStore<SidebarUiState>({ view: readStoredView(), limits: {}, selection: null });
    uis.set(store, ui);
  }
  return ui;
}

/** Reads a value of the sidebar's own state; `select` must return the same value while nothing changed. */
export function useSidebarUi<T>(field: keyof SidebarUiState, select: (state: SidebarUiState) => T): T {
  const ui = useSidebarUiStore();
  const subscribe = useCallback((listener: () => void) => ui.subscribeKeys([field], listener), [field, ui]);
  return useSyncExternalStore(subscribe, () => select(ui.getState()));
}

/** Whether a list's sessions are being ticked. */
export function useIsSelecting(list: string): boolean {
  return useSidebarUi('selection', ({ selection }) => selection?.list === list);
}

export function setSidebarView(ui: SidebarUi, view: SidebarView): void {
  ui.setState({ view });
  try {
    window.localStorage.setItem(VIEW_STORAGE_KEY, view);
  } catch {
    // Private storage: the view lasts as long as the page.
  }
}

export function listLimit(limits: SidebarUiState['limits'], list: string): number {
  return limits[list] ?? (list.startsWith('wp:') ? PROJECT_LIMIT : GROUP_LIMIT);
}

export function growList(ui: SidebarUi, list: string): number {
  const limit = listLimit(ui.getState().limits, list) + MORE_STEP;
  ui.setState((state) => ({ limits: { ...state.limits, [list]: limit } }));
  return limit;
}

/** Starts ticking a list's sessions, or stops when it is the one being ticked. */
export function toggleSelection(ui: SidebarUi, actions: WorkbenchActions, list: string): void {
  if (ui.getState().selection?.list === list) {
    ui.setState({ selection: null });
    return;
  }
  ui.setState({ selection: { list, keys: new Set() } });
  // Started from a project's menu, the list may be folded away.
  actions.toggleCollapsed(list, false);
}

export function toggleTicked(ui: SidebarUi, key: string): void {
  ui.setState(({ selection }) => {
    if (!selection) return null;
    const keys = new Set(selection.keys);
    if (!keys.delete(key)) keys.add(key);
    return { selection: { ...selection, keys } };
  });
}

/** After a bulk action, what it could not do comes back ticked in its list, ready to retry. */
export function tickAgain(ui: SidebarUi, list: string, keys: readonly string[]): void {
  if (keys.length && !ui.getState().selection) ui.setState({ selection: { list, keys: new Set(keys) } });
}

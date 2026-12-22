import { createContext, useContext } from 'react';

/** Where a menu opens: under the control that opened it, or at a right-click. With both, focus still returns to the control. */
export type MenuAt = { anchor?: HTMLElement | null; point?: { x: number; y: number } };

/** Changes what an item says while its menu stays open. */
export type SetMenuLabel = (label: string, hint?: string) => void;

export type WorkbenchMenuItem = {
  label: string;
  hint?: string;
  danger?: boolean;
  disabled?: boolean;
  /** Runs without closing the menu, to say what happened in the item itself. */
  keepOpen?: boolean;
  /** Runs as the menu opens. */
  init?: (setLabel: SetMenuLabel) => void;
  run?: (setLabel: SetMenuLabel) => void | Promise<void>;
};

export type WorkbenchMenuEntry = WorkbenchMenuItem | 'separator';

export type WorkbenchMenuHeading = { title: string; detail?: string };

/** The menus of sessions, projects and repositories, the same wherever one opens them. */
export type WorkbenchMenus = {
  openSessionMenu: (key: string, at: MenuAt) => void;
  /** `onSelect` starts ticking the project's sessions; without it the menu does not offer that. */
  openProjectMenu: (projectId: string, at: MenuAt, options?: { onSelect?: () => void }) => void;
  openRepositoryMenu: (repositoryKey: string, at: MenuAt) => void;
  /** Any other menu in the same popover. Opened again from the control it hangs from, a menu closes. */
  openMenu: (heading: WorkbenchMenuHeading | null, items: readonly WorkbenchMenuEntry[], at: MenuAt) => void;
  closeMenu: () => void;
};

export const WorkbenchMenusContext = createContext<WorkbenchMenus | null>(null);

/** The menus of `WorkbenchMenuProvider`; throws outside it. */
export function useWorkbenchMenus(): WorkbenchMenus {
  const menus = useContext(WorkbenchMenusContext);
  if (!menus) {
    throw new Error('useWorkbenchMenus must be used within a WorkbenchMenuProvider');
  }
  return menus;
}

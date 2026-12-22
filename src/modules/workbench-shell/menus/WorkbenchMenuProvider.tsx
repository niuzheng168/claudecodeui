import { useCallback, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import '@/styles/workbench-sidebar.css';
import { useWorkbenchActions } from '@/modules/workbench-shell/actions';
import { projectMenu, repositoryMenu } from '@/modules/workbench-shell/menus/listMenus';
import { MenuPopover } from '@/modules/workbench-shell/menus/MenuPopover';
import type { OpenWorkbenchMenu } from '@/modules/workbench-shell/menus/MenuPopover';
import { WorkbenchMenusContext } from '@/modules/workbench-shell/menus/menuContext';
import type { MenuAt, WorkbenchMenus } from '@/modules/workbench-shell/menus/menuContext';
import {
  failedSessionMenu,
  hiddenSessionMenu,
  loadingSessionMenu,
  sessionMenu,
} from '@/modules/workbench-shell/menus/sessionMenu';
import type { MenuContent } from '@/modules/workbench-shell/menus/sessionMenu';
import { splitSessionKey } from '@/modules/workbench-shell/model/workbenchModel';
import { useWorkbenchStore } from '@/modules/workbench-shell/store';

/**
 * Used by the shell app around everything that opens a menu: the sidebar, the
 * overview and the project page. One menu is open at a time.
 */
export function WorkbenchMenuProvider({ children }: { children: ReactNode }) {
  const store = useWorkbenchStore();
  const actions = useWorkbenchActions();
  // The menu on screen, null while none is.
  const [menu, setMenu] = useState<OpenWorkbenchMenu | null>(null);
  const openRef = useRef<OpenWorkbenchMenu | null>(null);
  const countRef = useRef(0);

  const close = useCallback(({ restoreFocus = false }: { restoreFocus?: boolean } = {}) => {
    const anchor = openRef.current?.at.anchor;
    openRef.current = null;
    setMenu(null);
    if (restoreFocus && anchor?.isConnected) anchor.focus();
  }, []);

  const menus = useMemo<WorkbenchMenus>(() => {
    const show = (content: Pick<OpenWorkbenchMenu, 'heading' | 'items'> | null, at: MenuAt): OpenWorkbenchMenu | null => {
      if (!content?.items.length) return null;
      countRef.current += 1;
      const next = { id: countRef.current, at, heading: content.heading, items: content.items };
      openRef.current = next;
      setMenu(next);
      return next;
    };
    /** The ⋯ button of an open menu closes it. */
    const toggle = (at: MenuAt, read: () => void) => {
      if (at.anchor && !at.point && openRef.current?.at.anchor === at.anchor) close();
      else read();
    };
    const openContent = (content: Pick<OpenWorkbenchMenu, 'heading' | 'items'> | null, at: MenuAt) =>
      toggle(at, () => { show(content, at); });

    /** Reads a session only its activity knows, without opening it or marking it read. */
    const loadSessionMenu = async (key: string, at: MenuAt) => {
      const pending = show(loadingSessionMenu(key, store.getState()), at);
      let reason = '';
      const loaded = await actions.loadSession(key).catch((error: Error) => {
        reason = error.message;
        return false;
      });
      // Closing or replacing the menu while the machine answers must not reopen it.
      if (openRef.current !== pending) return;
      const content: MenuContent | null = loaded ? sessionMenu(key, store.getState(), actions) : null;
      show(content ?? failedSessionMenu(key, store.getState(), () => void loadSessionMenu(key, at), reason), at);
    };

    return {
      openSessionMenu: (key, at) => toggle(at, () => {
        const state = store.getState();
        const content = sessionMenu(key, state, actions);
        if (content) show(content, at);
        // Activity can include older sessions outside the machine's first listing page.
        else if (state.activityByKey[key] && state.nodesById[splitSessionKey(key).nodeId]) void loadSessionMenu(key, at);
        else show(hiddenSessionMenu(key, state, actions), at);
      }),
      openProjectMenu: (projectId, at, options) => openContent(projectMenu(projectId, store.getState(), actions, options), at),
      openRepositoryMenu: (repositoryKey, at) => openContent(repositoryMenu(repositoryKey, store.getState(), actions), at),
      openMenu: (heading, items, at) => openContent({ heading, items }, at),
      closeMenu: () => close(),
    };
  }, [actions, close, store]);

  return (
    <WorkbenchMenusContext.Provider value={menus}>
      {children}
      {menu && <MenuPopover key={menu.id} menu={menu} onClose={close} />}
    </WorkbenchMenusContext.Provider>
  );
}

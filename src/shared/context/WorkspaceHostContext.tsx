import { createContext, useContext, useLayoutEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';

/**
 * The unified shell keeps the workspaces of several machines mounted and shows
 * one. What a workspace does to the whole page, i.e. keys it listens to on the
 * document and layers it draws into the body, stops with it when it is hidden.
 * A page that serves one machine has no provider: its workspace is on screen.
 */
type WorkspaceHost = {
  isVisible: boolean;
  /** Where the workspace's menus and dialogs are drawn, hidden with it. */
  layers: HTMLElement | null;
};

const WorkspaceHostContext = createContext<WorkspaceHost>({ isVisible: true, layers: null });

/** Rendered by EmbeddedWorkspace around one machine's workspace. */
export function WorkspaceHostProvider({ isVisible, children }: { isVisible: boolean; children: ReactNode }) {
  const [layers] = useState(() => {
    const element = document.createElement('div');
    element.dataset.codeyWorkspaceLayers = '';
    return element;
  });
  useLayoutEffect(() => {
    document.body.append(layers);
    return () => layers.remove();
  }, [layers]);
  useLayoutEffect(() => {
    layers.toggleAttribute('hidden', !isVisible);
  }, [isVisible, layers]);

  const host = useMemo<WorkspaceHost>(() => ({ isVisible, layers }), [isVisible, layers]);
  return <WorkspaceHostContext.Provider value={host}>{children}</WorkspaceHostContext.Provider>;
}

/**
 * For a dialog the shell opens for a machine whose workspace may not be on
 * screen (its settings): it and what opens from it show regardless.
 */
export function PageLayerProvider({ children }: { children: ReactNode }) {
  const host = useMemo<WorkspaceHost>(() => ({ isVisible: true, layers: null }), []);
  return <WorkspaceHostContext.Provider value={host}>{children}</WorkspaceHostContext.Provider>;
}

/** False while the unified shell shows another page than this workspace; its keys belong to that page then. */
export function useWorkspaceVisible(): boolean {
  return useContext(WorkspaceHostContext).isVisible;
}

/** What to draw a menu or dialog into, instead of `document.body`. */
export function useLayerContainer(): HTMLElement {
  // `globalThis`: components with a closed menu also render without a DOM in tests.
  return useContext(WorkspaceHostContext).layers ?? globalThis.document?.body;
}

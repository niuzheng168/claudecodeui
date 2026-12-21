import { memo, useCallback, useMemo } from 'react';
import { MemoryRouter, useNavigate } from 'react-router-dom';
import type { NavigateFunction, NavigateOptions, To } from 'react-router-dom';

import { AuthProvider } from '@/modules/auth';
import { PaletteOpsProvider } from '@/modules/command-palette';
import { PluginsProvider } from '@/modules/plugins';
import { ProjectsStateProvider } from '@/modules/project-workspace/context/ProjectsStateContext';
import ProjectWorkspaceShell from '@/modules/project-workspace/ProjectWorkspaceShell';
import { TaskMasterProvider, TasksSettingsProvider } from '@/modules/task-master';
import { WorkbenchHostBridgeContext } from '@/shared/codeyWorkbench';
import type { WorkbenchHostBridge } from '@/shared/codeyWorkbench';
import {
  SessionProtectionProvider,
  useSessionProtectionActions,
} from '@/shared/context/SessionProtectionContext';
import { WebSocketProvider, useWebSocket } from '@/shared/context/WebSocketContext';
import { NodeTransportProvider } from '@/shared/transport';
import type { NodeTransport, WorkbenchRuntimePrincipal } from '@/shared/transport';

export type EmbeddedWorkspaceProps = {
  nodeId: string;
  transport: NodeTransport;
  portalPrincipal: WorkbenchRuntimePrincipal | null;
  activeSessionId: string | null;
  initialProjectId?: string | null;
  initialWorkbenchProjectId?: string | null;
  isMobile: boolean;
  hostBridge: WorkbenchHostBridge;
  editorPersistenceScopeKey?: string | null;
  onEditorDirtyStateChange?: (hasDirtyTabs: boolean) => void;
  onSessionNavigate?: (
    nodeId: string,
    sessionId: string | null,
    options?: { replace?: boolean },
  ) => void;
  onEmbeddedMenuClick?: () => void;
};

function parseSessionIdFromTo(to: To): { matched: boolean; sessionId: string | null } {
  const pathname = typeof to === 'string'
    ? to.split(/[?#]/, 1)[0] ?? ''
    : typeof to === 'object' && to && typeof to.pathname === 'string'
      ? to.pathname
      : '';
  if (!pathname) {
    return { matched: false, sessionId: null };
  }
  const match = pathname.match(/^\/session\/([^/]+)\/?$/);
  if (match?.[1]) {
    try {
      return { matched: true, sessionId: decodeURIComponent(match[1]) };
    } catch {
      return { matched: true, sessionId: match[1] };
    }
  }
  if (pathname === '/') {
    return { matched: true, sessionId: null };
  }
  return { matched: false, sessionId: null };
}

type EmbeddedWorkspaceInnerProps = {
  nodeId: string;
  activeSessionId: string | null;
  initialProjectId?: string | null;
  initialWorkbenchProjectId?: string | null;
  isMobile: boolean;
  editorPersistenceScopeKey?: string | null;
  onEditorDirtyStateChange?: (hasDirtyTabs: boolean) => void;
  onSessionNavigate?: (
    nodeId: string,
    sessionId: string | null,
    options?: { replace?: boolean },
  ) => void;
  onEmbeddedMenuClick?: () => void;
};

function EmbeddedWorkspaceInner({
  nodeId,
  activeSessionId,
  initialProjectId,
  initialWorkbenchProjectId,
  isMobile,
  editorPersistenceScopeKey,
  onEditorDirtyStateChange,
  onSessionNavigate,
  onEmbeddedMenuClick,
}: EmbeddedWorkspaceInnerProps) {
  const memoryNavigate = useNavigate();
  const { ws, sendMessage, subscribe } = useWebSocket();
  const { isSessionProcessing } = useSessionProtectionActions();

  const navigate = useCallback<NavigateFunction>((to: To | number, options?: NavigateOptions) => {
    if (typeof to === 'number') {
      memoryNavigate(to);
      return;
    }
    memoryNavigate(to, options);
    if (onSessionNavigate) {
      const parsed = parseSessionIdFromTo(to);
      if (parsed.matched) {
        onSessionNavigate(nodeId, parsed.sessionId, { replace: Boolean(options?.replace) });
      }
    }
  }, [memoryNavigate, nodeId, onSessionNavigate]);

  return (
    <ProjectsStateProvider
      sessionId={activeSessionId ?? undefined}
      navigate={navigate}
      subscribe={subscribe}
      isMobile={isMobile}
      isSessionProcessing={isSessionProcessing}
      embedded
      initialProjectId={initialProjectId}
      initialWorkbenchProjectId={initialWorkbenchProjectId}
    >
      <ProjectWorkspaceShell
        isMobile={isMobile}
        ws={ws}
        sendMessage={sendMessage}
        navigate={navigate}
        embedded
        editorPersistenceScopeKey={editorPersistenceScopeKey}
        onEditorDirtyStateChange={onEditorDirtyStateChange}
        onEmbeddedMenuClick={onEmbeddedMenuClick}
      />
    </ProjectsStateProvider>
  );
}

const MemoizedEmbeddedWorkspaceInner = memo(EmbeddedWorkspaceInner);

/**
 * Native React mount of a single remote machine's CloudCLI workspace inside
 * Unified React Shell (`RetainedWorkspaceHost`), replacing the legacy per-node
 * `<iframe>`. Reuses the shell's I18nextProvider, ThemeProvider, and
 * UiPreferencesProvider while isolating transport, WebSocket, plugins, and
 * session state per node.
 */
function EmbeddedWorkspace({
  nodeId,
  transport,
  portalPrincipal,
  activeSessionId,
  initialProjectId,
  initialWorkbenchProjectId,
  isMobile,
  hostBridge,
  editorPersistenceScopeKey,
  onEditorDirtyStateChange,
  onSessionNavigate,
  onEmbeddedMenuClick,
}: EmbeddedWorkspaceProps) {
  const initialEntries = useMemo(
    () => [activeSessionId ? `/session/${encodeURIComponent(activeSessionId)}` : '/'],
    // MemoryRouter only reads initialEntries once on mount; session switches flow via activeSessionId prop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  return (
    <NodeTransportProvider transport={transport}>
      <WorkbenchHostBridgeContext.Provider value={hostBridge}>
        <AuthProvider portalPrincipal={portalPrincipal}>
          <WebSocketProvider transport={transport}>
            <PluginsProvider>
              <TasksSettingsProvider>
                <TaskMasterProvider>
                  <SessionProtectionProvider>
                    <PaletteOpsProvider>
                      <MemoryRouter initialEntries={initialEntries}>
                        <MemoizedEmbeddedWorkspaceInner
                          nodeId={nodeId}
                          activeSessionId={activeSessionId}
                          initialProjectId={initialProjectId}
                          initialWorkbenchProjectId={initialWorkbenchProjectId}
                          isMobile={isMobile}
                          editorPersistenceScopeKey={editorPersistenceScopeKey}
                          onEditorDirtyStateChange={onEditorDirtyStateChange}
                          onSessionNavigate={onSessionNavigate}
                          onEmbeddedMenuClick={onEmbeddedMenuClick}
                        />
                      </MemoryRouter>
                    </PaletteOpsProvider>
                  </SessionProtectionProvider>
                </TaskMasterProvider>
              </TasksSettingsProvider>
            </PluginsProvider>
          </WebSocketProvider>
        </AuthProvider>
      </WorkbenchHostBridgeContext.Provider>
    </NodeTransportProvider>
  );
}

export default memo(EmbeddedWorkspace);

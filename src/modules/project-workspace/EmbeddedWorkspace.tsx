import { memo, useEffect, useMemo, useRef } from 'react';
import { MemoryRouter, Route, Routes, useLocation, useNavigate, useNavigationType, useParams } from 'react-router-dom';

import { AuthProvider } from '@/modules/auth';
import { PaletteOpsProvider } from '@/modules/command-palette';
import { PluginsProvider } from '@/modules/plugins';
import { ProjectsStateProvider, useProjectMainState } from '@/modules/project-workspace/context/ProjectsStateContext';
import ProjectWorkspaceShell from '@/modules/project-workspace/ProjectWorkspaceShell';
import { TaskMasterProvider, TasksSettingsProvider } from '@/modules/task-master';
import { WorkbenchHostBridgeContext } from '@/shared/codeyWorkbench';
import type { WorkbenchHostBridge } from '@/shared/codeyWorkbench';
import {
  SessionProtectionProvider,
  useSessionProtectionActions,
} from '@/shared/context/SessionProtectionContext';
import { NodeThemeProvider } from '@/shared/context/ThemeContext';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesContext';
import { WebSocketProvider, useWebSocket } from '@/shared/context/WebSocketContext';
import { WorkspaceHostProvider } from '@/shared/context/WorkspaceHostContext';
import { NodeTransportProvider, registerNodeServiceWorker } from '@/shared/transport';
import type { NodeTransport, WorkbenchRuntimePrincipal } from '@/shared/transport';

/** Where a workspace went by itself. */
export type WorkspaceNavigation = {
  replace: boolean;
  /** The directory whose new session page it shows, when that is where it went. */
  draft?: { projectId: string; path: string; name: string };
};

export type EmbeddedWorkspaceProps = {
  nodeId: string;
  transport: NodeTransport;
  portalPrincipal: WorkbenchRuntimePrincipal | null;
  /** The session it opens on. A mounted workspace is asked for another one through `hostBridge`. */
  activeSessionId: string | null;
  isMobile: boolean;
  /** False while the shell shows another page and keeps this one mounted. */
  isVisible?: boolean;
  /** The machine's whole workspace, with CloudCLI's own sidebar. */
  showSidebar?: boolean;
  hostBridge: WorkbenchHostBridge;
  editorPersistenceScopeKey?: string | null;
  onEditorDirtyStateChange?: (hasDirtyTabs: boolean) => void;
  onSessionNavigate?: (nodeId: string, sessionId: string | null, navigation: WorkspaceNavigation) => void;
  onEmbeddedMenuClick?: () => void;
};

type EmbeddedWorkspaceRouteProps = Pick<
  EmbeddedWorkspaceProps,
  | 'nodeId'
  | 'isMobile'
  | 'showSidebar'
  | 'editorPersistenceScopeKey'
  | 'onEditorDirtyStateChange'
  | 'onSessionNavigate'
  | 'onEmbeddedMenuClick'
>;

/** Tells the shell each place the workspace goes: a draft that became a session, a link in a chat, its own sidebar. */
function NavigationReport({ nodeId, onSessionNavigate }: Pick<EmbeddedWorkspaceProps, 'nodeId' | 'onSessionNavigate'>) {
  const location = useLocation();
  const navigationType = useNavigationType();
  const { sessionId = null } = useParams<{ sessionId?: string }>();
  const { selectedProject } = useProjectMainState();
  const reportedKeyRef = useRef(location.key);

  useEffect(() => {
    if (reportedKeyRef.current === location.key) {
      return;
    }
    reportedKeyRef.current = location.key;
    onSessionNavigate?.(nodeId, sessionId, {
      replace: navigationType === 'REPLACE',
      ...(!sessionId && selectedProject ? {
        draft: {
          projectId: selectedProject.projectId,
          path: selectedProject.fullPath || selectedProject.path || '',
          name: selectedProject.displayName,
        },
      } : {}),
    });
  }, [location.key, navigationType, nodeId, onSessionNavigate, selectedProject, sessionId]);

  return null;
}

/** The embedded counterpart of ProjectWorkspaceRoute. */
const EmbeddedWorkspaceRoute = memo(function EmbeddedWorkspaceRoute({
  nodeId,
  isMobile,
  showSidebar = false,
  editorPersistenceScopeKey,
  onEditorDirtyStateChange,
  onSessionNavigate,
  onEmbeddedMenuClick,
}: EmbeddedWorkspaceRouteProps) {
  const navigate = useNavigate();
  const { sessionId } = useParams<{ sessionId?: string }>();
  const { ws, sendMessage, subscribe } = useWebSocket();
  const { isSessionProcessing } = useSessionProtectionActions();

  return (
    <ProjectsStateProvider
      sessionId={sessionId}
      navigate={navigate}
      subscribe={subscribe}
      isMobile={isMobile}
      isSessionProcessing={isSessionProcessing}
      embedded
    >
      <NavigationReport nodeId={nodeId} onSessionNavigate={onSessionNavigate} />
      <ProjectWorkspaceShell
        isMobile={isMobile}
        ws={ws}
        sendMessage={sendMessage}
        navigate={navigate}
        embedded
        showSidebar={showSidebar}
        editorPersistenceScopeKey={editorPersistenceScopeKey}
        onEditorDirtyStateChange={onEditorDirtyStateChange}
        onEmbeddedMenuClick={onEmbeddedMenuClick}
      />
    </ProjectsStateProvider>
  );
});

/**
 * One machine's CloudCLI workspace inside the unified shell
 * (`RetainedWorkspaceHost`), which keeps several mounted. It has the providers
 * App gives a page of its own; only the language and the theme are the shell's.
 * Its requests, socket, preferences, drafts and routes are its machine's.
 */
function EmbeddedWorkspace({
  nodeId,
  transport,
  portalPrincipal,
  activeSessionId,
  isMobile,
  isVisible = true,
  showSidebar = false,
  hostBridge,
  editorPersistenceScopeKey,
  onEditorDirtyStateChange,
  onSessionNavigate,
  onEmbeddedMenuClick,
}: EmbeddedWorkspaceProps) {
  const initialEntries = useMemo(
    () => [activeSessionId ? `/session/${encodeURIComponent(activeSessionId)}` : '/'],
    // Read when it mounts; later sessions are asked for through hostBridge.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  useEffect(() => registerNodeServiceWorker(transport), [transport]);
  const route = (
    <EmbeddedWorkspaceRoute
      nodeId={nodeId}
      isMobile={isMobile}
      showSidebar={showSidebar}
      editorPersistenceScopeKey={editorPersistenceScopeKey}
      onEditorDirtyStateChange={onEditorDirtyStateChange}
      onSessionNavigate={onSessionNavigate}
      onEmbeddedMenuClick={onEmbeddedMenuClick}
    />
  );

  return (
    <NodeTransportProvider transport={transport}>
      <WorkspaceHostProvider isVisible={isVisible}>
        <WorkbenchHostBridgeContext.Provider value={hostBridge}>
          <NodeThemeProvider>
            <UiPreferencesProvider>
              <AuthProvider portalPrincipal={portalPrincipal}>
                <WebSocketProvider transport={transport}>
                  <PluginsProvider>
                    <TasksSettingsProvider>
                      <TaskMasterProvider>
                        <SessionProtectionProvider>
                          <PaletteOpsProvider>
                            <MemoryRouter initialEntries={initialEntries}>
                              <Routes>
                                <Route path="/" element={route} />
                                <Route path="/session/:sessionId" element={route} />
                              </Routes>
                            </MemoryRouter>
                          </PaletteOpsProvider>
                        </SessionProtectionProvider>
                      </TaskMasterProvider>
                    </TasksSettingsProvider>
                  </PluginsProvider>
                </WebSocketProvider>
              </AuthProvider>
            </UiPreferencesProvider>
          </NodeThemeProvider>
        </WorkbenchHostBridgeContext.Provider>
      </WorkspaceHostProvider>
    </NodeTransportProvider>
  );
}

export default memo(EmbeddedWorkspace);

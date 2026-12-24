import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Loader2 } from 'lucide-react';

import type { EmbeddedWorkspaceProps, WorkspaceNavigation } from '@/modules/project-workspace';
import { WorkbenchActionsContext } from '@/modules/workbench-shell/actions';
import { createPortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import { WorkbenchDialogHost } from '@/modules/workbench-shell/dialogs';
import { WorkbenchLayout, useIsMobileViewport } from '@/modules/workbench-shell/layout';
import { WorkbenchMenuProvider } from '@/modules/workbench-shell/menus';
import { sessionKey } from '@/modules/workbench-shell/model';
import { UnifiedCommandPalette } from '@/modules/workbench-shell/palette';
import { OverviewPanel, UngroupedPanel } from '@/modules/workbench-shell/panels/overview';
import { ProjectHubPanel } from '@/modules/workbench-shell/panels/project';
import { SettingsPanel } from '@/modules/workbench-shell/panels/settings';
import type { SettingsSectionFilter } from '@/modules/workbench-shell/panels/settings';
import {
  androidBiometricLogin,
  confirmUnauthorized,
  ensureAndroidCallbackBridge,
  logoutFromPortal,
  startPortalSession,
} from '@/modules/workbench-shell/platform';
import { parseWorkbenchRoute, serializeWorkbenchRoute, useWorkbenchRoute } from '@/modules/workbench-shell/routing';
import {
  attentionSessionKeys,
  draftDirectories,
  legacyWorkbenchUrl,
  normalizeWorkbenchRuntime,
} from '@/modules/workbench-shell/runtimeConfig';
import { WorkbenchSidebar } from '@/modules/workbench-shell/sidebar';
import {
  WorkbenchStateViewContext,
  WorkbenchStoreContext,
  createLiveStateView,
  createWorkbenchStore,
  useWorkbenchKey,
  useWorkbenchStore,
} from '@/modules/workbench-shell/store';
import type {
  WorkbenchMachineSummary,
  WorkbenchRoute,
  WorkbenchStore,
  WorkbenchStoreState,
} from '@/modules/workbench-shell/store';
import { createWorkbenchEngine } from '@/modules/workbench-shell/sync/createWorkbenchEngine';
import { RetainedWorkspaceHost, SharedSessionInline } from '@/modules/workbench-shell/workspace';
import type { RetainedSlotLimits } from '@/modules/workbench-shell/workspace';
import { ThemeProvider, useTheme } from '@/shared/context/ThemeContext';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesContext';
import {
  NodeTransportRegistryProvider,
  createNodeTransportRegistry,
} from '@/shared/transport';
import type {
  NodeTransportRegistry,
  WorkbenchRuntimeConfig,
} from '@/shared/transport';

export type WorkbenchShellAppProps = {
  /** Normalized or raw `window.__CODEY_WORKBENCH__` runtime config injected by Portal. */
  runtime: WorkbenchRuntimeConfig | unknown;
  /** Optional injected store (for isolated integration tests). */
  store?: WorkbenchStore;
  /** Optional injected Portal API client (for isolated integration tests). */
  portalApi?: PortalApiClient;
  /** Optional injected multi-node transport registry (for isolated integration tests). */
  registry?: NodeTransportRegistry;
  /** Whether background polling & WS sync should run. Defaults to `true`. */
  syncEnabled?: boolean;
  /** Whether URL query sync (`pushState`/`popstate`) should run. Defaults to `true`. */
  syncWindow?: boolean;
  /** Optional slot retention limits override. */
  slotLimits?: RetainedSlotLimits;
  /** Optional custom workspace renderer for fast tests. */
  renderWorkspace?: (props: EmbeddedWorkspaceProps) => ReactNode;
};

type WorkbenchShellInnerProps = {
  runtime: WorkbenchRuntimeConfig;
  portalApi: PortalApiClient;
  registry: NodeTransportRegistry;
  syncEnabled: boolean;
  syncWindow: boolean;
  slotLimits?: RetainedSlotLimits;
  renderWorkspace?: (props: EmbeddedWorkspaceProps) => ReactNode;
};

/** What is on screen, for the page title and the phone's header. */
function pageTitle(route: WorkbenchRoute, state: Pick<WorkbenchStoreState, 'nodesById' | 'projectsById' | 'sessionsByKey' | 'sharedWithMe'>): string {
  const machine = (nodeId: string) => state.nodesById[nodeId]?.name ?? nodeId;
  switch (route.kind) {
    case 'project':
      return state.projectsById[route.projectId]?.name ?? '项目';
    case 'ungrouped':
      return '未归入项目';
    case 'session':
      return state.sessionsByKey[sessionKey(route.nodeId, route.sessionId)]?.title ?? '会话';
    case 'new-session':
      return `新会话 · ${route.name ?? machine(route.nodeId)}`;
    case 'machine':
      return `${machine(route.nodeId)} · Workspace`;
    case 'shared-session':
      return state.sharedWithMe.find((grant) => grant.id === route.grantId)?.session.title || '共享会话';
    case 'overview':
      return ['settings', 'security', 'usage', 'admin'].includes(route.tab) ? '设置' : '待处理';
  }
}

function WorkbenchShellInner({
  runtime,
  portalApi,
  registry,
  syncEnabled,
  syncWindow,
  slotLimits,
  renderWorkspace,
}: WorkbenchShellInnerProps) {
  const store = useWorkbenchStore();
  const isMobile = useIsMobileViewport();
  const { isDarkMode, toggleDarkMode } = useTheme();
  const isAdmin = runtime.principal.role === 'admin';
  const { route, navigate } = useWorkbenchRoute({ isAdmin, syncWindow });

  const navigateRef = useRef(navigate);
  useEffect(() => {
    navigateRef.current = navigate;
  }, [navigate]);
  // On a phone the list of sessions comes first, unless the address names a page.
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(() => {
    if (!isMobile || !syncWindow) return false;
    const start = parseWorkbenchRoute(window.location.search, { isAdmin, hash: window.location.hash });
    return start.kind === 'overview' && start.tab === 'activity';
  });
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [engine] = useState(() => createWorkbenchEngine({
    store,
    portalApi,
    registry,
    navigate: (next, options) => {
      navigateRef.current(next, options);
      setMobileDrawerOpen(false);
    },
    logout: logoutFromPortal,
    onUnauthorized: confirmUnauthorized,
  }));
  const { actions } = engine;

  useEffect(() => (syncEnabled ? engine.start() : undefined), [engine, syncEnabled]);
  useEffect(() => (syncEnabled ? startPortalSession() : undefined), [syncEnabled]);
  useEffect(() => {
    ensureAndroidCallbackBridge();
    return syncEnabled ? androidBiometricLogin(portalApi).start(actions.notify) : undefined;
  }, [actions, portalApi, syncEnabled]);

  const nodeIds = useWorkbenchKey('nodeIds');
  const nodesById = useWorkbenchKey('nodesById');
  const mainNodeId = useWorkbenchKey('mainNodeId');
  const projectIds = useWorkbenchKey('projectIds');
  const projectsById = useWorkbenchKey('projectsById');
  const projectsSupported = useWorkbenchKey('projectsSupported');
  const sessionsByKey = useWorkbenchKey('sessionsByKey');
  const sharedWithMe = useWorkbenchKey('sharedWithMe');
  const draft = useWorkbenchKey('draft');
  const workspaceFiles = useWorkbenchKey('workspaceFiles');
  const preparing = useWorkbenchKey('preparing');

  const machines = useMemo(
    () => nodeIds.map((id) => nodesById[id]).filter((machine): machine is WorkbenchMachineSummary => Boolean(machine)),
    [nodeIds, nodesById],
  );
  const projects = useMemo(() => projectIds.map((id) => projectsById[id]).filter(Boolean), [projectIds, projectsById]);
  const sessions = useMemo(() => Object.values(sessionsByKey), [sessionsByKey]);
  const directories = useMemo(() => draftDirectories(draft, nodesById), [draft, nodesById]);

  const title = pageTitle(route, { nodesById, projectsById, sessionsByKey, sharedWithMe });
  useEffect(() => {
    document.title = `${title} · Codey Workbench`;
  }, [title]);

  const legacyUrl = () => legacyWorkbenchUrl(
    runtime.features.legacyFallbackUrl,
    new URL(serializeWorkbenchRoute(store.getState().activeRoute), 'http://portal.local').search,
  );

  const handleJumpAttentionSession = useCallback((direction: 'prev' | 'next') => {
    const keys = attentionSessionKeys(store.getState());
    if (!keys.length) return;
    const at = keys.indexOf(store.getState().viewingKey);
    const next = at < 0 ? 0 : (at + (direction === 'next' ? 1 : -1) + keys.length) % keys.length;
    const slash = keys[next].indexOf('/');
    actions.openSession(keys[next].slice(0, slash), keys[next].slice(slash + 1));
  }, [actions, store]);

  /** The workspace moved by itself: a draft became a session, or a link in it opened another one. */
  const handleWorkspaceNavigate = useCallback((nodeId: string, sessionId: string | null, { replace, draft: opened }: WorkspaceNavigation) => {
    if (sessionId) {
      engine.followSession(nodeId, sessionId);
      navigate({ kind: 'session', nodeId, sessionId }, { replace });
    } else if (opened) {
      // The new session page of a directory picked in the workspace; the places of an earlier draft do not go with it.
      store.setState({ draft: null });
      navigate({ kind: 'new-session', nodeId, projectId: opened.projectId, directory: opened.path, name: opened.name }, { replace });
    }
  }, [engine, navigate, store]);

  const toggleSidebar = useCallback(() => {
    store.setState((state) => ({ sidebarCollapsed: !state.sidebarCollapsed }));
  }, [store]);

  const settingsSection: SettingsSectionFilter | null = route.kind !== 'overview' ? null
    : route.tab === 'usage' || route.tab === 'security' || route.tab === 'admin' ? route.tab
      : route.tab === 'settings' ? 'all' : null;
  const [settingsPart, setSettingsPart] = useState<'all' | 'machines'>('all');
  const workspaceShown = route.kind === 'session' || route.kind === 'new-session' || route.kind === 'machine';
  const project = route.kind === 'project' ? projectsById[route.projectId] : undefined;

  return (
    <WorkbenchActionsContext.Provider value={actions}>
      <WorkbenchMenuProvider>
        <WorkbenchLayout
          sidebar={(
            <WorkbenchSidebar
              onOpenCommandPalette={() => setPaletteOpen(true)}
              onCollapse={toggleSidebar}
              isDarkMode={isDarkMode}
              onToggleTheme={toggleDarkMode}
              principal={{ username: runtime.principal.username, role: runtime.principal.role }}
              legacyUrl={legacyUrl}
            />
          )}
          mobileTitle={title}
          hideMobileTopbar={workspaceShown}
          mobileDrawerOpen={mobileDrawerOpen}
          onMobileDrawerOpenChange={setMobileDrawerOpen}
          onOpenCommandPalette={() => setPaletteOpen(true)}
          onOpenOverview={() => actions.openOverview()}
          onJumpAttentionSession={handleJumpAttentionSession}
        >
          {preparing > 0 && (
            <div className="wb-preparing" role="status">
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
              正在准备新会话的目录…
            </div>
          )}

          {/* Always mounted, so the machines visited keep their conversations, scroll positions and open files. */}
          <div
            className={workspaceShown ? 'flex h-full min-h-0 flex-1 flex-col overflow-hidden' : 'hidden'}
            data-testid="workbench-workspace-layer"
          >
            <RetainedWorkspaceHost
              route={route}
              portalPrincipal={runtime.principal}
              isMobile={isMobile}
              directories={directories}
              files={workspaceFiles}
              limits={slotLimits}
              onChooseDirectory={(index) => void engine.chooseDirectory(index)}
              onSessionNavigate={handleWorkspaceNavigate}
              onBackgroundSession={engine.followSession}
              onEmbeddedMenuClick={() => setMobileDrawerOpen(true)}
              renderWorkspace={renderWorkspace}
            />
          </div>

          {route.kind === 'overview' && !settingsSection && <OverviewPanel />}
          {route.kind === 'ungrouped' && <UngroupedPanel />}

          {settingsSection && (
            <SettingsPanel
              portalApi={portalApi}
              machines={machines}
              projects={projects}
              sessions={sessions}
              unlistedProject={engine.unlistedProject}
              principal={{ id: runtime.principal.id, username: runtime.principal.username, role: runtime.principal.role }}
              legacyFallbackUrl={legacyUrl()}
              uiRelease={runtime.uiRelease}
              section={settingsSection === 'all' ? settingsPart : settingsSection}
              onSectionChange={(section) => {
                if (section === 'usage' || section === 'security' || section === 'admin') {
                  navigate({ kind: 'overview', tab: section }, { replace: true });
                  return;
                }
                setSettingsPart(section);
                navigate({ kind: 'overview', tab: 'settings' }, { replace: true });
              }}
              onMainNodeChange={engine.adoptMainNode}
              onRefreshMachines={() => actions.rescan()}
              onOpenSession={(nodeId, sessionId) => actions.openSession(nodeId, sessionId)}
              onNotify={actions.notify}
            />
          )}

          {project && route.kind === 'project' && (
            <ProjectHubPanel
              key={project.id}
              project={project}
              projects={projects}
              machines={machines}
              sessions={sessions}
              portalApi={portalApi}
              registry={registry}
              activeTab={route.tab}
              onTabChange={(tab) => navigate({ kind: 'project', projectId: project.id, tab }, { replace: true })}
              automationsEnabled={runtime.features.automations !== false}
            />
          )}
          {route.kind === 'project' && !project && (
            <p className="p-8 text-center text-sm text-muted-foreground" role="status">
              {projectsSupported === false ? '这个 Portal 还没有项目' : '正在读取项目…'}
            </p>
          )}

          <SharedSessionInline
            grantId={route.kind === 'shared-session' ? route.grantId : null}
            sharedSessionPrefix={runtime.sharedSessionPrefix}
          />
        </WorkbenchLayout>

        <UnifiedCommandPalette
          open={paletteOpen}
          onOpenChange={setPaletteOpen}
          legacyUrl={legacyUrl}
          isAdmin={isAdmin}
          automationsEnabled={runtime.features.automations !== false}
          onToggleTheme={toggleDarkMode}
          onToggleSidebar={toggleSidebar}
        />
        <WorkbenchDialogHost portalApi={portalApi} />
      </WorkbenchMenuProvider>
    </WorkbenchActionsContext.Provider>
  );
}

/**
 * Root of the Workbench in one React tree (`/workbench`): the sidebar, the
 * overview, project and settings pages, and the workspaces of the machines
 * visited, over one engine that reads and changes everything.
 */
export function WorkbenchShellApp({
  runtime: rawRuntime,
  store: externalStore,
  portalApi: externalPortalApi,
  registry: externalRegistry,
  syncEnabled = true,
  syncWindow = true,
  slotLimits,
  renderWorkspace,
}: WorkbenchShellAppProps) {
  const runtime = useMemo(() => normalizeWorkbenchRuntime(rawRuntime), [rawRuntime]);

  const [ownedStore] = useState<WorkbenchStore>(() => externalStore ?? createWorkbenchStore());
  const store = externalStore ?? ownedStore;

  const [ownedPortalApi] = useState<PortalApiClient>(
    () => externalPortalApi ?? createPortalApiClient({
      baseUrl: runtime.portalApiBase,
      onUnauthorized: confirmUnauthorized,
    }),
  );
  const portalApi = externalPortalApi ?? ownedPortalApi;

  const [ownedRegistry] = useState<NodeTransportRegistry>(
    () =>
      externalRegistry
      ?? createNodeTransportRegistry({
        gatewayPrefix: runtime.nodeGatewayPrefix,
      }),
  );
  const registry = externalRegistry ?? ownedRegistry;

  const liveView = useMemo(() => createLiveStateView(store), [store]);

  useEffect(() => {
    if (externalRegistry) return undefined;
    return () => {
      ownedRegistry.dispose();
    };
  }, [externalRegistry, ownedRegistry]);

  return (
    <ThemeProvider>
      <UiPreferencesProvider>
        <WorkbenchStoreContext.Provider value={store}>
          <NodeTransportRegistryProvider registry={registry}>
            <WorkbenchStateViewContext.Provider value={liveView}>
              <WorkbenchShellInner
                runtime={runtime}
                portalApi={portalApi}
                registry={registry}
                syncEnabled={syncEnabled}
                syncWindow={syncWindow}
                slotLimits={slotLimits}
                renderWorkspace={renderWorkspace}
              />
            </WorkbenchStateViewContext.Provider>
          </NodeTransportRegistryProvider>
        </WorkbenchStoreContext.Provider>
      </UiPreferencesProvider>
    </ThemeProvider>
  );
}

export default WorkbenchShellApp;

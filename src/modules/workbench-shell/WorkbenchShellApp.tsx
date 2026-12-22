import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';

import type { EmbeddedWorkspaceProps } from '@/modules/project-workspace';
import { createPortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import { WorkbenchLayout, useIsMobileViewport } from '@/modules/workbench-shell/layout';
import { sessionKey, splitSessionKey } from '@/modules/workbench-shell/model';
import type { ProjectTabId } from '@/modules/workbench-shell/model';
import { UnifiedCommandPalette } from '@/modules/workbench-shell/palette';
import { OverviewPanel } from '@/modules/workbench-shell/panels/overview';
import type { OverviewNewSessionTarget } from '@/modules/workbench-shell/panels/overview';
import { ProjectHubPanel } from '@/modules/workbench-shell/panels/project';
import type { NewSessionLaunchParams } from '@/modules/workbench-shell/panels/project';
import { SettingsPanel } from '@/modules/workbench-shell/panels/settings';
import type { SettingsSectionFilter } from '@/modules/workbench-shell/panels/settings';
import { ensureAndroidCallbackBridge } from '@/modules/workbench-shell/platform';
import { useWorkbenchRoute } from '@/modules/workbench-shell/routing';
import {
  buildActiveWorkspaceContext,
  collectAttentionSessionTargets,
  normalizeWorkbenchRuntime,
  resolveDefaultLaunchNodeId,
} from '@/modules/workbench-shell/runtimeConfig';
import { WorkbenchSidebar, orderMachines, orderProjects } from '@/modules/workbench-shell/sidebar';
import type { SidebarBatchAction, SidebarSessionAction } from '@/modules/workbench-shell/sidebar';
import {
  WorkbenchStateViewContext,
  WorkbenchStoreContext,
  createLiveStateView,
  createWorkbenchStore,
  patchWorkbenchSessions,
  pushWorkbenchToast,
  useWorkbenchKey,
  useWorkbenchStore,
} from '@/modules/workbench-shell/store';
import type {
  WorkbenchProject,
  WorkbenchRoute,
  WorkbenchStore,
} from '@/modules/workbench-shell/store';
import { useWorkbenchSync } from '@/modules/workbench-shell/sync/useWorkbenchSync';
import { CreateProjectDialog, WorkbenchMessagesView } from '@/modules/workbench-shell/WorkbenchDialogs';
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
import { Button } from '@/shared/ui';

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

function computeRouteTitle(
  route: WorkbenchRoute,
  projectsById: WorkbenchStore['getState'] extends () => infer S
    ? S extends { projectsById: infer P }
      ? P
      : never
    : never,
  sessionsByKey: WorkbenchStore['getState'] extends () => infer S
    ? S extends { sessionsByKey: infer P }
      ? P
      : never
    : never,
  sharedGrantsById: WorkbenchStore['getState'] extends () => infer S
    ? S extends { sharedGrantsById: infer P }
      ? P
      : never
    : never,
): string {
  switch (route.kind) {
    case 'overview':
      if (route.tab === 'usage') return '用量';
      if (route.tab === 'messages') return '跨用户消息';
      if (route.tab === 'security') return '账号与安全';
      if (route.tab === 'settings' || route.tab === 'admin') return '设置';
      return 'Codey';
    case 'project':
      return projectsById[route.projectId]?.name || '项目';
    case 'session': {
      const summary = sessionsByKey[sessionKey(route.nodeId, route.sessionId)];
      return summary?.title || summary?.summary || '会话';
    }
    case 'new-session':
      return '新会话';
    case 'shared-session':
      return sharedGrantsById[route.grantId]?.title || '共享会话';
    default:
      return 'Codey';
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
  const automationsEnabled = runtime.features.automations !== false;

  const [paletteOpen, setPaletteOpen] = useState(false);
  const [createProjectOpen, setCreateProjectOpen] = useState(false);
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [settingsSubSection, setSettingsSubSection] = useState<'all' | 'machines'>('all');

  const nodeIds = useWorkbenchKey('nodeIds');
  const nodesById = useWorkbenchKey('nodesById');
  const mainNodeId = useWorkbenchKey('mainNodeId');
  const projectIds = useWorkbenchKey('projectIds');
  const projectsById = useWorkbenchKey('projectsById');
  const sessionsByKey = useWorkbenchKey('sessionsByKey');
  const activityByKey = useWorkbenchKey('activityByKey');
  const sharedGrantsById = useWorkbenchKey('sharedGrantsById');
  const ordersByScope = useWorkbenchKey('ordersByScope');

  const {
    route,
    navigate,
    openOverview,
    openProject,
    openSession,
    openNewSession,
  } = useWorkbenchRoute({
    isAdmin,
    syncWindow,
  });

  const { refreshAll, refreshProjects, markSessionRead } = useWorkbenchSync({
    store,
    portalApi,
    registry,
    enabled: syncEnabled,
  });

  useEffect(() => {
    ensureAndroidCallbackBridge();
  }, []);

  const notify = useCallback(
    (message: string, tone: 'info' | 'success' | 'error' = 'info') => {
      pushWorkbenchToast(store, message, tone);
    },
    [store],
  );

  const orderedMachines = useMemo(
    () => orderMachines(nodeIds, nodesById, ordersByScope, mainNodeId),
    [mainNodeId, nodeIds, nodesById, ordersByScope],
  );

  const orderedProjects = useMemo(
    () => orderProjects(projectIds, projectsById, ordersByScope),
    [ordersByScope, projectIds, projectsById],
  );

  const allSessions = useMemo(
    () => Object.values(sessionsByKey),
    [sessionsByKey],
  );

  const routeTitle = useMemo(
    () => computeRouteTitle(route, projectsById, sessionsByKey, sharedGrantsById),
    [projectsById, route, sessionsByKey, sharedGrantsById],
  );

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.title = routeTitle === 'Codey' ? 'Codey Workbench' : `${routeTitle} · Codey`;
    }
  }, [routeTitle]);

  const workspaceContext = useMemo(() => {
    if (route.kind !== 'session' && route.kind !== 'new-session') {
      return { directories: null, directoryChoices: [], files: null };
    }
    return buildActiveWorkspaceContext(route, {
      nodeIds,
      nodesById,
      projectIds,
      projectsById,
      sessionsByKey,
      ordersByScope,
      mainNodeId,
    });
  }, [route, nodeIds, nodesById, projectIds, projectsById, sessionsByKey, ordersByScope, mainNodeId]);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await refreshAll();
    } finally {
      setRefreshing(false);
    }
  }, [refreshAll]);

  const handleNavigate = useCallback(
    (next: WorkbenchRoute) => {
      navigate(next);
      if (next.kind === 'session') {
        void markSessionRead(next.nodeId, next.sessionId);
      }
      setMobileDrawerOpen(false);
    },
    [markSessionRead, navigate],
  );

  const handleOpenSession = useCallback(
    (nodeId: string, sessionId: string, projectId?: string | null) => {
      openSession(nodeId, sessionId, projectId);
      void markSessionRead(nodeId, sessionId);
      setMobileDrawerOpen(false);
    },
    [markSessionRead, openSession],
  );

  const handleStartNewSession = useCallback(
    (
      target?:
        | OverviewNewSessionTarget
        | NewSessionLaunchParams
        | { nodeId?: string; projectId?: string | null; directory?: string; workbenchProjectId?: string },
    ) => {
      const state = store.getState();
      const targetRecord = target as
        | { nodeId?: string; projectId?: string | null; directory?: string; workbenchProjectId?: string }
        | undefined;
      const projectId = targetRecord?.workbenchProjectId ?? targetRecord?.projectId ?? null;
      const resolvedNodeId = targetRecord?.nodeId || resolveDefaultLaunchNodeId(state, projectId);
      if (!resolvedNodeId) {
        notify('暂无可用的在线机器，请先连接节点', 'error');
        return;
      }
      const project = projectId ? state.projectsById[projectId] : null;
      const defaultDir =
        targetRecord?.directory
        ?? project?.directories.find((dir) => dir.nodeId === resolvedNodeId)?.path
        ?? project?.directories[0]?.path;
      openNewSession({
        nodeId: resolvedNodeId,
        projectId,
        ...(defaultDir ? { directory: defaultDir } : {}),
        ...(projectId ? { workbenchProjectId: projectId } : {}),
      });
      setMobileDrawerOpen(false);
    },
    [notify, openNewSession, store],
  );

  const handleTogglePin = useCallback(
    async (targetKey: string, nextPinned: boolean) => {
      const prevPins = store.getState().pinsByScope;
      const currentGlobal = Array.isArray(prevPins.global) ? prevPins.global : [];
      const nextGlobal = nextPinned
        ? [targetKey, ...currentGlobal.filter((k) => k !== targetKey)]
        : currentGlobal.filter((k) => k !== targetKey);
      store.setState((state) => ({
        pinsByScope: { ...state.pinsByScope, global: nextGlobal },
      }));
      try {
        await portalApi.pins.update({
          scope: 'global',
          key: targetKey,
          pinned: nextPinned,
          pins: nextGlobal,
        });
      } catch (err) {
        store.setState({ pinsByScope: prevPins });
        notify(err instanceof Error ? err.message : '更新置顶状态失败', 'error');
      }
    },
    [notify, portalApi, store],
  );

  const handleMarkReads = useCallback(
    async (reads: Array<{ nodeId: string; sessionId: string; at: number }>) => {
      if (reads.length === 0) return;
      try {
        await portalApi.activity.markReads(reads);
        for (const item of reads) {
          void markSessionRead(item.nodeId, item.sessionId, item.at);
        }
      } catch (err) {
        notify(err instanceof Error ? err.message : '标记已读失败', 'error');
      }
    },
    [markSessionRead, notify, portalApi],
  );

  const handleArchiveSessions = useCallback(
    async (keys: readonly string[]) => {
      const changes: Array<{ nodeId: string; sessionId: string; provider?: string; change: string }> = [];
      const patches: Record<string, typeof sessionsByKey[string]> = {};
      const state = store.getState();
      for (const key of keys) {
        const parts = splitSessionKey(key);
        if (!parts) continue;
        const existing = state.sessionsByKey[key];
        changes.push({
          nodeId: parts.nodeId,
          sessionId: parts.sessionId,
          ...(existing?.provider ? { provider: existing.provider } : {}),
          change: 'archived',
        });
        if (existing) {
          patches[key] = { ...existing, archived: true };
        }
      }
      if (changes.length === 0) return;
      if (Object.keys(patches).length > 0) {
        patchWorkbenchSessions(store, patches);
      }
      try {
        await portalApi.activity.applyChanges(changes);
        notify(`已归档 ${changes.length} 个会话`, 'success');
      } catch (err) {
        notify(err instanceof Error ? err.message : '归档会话失败', 'error');
        await refreshAll();
      }
    },
    [notify, portalApi, refreshAll, store],
  );

  const handleSessionAction = useCallback(
    (action: SidebarSessionAction, targetKey: string) => {
      const parts = splitSessionKey(targetKey);
      if (!parts) return;
      const summary = store.getState().sessionsByKey[targetKey];
      switch (action) {
        case 'open':
          handleOpenSession(parts.nodeId, parts.sessionId, summary?.projectId ?? null);
          break;
        case 'open-external': {
          const cleanPrefix = `/${runtime.nodeGatewayPrefix.replace(/^\/+|\/+$/g, '')}`;
          const url = `${cleanPrefix}/${encodeURIComponent(parts.nodeId)}/session/${encodeURIComponent(parts.sessionId)}`;
          if (typeof window !== 'undefined') {
            window.open(url, '_blank', 'noopener,noreferrer');
          }
          break;
        }
        case 'pin':
          void handleTogglePin(targetKey, true);
          break;
        case 'unpin':
          void handleTogglePin(targetKey, false);
          break;
        case 'mark-read':
          void markSessionRead(parts.nodeId, parts.sessionId);
          break;
        case 'archive':
          void handleArchiveSessions([targetKey]);
          break;
        case 'share':
          void (async () => {
            try {
              const result = await portalApi.sharedSessions.create({
                nodeId: parts.nodeId,
                sessionId: parts.sessionId,
                title: summary?.title || summary?.summary || parts.sessionId,
                ...(summary?.provider ? { provider: summary.provider } : {}),
              });
              const shareUrl = typeof result?.url === 'string' ? result.url : null;
              if (shareUrl && typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
                await navigator.clipboard.writeText(shareUrl).catch(() => {});
                notify('共享链接已复制到剪贴板', 'success');
              } else {
                notify('已创建会话共享', 'success');
              }
              await refreshAll();
            } catch (err) {
              notify(err instanceof Error ? err.message : '创建共享失败', 'error');
            }
          })();
          break;
      }
    },
    [
      handleArchiveSessions,
      handleOpenSession,
      handleTogglePin,
      markSessionRead,
      notify,
      portalApi,
      refreshAll,
      runtime.nodeGatewayPrefix,
      store,
    ],
  );

  const handleBatchSessionAction = useCallback(
    (action: SidebarBatchAction, keys: readonly string[]) => {
      if (keys.length === 0) return;
      if (action === 'pin' || action === 'unpin') {
        const nextPinned = action === 'pin';
        for (const key of keys) {
          void handleTogglePin(key, nextPinned);
        }
        return;
      }
      if (action === 'mark-read') {
        const now = Date.now();
        const reads = keys
          .map((key) => splitSessionKey(key))
          .filter((parts): parts is NonNullable<typeof parts> => parts !== null)
          .map((parts) => ({ nodeId: parts.nodeId, sessionId: parts.sessionId, at: now }));
        void handleMarkReads(reads);
        return;
      }
      if (action === 'archive') {
        void handleArchiveSessions(keys);
      }
    },
    [handleArchiveSessions, handleMarkReads, handleTogglePin],
  );

  const handleDecideInboxMessage = useCallback(
    async (messageId: string, action: 'approve' | 'reject') => {
      try {
        await portalApi.messages.decide(messageId, action);
        notify(action === 'approve' ? '已交给 agent 处理' : '已拒绝消息', 'success');
        await refreshAll();
      } catch (err) {
        notify(err instanceof Error ? err.message : '处理消息失败', 'error');
      }
    },
    [notify, portalApi, refreshAll],
  );

  const handleCreateProject = useCallback(
    async (input: { name: string; description: string }) => {
      const response = await portalApi.projects.create({
        name: input.name,
        ...(input.description ? { description: input.description } : {}),
      });
      await refreshProjects();
      const created =
        response && typeof response.project === 'object' && response.project
          ? (response.project as Record<string, unknown>)
          : response;
      const createdId = typeof created?.id === 'string' ? created.id : null;
      notify(`已创建项目「${input.name}」`, 'success');
      if (createdId) {
        openProject(createdId, 'sessions');
      }
    },
    [notify, openProject, portalApi, refreshProjects],
  );

  const handleJumpAttentionSession = useCallback(
    (direction: 'prev' | 'next') => {
      const targets = collectAttentionSessionTargets(store.getState());
      if (targets.length === 0) return;
      const activeKey =
        route.kind === 'session' ? sessionKey(route.nodeId, route.sessionId) : null;
      const currentIdx = activeKey ? targets.findIndex((item) => item.key === activeKey) : -1;
      const nextIdx =
        currentIdx < 0
          ? 0
          : direction === 'next'
            ? (currentIdx + 1) % targets.length
            : (currentIdx - 1 + targets.length) % targets.length;
      const target = targets[nextIdx];
      if (target) {
        handleOpenSession(target.nodeId, target.sessionId, target.projectId);
      }
    },
    [handleOpenSession, route, store],
  );

  const handleChooseDirectory = useCallback(
    (index: number) => {
      const choice = workspaceContext.directoryChoices[index];
      if (!choice) return;
      openNewSession(
        {
          nodeId: choice.nodeId,
          projectId: choice.projectId,
          directory: choice.directory,
          ...(choice.workbenchProjectId ? { workbenchProjectId: choice.workbenchProjectId } : {}),
        },
        { replace: true },
      );
    },
    [openNewSession, workspaceContext.directoryChoices],
  );

  const handleWorkspaceSessionNavigate = useCallback(
    (nodeId: string, sessionId: string | null, options?: { replace?: boolean }) => {
      if (!sessionId) return;
      const existing = store.getState().sessionsByKey[sessionKey(nodeId, sessionId)];
      openSession(nodeId, sessionId, existing?.projectId ?? null, options);
      void markSessionRead(nodeId, sessionId);
    },
    [markSessionRead, openSession, store],
  );

  const handleToggleSidebarCollapse = useCallback(() => {
    store.setState((state) => ({ sidebarCollapsed: !state.sidebarCollapsed }));
  }, [store]);

  const handleProjectUpdated = useCallback(
    async (updated?: WorkbenchProject) => {
      if (updated) {
        store.setState((state) => ({
          projectsById: { ...state.projectsById, [updated.id]: updated },
        }));
      }
      await refreshProjects();
    },
    [refreshProjects, store],
  );

  const handleProjectDeleted = useCallback(
    (projectId: string) => {
      store.setState((state) => {
        const nextById = { ...state.projectsById };
        delete nextById[projectId];
        return {
          projectIds: state.projectIds.filter((id) => id !== projectId),
          projectsById: nextById,
        };
      });
      openOverview('activity', { replace: true });
    },
    [openOverview, store],
  );

  const handleMainNodeChange = useCallback(
    (nextMainNodeId: string | null) => {
      store.setState({ mainNodeId: nextMainNodeId });
    },
    [store],
  );

  const isWorkspaceRoute = route.kind === 'session' || route.kind === 'new-session';

  const settingsSection: SettingsSectionFilter =
    route.kind === 'overview' && route.tab === 'usage'
      ? 'usage'
      : route.kind === 'overview' && route.tab === 'security'
        ? 'security'
        : settingsSubSection;

  const handleSettingsSectionChange = useCallback(
    (section: SettingsSectionFilter) => {
      if (section === 'usage') {
        openOverview('usage', { replace: true });
      } else if (section === 'security') {
        openOverview('security', { replace: true });
      } else {
        setSettingsSubSection(section);
        openOverview('settings', { replace: true });
      }
    },
    [openOverview],
  );

  const activeProject = route.kind === 'project' ? projectsById[route.projectId] ?? null : null;

  const sidebarNode = (
    <WorkbenchSidebar
      onNavigate={handleNavigate}
      onOpenCommandPalette={() => setPaletteOpen(true)}
      onRefresh={() => void handleRefresh()}
      refreshing={refreshing}
      onCreateProject={() => setCreateProjectOpen(true)}
      onStartNewSession={handleStartNewSession}
      onTogglePin={(key, nextPinned) => void handleTogglePin(key, nextPinned)}
      onSessionAction={handleSessionAction}
      onBatchSessionAction={handleBatchSessionAction}
      onToggleCollapse={handleToggleSidebarCollapse}
      onMobileItemSelect={() => setMobileDrawerOpen(false)}
      isDarkMode={isDarkMode}
      onToggleTheme={toggleDarkMode}
      principal={{
        username: runtime.principal.username,
        role: runtime.principal.role,
      }}
      legacyFallbackUrl={runtime.features.legacyFallbackUrl}
    />
  );

  return (
    <>
      <WorkbenchLayout
        sidebar={sidebarNode}
        mobileTitle={routeTitle}
        mobileDrawerOpen={mobileDrawerOpen}
        onMobileDrawerOpenChange={setMobileDrawerOpen}
        onOpenCommandPalette={() => setPaletteOpen(true)}
        onOpenOverview={() => openOverview('activity')}
        onJumpAttentionSession={handleJumpAttentionSession}
      >
        {/* Always mounted so retained multi-machine EmbeddedWorkspace slots preserve DOM, scroll, and editor state */}
        <div
          className={
            isWorkspaceRoute
              ? 'flex h-full min-h-0 flex-1 flex-col overflow-hidden'
              : 'hidden'
          }
          data-testid="workbench-workspace-layer"
        >
          <RetainedWorkspaceHost
            route={route}
            portalPrincipal={runtime.principal}
            isMobile={isMobile}
            directories={workspaceContext.directories}
            files={workspaceContext.files}
            limits={slotLimits}
            onChooseDirectory={handleChooseDirectory}
            onSessionNavigate={handleWorkspaceSessionNavigate}
            onEmbeddedMenuClick={() => setMobileDrawerOpen(true)}
            renderWorkspace={renderWorkspace}
          />
        </div>

        {route.kind === 'overview' && route.tab === 'activity' && (
          <OverviewPanel
            onOpenSession={handleOpenSession}
            onOpenProject={(projectId, tab) => openProject(projectId, tab)}
            onNewSession={handleStartNewSession}
            onOpenOverviewTab={(tab) => openOverview(tab)}
            onMarkAllRead={handleMarkReads}
            onDecideInboxMessage={handleDecideInboxMessage}
            onRefresh={handleRefresh}
            refreshing={refreshing}
          />
        )}

        {route.kind === 'overview' && route.tab === 'messages' && (
          <WorkbenchMessagesView
            portalApi={portalApi}
            onDecideMessage={handleDecideInboxMessage}
            onRefresh={handleRefresh}
            onNotify={notify}
          />
        )}

        {route.kind === 'overview'
          && (route.tab === 'settings'
            || route.tab === 'security'
            || route.tab === 'usage'
            || route.tab === 'admin') && (
            <SettingsPanel
              portalApi={portalApi}
              machines={orderedMachines}
              projects={orderedProjects}
              sessions={allSessions}
              mainNodeId={mainNodeId}
              principal={{
                username: runtime.principal.username,
                role: runtime.principal.role,
              }}
              legacyFallbackUrl={runtime.features.legacyFallbackUrl}
              uiRelease={runtime.uiRelease}
              section={settingsSection}
              onSectionChange={handleSettingsSectionChange}
              onMainNodeChange={handleMainNodeChange}
              onRefreshMachines={handleRefresh}
              onOpenSession={(nodeId, sessionId) => handleOpenSession(nodeId, sessionId)}
              onNotify={notify}
            />
          )}

        {route.kind === 'project' && (
          activeProject ? (
            <ProjectHubPanel
              project={activeProject}
              projects={orderedProjects}
              machines={orderedMachines}
              sessions={allSessions}
              activityByKey={activityByKey}
              portalApi={portalApi}
              transportRegistry={registry}
              activeTab={route.tab}
              onTabChange={(nextTab: ProjectTabId) => openProject(activeProject.id, nextTab)}
              automationsEnabled={automationsEnabled}
              onBackToOverview={() => openOverview('activity')}
              onOpenSession={(nodeId, sessionId) => handleOpenSession(nodeId, sessionId, activeProject.id)}
              onNewSession={handleStartNewSession}
              onMarkReads={handleMarkReads}
              onProjectUpdated={handleProjectUpdated}
              onProjectDeleted={handleProjectDeleted}
              onRefresh={handleRefresh}
              onNotify={notify}
            />
          ) : (
            <div
              className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center"
              data-testid="workbench-project-not-found"
            >
              <p className="text-sm text-muted-foreground">未找到该项目或项目列表正在加载中。</p>
              <Button type="button" variant="outline" size="sm" onClick={() => openOverview('activity')}>
                返回总览
              </Button>
            </div>
          )
        )}

        {route.kind === 'shared-session' && (
          <SharedSessionInline
            grantId={route.grantId}
            grant={sharedGrantsById[route.grantId] ?? null}
            apiRoot={route.apiRoot}
            viewerUsername={runtime.principal.username}
            sharedSessionPrefix={runtime.sharedSessionPrefix}
          />
        )}
      </WorkbenchLayout>

      <UnifiedCommandPalette
        open={paletteOpen}
        onOpenChange={setPaletteOpen}
        onNavigate={handleNavigate}
        onNewSession={handleStartNewSession}
        onOpenProjectAutomations={(projectId) => openProject(projectId, 'automations')}
        legacyFallbackUrl={runtime.features.legacyFallbackUrl}
        isAdmin={isAdmin}
        automationsEnabled={automationsEnabled}
        onToggleTheme={toggleDarkMode}
        onToggleSidebar={handleToggleSidebarCollapse}
      />

      <CreateProjectDialog
        open={createProjectOpen}
        onOpenChange={setCreateProjectOpen}
        onCreate={handleCreateProject}
      />
    </>
  );
}

/**
 * Root React component for the Unified React Shell (`/workbench`).
 * Hosts zero `<iframe>` elements — Overview, Project Hub (with Track 4 Automations),
 * Usage, Settings, Messages, Shared Sessions, and retained multi-machine native
 * `EmbeddedWorkspace` slots all render inside one React tree.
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
    () => externalPortalApi ?? createPortalApiClient({ baseUrl: runtime.portalApiBase }),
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

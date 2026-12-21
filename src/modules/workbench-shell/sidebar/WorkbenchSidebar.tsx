import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Archive,
  BarChart3,
  CheckCheck,
  CheckSquare,
  ChevronRight,
  FolderKanban,
  FolderPlus,
  Inbox,
  Moon,
  PanelLeftClose,
  Pin,
  Plus,
  RefreshCw,
  Search,
  Server,
  Settings,
  Share2,
  Shield,
  Sun,
  X,
} from 'lucide-react';

import { SidebarMachineRow } from '@/modules/workbench-shell/sidebar/SidebarMachineRow';
import { SidebarSessionRow } from '@/modules/workbench-shell/sidebar/SidebarSessionRow';
import {
  buildPinnedSessionForest,
  buildSidebarSessionForest,
  extractPinnedKeys,
  filterSharedGrants,
  isSidebarAttentionEqual,
  orderMachines,
  orderProjects,
  selectSidebarAttentionCounts,
} from '@/modules/workbench-shell/sidebar/sidebarModel';
import type {
  SidebarBatchAction,
  SidebarSessionAction,
  SidebarViewMode,
} from '@/modules/workbench-shell/sidebar/sidebarModel';
import {
  setWorkbenchRoute,
  useWorkbenchFields,
  useWorkbenchKey,
  useWorkbenchStore,
} from '@/modules/workbench-shell/store';
import type { WorkbenchRoute } from '@/modules/workbench-shell/store';
import { setNewUiMode, useNewUiMode } from '@/shared/newUiMode';
import { cn } from '@/shared/utils';

export type WorkbenchSidebarPrincipal = {
  username?: string;
  role?: 'admin' | 'user';
};

export type WorkbenchSidebarProps = {
  /** Called when the user navigates to a route. Defaults to updating `WorkbenchStore.activeRoute`. */
  onNavigate?: (route: WorkbenchRoute) => void;
  /** Opens the Unified Command Palette (`Ctrl/Cmd+K`). */
  onOpenCommandPalette?: () => void;
  /** Triggers a manual workbench data refresh. */
  onRefresh?: () => void;
  /** Marks the refresh button as busy. */
  refreshing?: boolean;
  /** Opens the create-project dialog. */
  onCreateProject?: () => void;
  /** Starts a new session scoped to a project and/or node. */
  onStartNewSession?: (target: { nodeId?: string; projectId?: string | null; directory?: string }) => void;
  /** Persists a single-session pin toggle. */
  onTogglePin?: (sessionKey: string, nextPinned: boolean) => void;
  /** Handles session overflow menu actions (`mark-read`, `share`, `archive`, `open-external`, etc.). */
  onSessionAction?: (action: SidebarSessionAction, sessionKey: string) => void;
  /** Handles multi-select batch actions (`pin`, `unpin`, `mark-read`, `archive`). */
  onBatchSessionAction?: (action: SidebarBatchAction, sessionKeys: readonly string[]) => void;
  /** Collapses the desktop sidebar into the 44px rail. */
  onToggleCollapse?: () => void;
  /** Invoked after choosing a navigation item so mobile drawers can close. */
  onMobileItemSelect?: () => void;
  /** Current theme dark state (optional; Wave B passes `useTheme().isDarkMode`). */
  isDarkMode?: boolean;
  /** Theme toggle callback (optional; Wave B passes `useTheme().toggleDarkMode`). */
  onToggleTheme?: () => void;
  /** Logged-in principal summary (used to show admin dock link when `role === 'admin'`). */
  principal?: WorkbenchSidebarPrincipal | null;
  /** Optional legacy escape-hatch link (e.g. `/workbench?legacy=1`). */
  legacyFallbackUrl?: string;
  /** Initial sidebar grouping view (`projects` | `machines`). */
  defaultViewMode?: SidebarViewMode;
  /** Deterministic clock timestamp override for tests. */
  now?: number;
  /** Optional render-count probe forwarded to each `SidebarSessionRow` (for performance tests). */
  onSessionRowRender?: (sessionKey: string) => void;
  className?: string;
};

/**
 * Isolated Overview/Focus navigation row. Subscribes only to derived attention counts
 * so unrelated activity patches don't cause the whole sidebar tree to re-render.
 */
function SidebarOverviewRow({
  isNewUi,
  onOpenOverview,
}: {
  isNewUi: boolean;
  onOpenOverview: () => void;
}) {
  const counts = useWorkbenchFields(
    ['activityByKey', 'inboxMessagesById', 'activeRoute'] as const,
    selectSidebarAttentionCounts,
    isSidebarAttentionEqual,
  );
  const urgent = counts.waiting + counts.inbox;

  return (
    <button
      type="button"
      className={cn('wb-overview-row', counts.active && 'is-active')}
      aria-current={counts.active ? 'page' : undefined}
      onClick={onOpenOverview}
    >
      <span className="wb-overview-row-left">
        <Inbox className="h-4 w-4 shrink-0 opacity-75" aria-hidden />
        <span className="wb-overview-row-title">{isNewUi ? '待处理' : '总览'}</span>
      </span>
      <span className="wb-overview-row-badges">
        {urgent > 0 && (
          <span
            className="wb-sb-count is-urgent"
            title={`${urgent} 项等你处理`}
            data-testid="sidebar-urgent-count"
          >
            {urgent}
          </span>
        )}
        {urgent === 0 && counts.unread > 0 && (
          <span
            className="wb-sb-count"
            title={`${counts.unread} 个待看会话`}
            data-testid="sidebar-unread-count"
          >
            {counts.unread}
          </span>
        )}
      </span>
    </button>
  );
}

/**
 * Unified Workbench Sidebar:
 * - Projects & Machines dual views with collapsible sections
 * - Pinned sessions, nested subagent trees, shared sessions
 * - Instant search + `⌘K` Command Palette trigger
 * - Multi-select batch action bar
 * - Bottom utility dock (Usage / Settings / Admin / Theme / New UI switch)
 * - Strictly O(1) per-session activity subscriptions (zero whole-tree re-renders on stream ticks)
 */
export function WorkbenchSidebar({
  onNavigate,
  onOpenCommandPalette,
  onRefresh,
  refreshing = false,
  onCreateProject,
  onStartNewSession,
  onTogglePin,
  onSessionAction,
  onBatchSessionAction,
  onToggleCollapse,
  onMobileItemSelect,
  isDarkMode,
  onToggleTheme,
  principal = null,
  legacyFallbackUrl,
  defaultViewMode = 'projects',
  now: nowOverride,
  onSessionRowRender,
  className,
}: WorkbenchSidebarProps) {
  const store = useWorkbenchStore();
  const projectIds = useWorkbenchKey('projectIds');
  const projectsById = useWorkbenchKey('projectsById');
  const nodeIds = useWorkbenchKey('nodeIds');
  const nodesById = useWorkbenchKey('nodesById');
  const sessionsByKey = useWorkbenchKey('sessionsByKey');
  const pinsByScope = useWorkbenchKey('pinsByScope');
  const ordersByScope = useWorkbenchKey('ordersByScope');
  const sharedGrantsById = useWorkbenchKey('sharedGrantsById');
  const activeRoute = useWorkbenchKey('activeRoute');
  const sidebarSearch = useWorkbenchKey('sidebarSearch');
  const collapsedSections = useWorkbenchKey('sidebarCollapsedSections');
  const mainNodeId = useWorkbenchKey('mainNodeId');
  const storeNewUi = useWorkbenchKey('newUiMode');
  const docNewUi = useNewUiMode();
  const isNewUi = storeNewUi || docNewUi;

  const [viewMode, setViewMode] = useState<SidebarViewMode>(defaultViewMode);
  const [multiSelectMode, setMultiSelectMode] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);
  const [clockNow, setClockNow] = useState<number>(() => nowOverride ?? Date.now());

  useEffect(() => {
    if (nowOverride !== undefined) return undefined;
    const timer = window.setInterval(() => setClockNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [nowOverride]);

  const effectiveNow = nowOverride ?? clockNow;
  const queryLower = sidebarSearch.trim().toLowerCase();
  const activeSessionKey =
    activeRoute.kind === 'session' ? `${activeRoute.nodeId}/${activeRoute.sessionId}` : '';

  const navigateTo = useCallback(
    (route: WorkbenchRoute) => {
      if (onNavigate) {
        onNavigate(route);
      } else {
        setWorkbenchRoute(store, route);
      }
      onMobileItemSelect?.();
    },
    [onMobileItemSelect, onNavigate, store],
  );

  const handleOpenOverview = useCallback(() => {
    navigateTo({ kind: 'overview', tab: 'activity' });
  }, [navigateTo]);

  const handleSelectSession = useCallback(
    (nodeId: string, sessionId: string, projectId: string | null) => {
      navigateTo({ kind: 'session', nodeId, sessionId, projectId });
    },
    [navigateTo],
  );

  const handleToggleCollapseSection = useCallback(
    (sectionId: string) => {
      store.setState((state) => ({
        sidebarCollapsedSections: {
          ...state.sidebarCollapsedSections,
          [sectionId]: !state.sidebarCollapsedSections[sectionId],
        },
      }));
    },
    [store],
  );

  const handleSearchChange = useCallback(
    (value: string) => {
      store.setState({ sidebarSearch: value });
    },
    [store],
  );

  const handleToggleCollapseSidebar = useCallback(() => {
    if (onToggleCollapse) {
      onToggleCollapse();
    } else {
      store.setState((state) => ({ sidebarCollapsed: !state.sidebarCollapsed }));
    }
  }, [onToggleCollapse, store]);

  const handleToggleNewUi = useCallback(() => {
    const next = !isNewUi;
    setNewUiMode(next);
    store.setState({ newUiMode: next });
  }, [isNewUi, store]);

  const handleToggleTheme = useCallback(() => {
    if (onToggleTheme) {
      onToggleTheme();
    } else if (typeof document !== 'undefined') {
      document.documentElement.classList.toggle('dark');
    }
  }, [onToggleTheme]);

  const handleToggleSelect = useCallback((key: string) => {
    setSelectedKeys((prev) =>
      prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key],
    );
  }, []);

  const handleExitMultiSelect = useCallback(() => {
    setMultiSelectMode(false);
    setSelectedKeys([]);
  }, []);

  const handleBatchAction = useCallback(
    (action: SidebarBatchAction) => {
      if (selectedKeys.length === 0) return;
      onBatchSessionAction?.(action, selectedKeys);
      setSelectedKeys([]);
      setMultiSelectMode(false);
    },
    [onBatchSessionAction, selectedKeys],
  );

  const allSessions = useMemo(() => Object.values(sessionsByKey), [sessionsByKey]);
  const pinnedKeys = useMemo(() => extractPinnedKeys(pinsByScope), [pinsByScope]);
  const pinnedKeySet = useMemo(() => new Set(pinnedKeys), [pinnedKeys]);
  const selectedKeySet = useMemo(() => new Set(selectedKeys), [selectedKeys]);

  const orderedProjects = useMemo(
    () => orderProjects(projectIds, projectsById, ordersByScope),
    [ordersByScope, projectIds, projectsById],
  );

  const orderedMachines = useMemo(
    () => orderMachines(nodeIds, nodesById, ordersByScope, mainNodeId),
    [mainNodeId, nodeIds, nodesById, ordersByScope],
  );

  const { forest: pinnedForest, heldKeys: pinnedHeldKeys } = useMemo(
    () =>
      buildPinnedSessionForest(pinnedKeys, allSessions, {
        queryLower,
        nodesById,
        projectsById,
      }),
    [allSessions, nodesById, pinnedKeys, projectsById, queryLower],
  );

  const projectForests = useMemo(() => {
    const map = new Map<string, ReturnType<typeof buildSidebarSessionForest>>();
    for (const project of orderedProjects) {
      const list = allSessions.filter(
        (session) => session.projectId === project.id && !pinnedHeldKeys.has(session.key),
      );
      map.set(
        project.id,
        buildSidebarSessionForest(list, { queryLower, nodesById, projectsById }),
      );
    }
    return map;
  }, [allSessions, nodesById, orderedProjects, pinnedHeldKeys, projectsById, queryLower]);

  const ungroupedForest = useMemo(() => {
    const knownProjectIds = new Set(projectIds);
    const list = allSessions.filter(
      (session) =>
        (!session.projectId || !knownProjectIds.has(session.projectId))
        && !pinnedHeldKeys.has(session.key),
    );
    return buildSidebarSessionForest(list, { queryLower, nodesById, projectsById });
  }, [allSessions, nodesById, pinnedHeldKeys, projectIds, projectsById, queryLower]);

  const machineForests = useMemo(() => {
    const map = new Map<string, ReturnType<typeof buildSidebarSessionForest>>();
    for (const node of orderedMachines) {
      const list = allSessions.filter(
        (session) => session.nodeId === node.id && !pinnedHeldKeys.has(session.key),
      );
      map.set(node.id, buildSidebarSessionForest(list, { queryLower, nodesById, projectsById }));
    }
    return map;
  }, [allSessions, nodesById, orderedMachines, pinnedHeldKeys, projectsById, queryLower]);

  const sharedGrants = useMemo(
    () => filterSharedGrants(sharedGrantsById, queryLower),
    [queryLower, sharedGrantsById],
  );

  const visibleProjects = useMemo(() => {
    if (!queryLower) return orderedProjects;
    return orderedProjects.filter(
      (project) =>
        project.name.toLowerCase().includes(queryLower)
        || (project.description ?? '').toLowerCase().includes(queryLower)
        || (projectForests.get(project.id)?.length ?? 0) > 0,
    );
  }, [orderedProjects, projectForests, queryLower]);

  const visibleMachines = useMemo(() => {
    if (!queryLower) return orderedMachines;
    return orderedMachines.filter(
      (node) =>
        node.name.toLowerCase().includes(queryLower)
        || node.id.toLowerCase().includes(queryLower)
        || (machineForests.get(node.id)?.length ?? 0) > 0,
    );
  }, [machineForests, orderedMachines, queryLower]);

  const isAdmin = principal?.role === 'admin';

  return (
    <aside className={cn('wb-sidebar', className)} aria-label="工作台侧栏">
      {/* Brand header */}
      <div className="wb-brand">
        <button
          type="button"
          className="wb-logo"
          onClick={handleOpenOverview}
          aria-label="返回 Codey 总览"
        >
          <span className="wb-logo-mark" aria-hidden="true">
            C
          </span>
          <span className="wb-logo-text">Codey</span>
        </button>

        <div className="wb-brand-actions">
          {onCreateProject && (
            <button
              type="button"
              className="wb-icon-button"
              aria-label="新建项目"
              title="新建项目"
              onClick={onCreateProject}
            >
              <FolderPlus className="h-4 w-4" aria-hidden />
            </button>
          )}
          <button
            type="button"
            className={cn('wb-icon-button', multiSelectMode && 'is-active')}
            aria-label={multiSelectMode ? '退出多选模式' : '多选会话'}
            aria-pressed={multiSelectMode}
            title="批量管理会话"
            onClick={() => {
              if (multiSelectMode) handleExitMultiSelect();
              else setMultiSelectMode(true);
            }}
          >
            <CheckSquare className="h-4 w-4" aria-hidden />
          </button>
          {onRefresh && (
            <button
              type="button"
              className="wb-icon-button"
              aria-label="刷新全部"
              aria-busy={refreshing}
              title="刷新项目与会话"
              onClick={onRefresh}
            >
              <RefreshCw className={cn('h-4 w-4', refreshing && 'animate-spin')} aria-hidden />
            </button>
          )}
          <button
            type="button"
            className="wb-icon-button wb-collapse-btn"
            aria-label="收起侧栏"
            title="收起侧栏 (Ctrl/Cmd+B)"
            onClick={handleToggleCollapseSidebar}
          >
            <PanelLeftClose className="h-4 w-4" aria-hidden />
          </button>
        </div>
      </div>

      {/* Search + Command Palette trigger */}
      <div className="wb-search">
        <Search className="wb-search-icon" aria-hidden />
        <input
          type="search"
          className="wb-search-input"
          placeholder="搜索项目、会话或机器..."
          aria-label="搜索侧栏"
          value={sidebarSearch}
          onChange={(event) => handleSearchChange(event.target.value)}
        />
        {sidebarSearch ? (
          <button
            type="button"
            className="wb-search-clear"
            aria-label="清除搜索"
            onClick={() => handleSearchChange('')}
          >
            <X className="h-3.5 w-3.5" aria-hidden />
          </button>
        ) : onOpenCommandPalette ? (
          <button
            type="button"
            className="wb-search-kbd"
            aria-label="打开统一命令面板"
            title="打开命令面板 (Ctrl/Cmd+K)"
            onClick={onOpenCommandPalette}
          >
            ⌘K
          </button>
        ) : null}
      </div>

      {/* Overview / Focus row */}
      <div className="wb-sidebar-primary-nav">
        <SidebarOverviewRow isNewUi={isNewUi} onOpenOverview={handleOpenOverview} />
      </div>

      {/* Projects / Machines segmented view switch */}
      <div className="wb-view-switch" role="group" aria-label="侧栏视图切换">
        <button
          type="button"
          className={cn('wb-view-switch-btn', viewMode === 'projects' && 'is-active')}
          aria-pressed={viewMode === 'projects'}
          onClick={() => setViewMode('projects')}
        >
          <FolderKanban className="h-3.5 w-3.5" aria-hidden />
          <span>项目</span>
        </button>
        <button
          type="button"
          className={cn('wb-view-switch-btn', viewMode === 'machines' && 'is-active')}
          aria-pressed={viewMode === 'machines'}
          onClick={() => setViewMode('machines')}
        >
          <Server className="h-3.5 w-3.5" aria-hidden />
          <span>机器</span>
        </button>
      </div>

      {/* Scrollable tree */}
      <nav className="wb-tree" aria-label={viewMode === 'projects' ? '项目与会话树' : '机器与会话树'}>
        {/* Pinned sessions */}
        {pinnedForest.length > 0 && (
          <section className="wb-group wb-group-pinned" data-section="pinned">
            <div className="wb-group-header">
              <button
                type="button"
                className="wb-group-toggle"
                aria-expanded={!collapsedSections.pinned}
                onClick={() => handleToggleCollapseSection('pinned')}
              >
                <ChevronRight
                  className={cn(
                    'h-3.5 w-3.5 shrink-0 transition-transform',
                    !collapsedSections.pinned && 'rotate-90',
                  )}
                  aria-hidden
                />
                <Pin className="h-3 w-3 shrink-0 opacity-70" aria-hidden />
                <span className="wb-group-name">置顶</span>
                <span className="wb-group-count">{pinnedForest.length}</span>
              </button>
            </div>
            {!collapsedSections.pinned && (
              <div className="wb-group-list">
                {pinnedForest.map((treeNode) => (
                  <SidebarSessionRow
                    key={treeNode.key}
                    treeNode={treeNode}
                    activeSessionKey={activeSessionKey}
                    pinnedKeySet={pinnedKeySet}
                    multiSelectMode={multiSelectMode}
                    selectedKeySet={selectedKeySet}
                    showMachineMeta
                    showProjectMeta
                    now={effectiveNow}
                    onSelectSession={handleSelectSession}
                    onToggleSelect={handleToggleSelect}
                    onTogglePin={onTogglePin}
                    onSessionAction={onSessionAction}
                    onRenderTrack={onSessionRowRender}
                  />
                ))}
              </div>
            )}
          </section>
        )}

        {/* Projects view */}
        {viewMode === 'projects' && (
          <>
            {visibleProjects.map((project) => {
              const sectionId = `project:${project.id}`;
              const isCollapsed = Boolean(collapsedSections[sectionId]);
              const isProjectActive =
                activeRoute.kind === 'project' && activeRoute.projectId === project.id;
              const forest = projectForests.get(project.id) ?? [];

              return (
                <section
                  key={project.id}
                  className="wb-group wb-workbench-project"
                  data-project-id={project.id}
                >
                  <div className={cn('wb-group-header', isProjectActive && 'is-active')}>
                    <button
                      type="button"
                      className="wb-group-caret"
                      aria-label={isCollapsed ? `展开项目 ${project.name}` : `收起项目 ${project.name}`}
                      aria-expanded={!isCollapsed}
                      onClick={() => handleToggleCollapseSection(sectionId)}
                    >
                      <ChevronRight
                        className={cn(
                          'h-3.5 w-3.5 transition-transform',
                          !isCollapsed && 'rotate-90',
                        )}
                        aria-hidden
                      />
                    </button>
                    <button
                      type="button"
                      className="wb-group-title-btn"
                      aria-current={isProjectActive ? 'page' : undefined}
                      onClick={() =>
                        navigateTo({ kind: 'project', projectId: project.id, tab: 'sessions' })
                      }
                    >
                      <span className="wb-group-name">{project.name}</span>
                      {forest.length > 0 && (
                        <span className="wb-group-count">{forest.length}</span>
                      )}
                    </button>
                    {onStartNewSession && (
                      <button
                        type="button"
                        className="wb-icon-button wb-group-quick-btn"
                        aria-label={`在 ${project.name} 新建会话`}
                        title={`在 ${project.name} 新建会话`}
                        onClick={() => onStartNewSession({ projectId: project.id })}
                      >
                        <Plus className="h-3.5 w-3.5" aria-hidden />
                      </button>
                    )}
                  </div>

                  {!isCollapsed && forest.length > 0 && (
                    <div className="wb-group-list">
                      {forest.map((treeNode) => (
                        <SidebarSessionRow
                          key={treeNode.key}
                          treeNode={treeNode}
                          activeSessionKey={activeSessionKey}
                          pinnedKeySet={pinnedKeySet}
                          multiSelectMode={multiSelectMode}
                          selectedKeySet={selectedKeySet}
                          showMachineMeta
                          now={effectiveNow}
                          onSelectSession={handleSelectSession}
                          onToggleSelect={handleToggleSelect}
                          onTogglePin={onTogglePin}
                          onSessionAction={onSessionAction}
                          onRenderTrack={onSessionRowRender}
                        />
                      ))}
                    </div>
                  )}
                </section>
              );
            })}

            {/* Ungrouped sessions */}
            {ungroupedForest.length > 0 && (
              <section className="wb-group wb-group-ungrouped" data-section="ungrouped">
                <div className="wb-group-header">
                  <button
                    type="button"
                    className="wb-group-toggle"
                    aria-expanded={!collapsedSections.ungrouped}
                    onClick={() => handleToggleCollapseSection('ungrouped')}
                  >
                    <ChevronRight
                      className={cn(
                        'h-3.5 w-3.5 shrink-0 transition-transform',
                        !collapsedSections.ungrouped && 'rotate-90',
                      )}
                      aria-hidden
                    />
                    <span className="wb-group-name">未归类</span>
                    <span className="wb-group-count">{ungroupedForest.length}</span>
                  </button>
                </div>
                {!collapsedSections.ungrouped && (
                  <div className="wb-group-list">
                    {ungroupedForest.map((treeNode) => (
                      <SidebarSessionRow
                        key={treeNode.key}
                        treeNode={treeNode}
                        activeSessionKey={activeSessionKey}
                        pinnedKeySet={pinnedKeySet}
                        multiSelectMode={multiSelectMode}
                        selectedKeySet={selectedKeySet}
                        showMachineMeta
                        now={effectiveNow}
                        onSelectSession={handleSelectSession}
                        onToggleSelect={handleToggleSelect}
                        onTogglePin={onTogglePin}
                        onSessionAction={onSessionAction}
                        onRenderTrack={onSessionRowRender}
                      />
                    ))}
                  </div>
                )}
              </section>
            )}

            {visibleProjects.length === 0 && ungroupedForest.length === 0 && pinnedForest.length === 0 && (
              <div className="wb-tree-empty">
                {queryLower ? '没有匹配的项目或会话' : '还没有项目或会话'}
              </div>
            )}
          </>
        )}

        {/* Machines view */}
        {viewMode === 'machines' && (
          <>
            {visibleMachines.map((node) => (
              <SidebarMachineRow
                key={node.id}
                nodeId={node.id}
                isMainNode={node.id === mainNodeId}
                collapsed={Boolean(collapsedSections[`machine:${node.id}`])}
                sessionForest={machineForests.get(node.id) ?? []}
                activeSessionKey={activeSessionKey}
                pinnedKeySet={pinnedKeySet}
                multiSelectMode={multiSelectMode}
                selectedKeySet={selectedKeySet}
                now={effectiveNow}
                onToggleCollapse={handleToggleCollapseSection}
                onStartNewSession={
                  onStartNewSession ? (nodeId) => onStartNewSession({ nodeId }) : undefined
                }
                onSelectSession={handleSelectSession}
                onToggleSelect={handleToggleSelect}
                onTogglePin={onTogglePin}
                onSessionAction={onSessionAction}
                onRenderTrack={onSessionRowRender}
              />
            ))}
            {visibleMachines.length === 0 && (
              <div className="wb-tree-empty">
                {queryLower ? '没有匹配的机器' : '还没有在线机器'}
              </div>
            )}
          </>
        )}

        {/* Shared sessions */}
        {sharedGrants.length > 0 && (
          <section className="wb-group wb-group-shared" data-section="shared">
            <div className="wb-group-header">
              <button
                type="button"
                className="wb-group-toggle"
                aria-expanded={!collapsedSections.shared}
                onClick={() => handleToggleCollapseSection('shared')}
              >
                <ChevronRight
                  className={cn(
                    'h-3.5 w-3.5 shrink-0 transition-transform',
                    !collapsedSections.shared && 'rotate-90',
                  )}
                  aria-hidden
                />
                <Share2 className="h-3 w-3 shrink-0 opacity-70" aria-hidden />
                <span className="wb-group-name">共享给我的</span>
                <span className="wb-group-count">{sharedGrants.length}</span>
              </button>
            </div>
            {!collapsedSections.shared && (
              <div className="wb-group-list">
                {sharedGrants.map((grant) => {
                  const isSharedActive =
                    activeRoute.kind === 'shared-session' && activeRoute.grantId === grant.id;
                  return (
                    <button
                      key={grant.id}
                      type="button"
                      className={cn('wb-shared-row', isSharedActive && 'is-active')}
                      aria-current={isSharedActive ? 'page' : undefined}
                      onClick={() =>
                        navigateTo({
                          kind: 'shared-session',
                          grantId: grant.id,
                          apiRoot: grant.apiRoot,
                        })
                      }
                    >
                      <span className="wb-session-title">{grant.title || grant.id}</span>
                      {grant.ownerName && (
                        <span className="wb-session-meta">{grant.ownerName}</span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </section>
        )}
      </nav>

      {/* Multi-select batch bar */}
      {multiSelectMode && (
        <div className="wb-multiselect-bar" role="region" aria-label="批量操作">
          <div className="wb-multiselect-meta">
            <span>已选 {selectedKeys.length} 项</span>
            <button
              type="button"
              className="wb-link-button"
              onClick={handleExitMultiSelect}
            >
              取消
            </button>
          </div>
          <div className="wb-multiselect-actions">
            <button
              type="button"
              className="wb-batch-btn"
              disabled={selectedKeys.length === 0}
              onClick={() => handleBatchAction('pin')}
            >
              <Pin className="h-3.5 w-3.5" aria-hidden />
              <span>置顶</span>
            </button>
            <button
              type="button"
              className="wb-batch-btn"
              disabled={selectedKeys.length === 0}
              onClick={() => handleBatchAction('mark-read')}
            >
              <CheckCheck className="h-3.5 w-3.5" aria-hidden />
              <span>已读</span>
            </button>
            <button
              type="button"
              className="wb-batch-btn is-danger"
              disabled={selectedKeys.length === 0}
              onClick={() => handleBatchAction('archive')}
            >
              <Archive className="h-3.5 w-3.5" aria-hidden />
              <span>归档</span>
            </button>
          </div>
        </div>
      )}

      {/* Bottom utility dock */}
      <footer className="wb-sidebar-footer">
        <div className="wb-sidebar-utils">
          <button
            type="button"
            className={cn(
              'wb-util-item',
              activeRoute.kind === 'overview' && activeRoute.tab === 'usage' && 'is-active',
            )}
            aria-current={
              activeRoute.kind === 'overview' && activeRoute.tab === 'usage' ? 'page' : undefined
            }
            onClick={() => navigateTo({ kind: 'overview', tab: 'usage' })}
          >
            <span className="wb-util-left">
              <BarChart3 className="wb-util-icon" aria-hidden />
              <span>用量</span>
            </span>
          </button>

          <button
            type="button"
            className={cn(
              'wb-util-item',
              activeRoute.kind === 'overview'
                && (activeRoute.tab === 'settings' || activeRoute.tab === 'security')
                && 'is-active',
            )}
            aria-current={
              activeRoute.kind === 'overview'
              && (activeRoute.tab === 'settings' || activeRoute.tab === 'security')
                ? 'page'
                : undefined
            }
            onClick={() => navigateTo({ kind: 'overview', tab: 'settings' })}
          >
            <span className="wb-util-left">
              <Settings className="wb-util-icon" aria-hidden />
              <span>设置</span>
            </span>
          </button>

          {isAdmin && (
            <button
              type="button"
              className={cn(
                'wb-util-item',
                activeRoute.kind === 'overview' && activeRoute.tab === 'admin' && 'is-active',
              )}
              aria-current={
                activeRoute.kind === 'overview' && activeRoute.tab === 'admin' ? 'page' : undefined
              }
              onClick={() => navigateTo({ kind: 'overview', tab: 'admin' })}
            >
              <span className="wb-util-left">
                <Shield className="wb-util-icon" aria-hidden />
                <span>管理</span>
              </span>
            </button>
          )}

          <button
            type="button"
            className="wb-util-item"
            onClick={handleToggleTheme}
            aria-label={isDarkMode ? '切换到浅色主题' : '切换到深色主题'}
          >
            <span className="wb-util-left">
              {isDarkMode ? (
                <Sun className="wb-util-icon" aria-hidden />
              ) : (
                <Moon className="wb-util-icon" aria-hidden />
              )}
              <span>{isDarkMode ? '浅色主题' : '深色主题'}</span>
            </span>
          </button>
        </div>

        <div className="wb-sidebar-mode">
          <button
            type="button"
            role="switch"
            aria-checked={isNewUi}
            className="wb-new-ui-toggle"
            onClick={handleToggleNewUi}
          >
            <span className="wb-new-ui-toggle-meta">
              <span className="wb-new-ui-toggle-label">新界面</span>
              <span className="wb-new-ui-toggle-badge">Focus</span>
            </span>
            <span className="wb-new-ui-toggle-track" aria-hidden="true">
              <span className="wb-new-ui-toggle-thumb" />
            </span>
          </button>

          {legacyFallbackUrl && (
            <a className="wb-legacy-link" href={legacyFallbackUrl}>
              返回经典页面
            </a>
          )}
        </div>
      </footer>
    </aside>
  );
}

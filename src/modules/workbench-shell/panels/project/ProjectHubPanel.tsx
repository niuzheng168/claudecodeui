import { useCallback, useMemo, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { ArrowLeft, FolderGit2, Plus, RefreshCw } from 'lucide-react';

import { ProjectAutomationsPanel } from '@/modules/automations';
import type { ProjectAutomationsSummary } from '@/modules/automations';
import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import { PROJECT_TABS, TAB_LABELS, readTab } from '@/modules/workbench-shell/model';
import type { ProjectTabId } from '@/modules/workbench-shell/model';
import {
  adaptPortalAutomationsHost,
  createNodeStartOptionsFetcher,
  toAutomationMachines,
  toAutomationProjectSummary,
} from '@/modules/workbench-shell/panels/project/automationsAdapter';
import { ProjectAdoTab } from '@/modules/workbench-shell/panels/project/ProjectAdoTab';
import { ProjectMemoryTab } from '@/modules/workbench-shell/panels/project/ProjectMemoryTab';
import type { ProjectMemorySummary } from '@/modules/workbench-shell/panels/project/ProjectMemoryTab';
import { ProjectPrsTab } from '@/modules/workbench-shell/panels/project/ProjectPrsTab';
import { ProjectSessionsTab } from '@/modules/workbench-shell/panels/project/ProjectSessionsTab';
import type { NewSessionLaunchParams } from '@/modules/workbench-shell/panels/project/ProjectSessionsTab';
import { ProjectSettingsTab } from '@/modules/workbench-shell/panels/project/ProjectSettingsTab';
import {
  sessionBelongsToProject,
  useOptionalWorkbenchStore,
} from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import type { NotifyFn } from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import { pushWorkbenchToast } from '@/modules/workbench-shell/store';
import type {
  WorkbenchMachineSummary,
  WorkbenchProject,
  WorkbenchSessionActivity,
  WorkbenchSessionSummary,
} from '@/modules/workbench-shell/store';
import { useNewUiMode } from '@/shared/newUiMode';
import type { NodeTransportRegistry } from '@/shared/transport';
import { useNodeTransportRegistry } from '@/shared/transport';
import { Badge, Button } from '@/shared/ui';
import { cn } from '@/shared/utils';

export type ProjectHubPanelProps = {
  /** Active project metadata (including 0.4.27 `home`, `repos`, `branchPrefix`, and `directories`). */
  project: WorkbenchProject;
  /** Full list of account projects (used by ADO intake cross-project forwarding). */
  projects?: readonly WorkbenchProject[];
  /** Account machines with live online/offline status. */
  machines: readonly WorkbenchMachineSummary[];
  /** All known workbench sessions (filtered internally to this project). */
  sessions: readonly WorkbenchSessionSummary[];
  /** Live session activity map keyed by `${nodeId}/${sessionId}`. */
  activityByKey: Readonly<Record<string, WorkbenchSessionActivity>>;
  /** Unified Portal API client. */
  portalApi: PortalApiClient;
  /** Optional multi-node transport registry (auto-resolved from context when omitted). */
  transportRegistry?: NodeTransportRegistry | null;
  /** URL-synced active tab ID (`sessions` | `prs` | `ado` | `memory` | `automations` | `settings`). */
  activeTab: ProjectTabId;
  /** Invoked whenever the user switches tabs so the shell router can update `?overview=<id>&tab=<tab>`. */
  onTabChange: (tab: ProjectTabId) => void;
  /** Currently open session key (`${nodeId}/${sessionId}`), if any. */
  activeSessionKey?: string;
  /** Explicit New UI mode override; defaults to `useNewUiMode()`. */
  isNewUi?: boolean;
  /** Feature flag mirroring `runtime.features.automations !== false`. Defaults to `true`. */
  automationsEnabled?: boolean;
  /** Optional back-navigation handler to return to Overview / Focus. */
  onBackToOverview?: () => void;
  /** Opens a session in the retained native workspace host. */
  onOpenSession: (nodeId: string, sessionId: string) => void;
  /** Launches a new session (ordinary directory or 0.4.27 task folder). */
  onNewSession?: (params: NewSessionLaunchParams) => void;
  /** Marks project sessions as read. */
  onMarkReads?: (reads: Array<{ nodeId: string; sessionId: string; at: number }>) => Promise<void> | void;
  /** Called after project settings/home/directories change so the shell can sync store state. */
  onProjectUpdated?: (updated?: WorkbenchProject) => Promise<void> | void;
  /** Called after the project is deleted. */
  onProjectDeleted?: (projectId: string) => void;
  /** Triggers a manual workbench data refresh. */
  onRefresh?: () => Promise<void> | void;
  /** Global toast notifier; defaults to pushing into `WorkbenchStore` if mounted inside one. */
  onNotify?: NotifyFn;
  className?: string;
};

/**
 * Unified React Shell Project Hub Panel.
 * Hosts the 6 calm orchestration tabs (`sessions`, `prs`, `ado`, `memory`, `automations`, `settings`)
 * without introducing top-level Terminal or Git tabs.
 */
export function ProjectHubPanel({
  project,
  projects,
  machines,
  sessions,
  activityByKey,
  portalApi,
  transportRegistry,
  activeTab,
  onTabChange,
  activeSessionKey,
  isNewUi: isNewUiProp,
  automationsEnabled = true,
  onBackToOverview,
  onOpenSession,
  onNewSession,
  onMarkReads,
  onProjectUpdated,
  onProjectDeleted,
  onRefresh,
  onNotify,
  className,
}: ProjectHubPanelProps) {
  const docNewUi = useNewUiMode();
  const isNewUi = isNewUiProp ?? docNewUi;
  const contextRegistry = useNodeTransportRegistry();
  const registry = transportRegistry ?? contextRegistry;
  const store = useOptionalWorkbenchStore();

  const notify = useCallback<NotifyFn>(
    (message, tone = 'info') => {
      if (onNotify) {
        onNotify(message, tone);
      } else if (store) {
        pushWorkbenchToast(store, message, tone);
      }
    },
    [onNotify, store],
  );

  // Per-tab dynamic badge summaries (scoped by project.id so switching projects resets cleanly)
  const [prCountByProject, setPrCountByProject] = useState<Record<string, number>>({});
  const [adoCountByProject, setAdoCountByProject] = useState<Record<string, number>>({});
  const [memorySummaryByProject, setMemorySummaryByProject] = useState<
    Record<string, ProjectMemorySummary>
  >({});
  const [autoSummaryByProject, setAutoSummaryByProject] = useState<
    Record<string, ProjectAutomationsSummary>
  >({});

  const visibleTabs = useMemo(
    () => (automationsEnabled ? PROJECT_TABS : PROJECT_TABS.filter((tab) => tab !== 'automations')),
    [automationsEnabled],
  );

  const normalizedTab = useMemo<ProjectTabId>(() => {
    const parsed = readTab(activeTab);
    if (parsed === 'automations' && !automationsEnabled) return 'sessions';
    return parsed;
  }, [activeTab, automationsEnabled]);

  const projectSessionCount = useMemo(
    () => sessions.filter((session) => !session.archived && sessionBelongsToProject(session, project)).length,
    [project, sessions],
  );

  const machineCount = useMemo(
    () => new Set(project.directories.map((dir) => dir.nodeId)).size,
    [project.directories],
  );

  const prCount = prCountByProject[project.id] ?? 0;
  const adoCount = adoCountByProject[project.id] ?? 0;
  const memorySummary = memorySummaryByProject[project.id];
  const autoSummary = autoSummaryByProject[project.id];

  const handlePrCountChange = useCallback(
    (count: number) => {
      setPrCountByProject((prev) =>
        prev[project.id] === count ? prev : { ...prev, [project.id]: count },
      );
    },
    [project.id],
  );

  const handleAdoCountChange = useCallback(
    (count: number) => {
      setAdoCountByProject((prev) =>
        prev[project.id] === count ? prev : { ...prev, [project.id]: count },
      );
    },
    [project.id],
  );

  const handleMemoryCountChange = useCallback(
    (summary: ProjectMemorySummary) => {
      setMemorySummaryByProject((prev) => {
        const current = prev[project.id];
        if (
          current
          && current.totalCount === summary.totalCount
          && current.proposalCount === summary.proposalCount
          && current.candidateCount === summary.candidateCount
        ) {
          return prev;
        }
        return { ...prev, [project.id]: summary };
      });
    },
    [project.id],
  );

  const handleAutomationsSummaryChange = useCallback(
    (summary: ProjectAutomationsSummary) => {
      setAutoSummaryByProject((prev) => {
        const current = prev[project.id];
        if (
          current
          && current.enabledCount === summary.enabledCount
          && current.failedCount === summary.failedCount
        ) {
          return prev;
        }
        return { ...prev, [project.id]: summary };
      });
    },
    [project.id],
  );

  // Track 4 ProjectAutomationsPanel adapters (memoized to avoid re-fetching)
  const automationsHost = useMemo(() => adaptPortalAutomationsHost(portalApi), [portalApi]);
  const automationProject = useMemo(() => toAutomationProjectSummary(project), [project]);
  const automationMachines = useMemo(() => toAutomationMachines(machines), [machines]);
  const fetchStartOptions = useMemo(
    () => createNodeStartOptionsFetcher(registry, portalApi, project.id),
    [portalApi, project.id, registry],
  );

  const handleTabKeyDown = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
      if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft' && event.key !== 'Home' && event.key !== 'End') {
        return;
      }
      event.preventDefault();
      let nextIndex = currentIndex;
      if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % visibleTabs.length;
      else if (event.key === 'ArrowLeft') {
        nextIndex = (currentIndex - 1 + visibleTabs.length) % visibleTabs.length;
      } else if (event.key === 'Home') nextIndex = 0;
      else if (event.key === 'End') nextIndex = visibleTabs.length - 1;
      onTabChange(visibleTabs[nextIndex]);
    },
    [onTabChange, visibleTabs],
  );

  const handleQuickNewSession = useCallback(() => {
    if (!onNewSession) return;
    const firstDir = project.directories[0];
    if (!firstDir) {
      onTabChange('settings');
      return;
    }
    onNewSession({
      nodeId: firstDir.nodeId,
      directory: firstDir.path,
      workbenchProjectId: project.id,
    });
  }, [onNewSession, onTabChange, project.directories, project.id]);

  return (
    <div
      className={cn('mx-auto flex w-full max-w-6xl flex-col gap-4 px-4 py-4 sm:px-6', className)}
      data-testid="project-hub-panel"
    >
      {/* Project Header */}
      <header className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            {onBackToOverview && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
                onClick={onBackToOverview}
              >
                <ArrowLeft className="size-3.5" />
                总览
              </Button>
            )}
            <h1 className="truncate text-lg font-semibold tracking-tight text-foreground">
              {project.name}
            </h1>
            {project.home && (
              <Badge variant="outline" className="gap-1 font-mono text-[11px]">
                <FolderGit2 className="size-3" />
                ~/{project.home}
              </Badge>
            )}
            <button
              type="button"
              onClick={() => onTabChange('settings')}
              title="在项目设置里管理目录"
              className="rounded-md border border-border/70 bg-muted/40 px-2 py-0.5 text-[11px] text-muted-foreground transition-colors hover:text-foreground"
            >
              {project.directories.length > 0
                ? `${machineCount} 机器 · ${project.directories.length} 目录`
                : '未配置目录'}
            </button>
          </div>
          {project.description && (
            <p className="text-xs text-muted-foreground">{project.description}</p>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {onNewSession && project.directories.length > 0 && (
            <Button
              type="button"
              size="sm"
              className="h-8 gap-1.5 text-xs"
              data-testid="project-hub-new-session-btn"
              onClick={handleQuickNewSession}
            >
              <Plus className="size-3.5" />
              新建会话
            </Button>
          )}
          {onRefresh && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 px-2"
              aria-label="刷新项目数据"
              onClick={() => void onRefresh()}
            >
              <RefreshCw className="size-3.5" />
            </Button>
          )}
        </div>
      </header>

      {/* 6-Tab Navigation Bar */}
      <nav
        role="tablist"
        aria-label={`${project.name} 的标签`}
        className="flex flex-wrap items-center gap-1 border-b border-border pb-2"
        data-testid="project-hub-tablist"
      >
        {visibleTabs.map((tab, index) => {
          const selected = tab === normalizedTab;
          let countBadge: number | null = null;
          let alertDotTitle: string | null = null;

          if (tab === 'sessions') {
            countBadge = projectSessionCount;
          } else if (tab === 'prs' && prCount > 0) {
            countBadge = prCount;
          } else if (tab === 'ado' && adoCount > 0) {
            countBadge = adoCount;
          } else if (tab === 'memory' && memorySummary) {
            if (memorySummary.proposalCount > 0) {
              alertDotTitle = `${memorySummary.proposalCount} 条会话提交的记录等你确认`;
            } else if (memorySummary.candidateCount > 0) {
              alertDotTitle = `${memorySummary.candidateCount} 条候选记忆等你采纳`;
            } else if (memorySummary.totalCount > 0) {
              countBadge = memorySummary.totalCount;
            }
          } else if (tab === 'automations' && autoSummary) {
            if (autoSummary.failedCount > 0) {
              alertDotTitle = `${autoSummary.failedCount} 条自动化最近一次运行失败`;
            } else if (autoSummary.enabledCount > 0) {
              countBadge = autoSummary.enabledCount;
            }
          }

          return (
            <button
              key={tab}
              id={`wb-project-tab-${tab}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={`wb-project-panel-${tab}`}
              tabIndex={selected ? 0 : -1}
              data-testid={`project-tab-${tab}`}
              onClick={() => onTabChange(tab)}
              onKeyDown={(event) => handleTabKeyDown(event, index)}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                selected
                  ? 'bg-primary/10 text-foreground shadow-sm ring-1 ring-primary/30'
                  : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground',
              )}
            >
              <span>{TAB_LABELS[tab]}</span>
              {alertDotTitle ? (
                <span
                  className="size-2 rounded-full bg-amber-500"
                  title={alertDotTitle}
                  aria-label={alertDotTitle}
                  data-testid={`project-tab-dot-${tab}`}
                />
              ) : countBadge !== null ? (
                <span
                  className={cn(
                    'rounded-full px-1.5 py-0 text-[10px] tabular-nums',
                    selected
                      ? 'bg-primary/15 text-foreground'
                      : 'bg-muted text-muted-foreground',
                  )}
                  data-testid={`project-tab-count-${tab}`}
                >
                  {countBadge}
                </span>
              ) : null}
            </button>
          );
        })}
      </nav>

      {/* Active Tab Panel */}
      <div
        id={`wb-project-panel-${normalizedTab}`}
        role="tabpanel"
        aria-labelledby={`wb-project-tab-${normalizedTab}`}
        className="min-w-0 flex-1"
      >
        {normalizedTab === 'sessions' && (
          <ProjectSessionsTab
            project={project}
            machines={machines}
            sessions={sessions}
            activityByKey={activityByKey}
            portalApi={portalApi}
            transportRegistry={registry}
            activeSessionKey={activeSessionKey}
            isNewUi={isNewUi}
            onOpenSession={onOpenSession}
            onNewSession={onNewSession}
            onSelectTab={onTabChange}
            onMarkReads={onMarkReads}
            onRefresh={onRefresh}
            onNotify={notify}
          />
        )}

        {normalizedTab === 'prs' && (
          <ProjectPrsTab
            project={project}
            machines={machines}
            sessions={sessions}
            portalApi={portalApi}
            onOpenSession={onOpenSession}
            onNotify={notify}
            onCountChange={handlePrCountChange}
          />
        )}

        {normalizedTab === 'ado' && (
          <ProjectAdoTab
            key={project.id}
            project={project}
            projects={projects}
            machines={machines}
            portalApi={portalApi}
            onOpenSession={onOpenSession}
            onSelectTab={onTabChange}
            onNotify={notify}
            onCountChange={handleAdoCountChange}
          />
        )}

        {normalizedTab === 'memory' && (
          <ProjectMemoryTab
            project={project}
            machines={machines}
            sessions={sessions}
            portalApi={portalApi}
            onOpenSession={onOpenSession}
            onNotify={notify}
            onCountChange={handleMemoryCountChange}
          />
        )}

        {normalizedTab === 'automations' && automationsEnabled && (
          <div data-testid="project-automations-tab">
            <ProjectAutomationsPanel
              project={automationProject}
              machines={automationMachines}
              portalApi={automationsHost}
              fetchStartOptions={fetchStartOptions}
              onOpenSession={onOpenSession}
              onNotify={notify}
              onSummaryChange={handleAutomationsSummaryChange}
              isNewUi={isNewUi}
            />
          </div>
        )}

        {normalizedTab === 'settings' && (
          <ProjectSettingsTab
            project={project}
            machines={machines}
            portalApi={portalApi}
            transportRegistry={registry}
            onProjectUpdated={onProjectUpdated}
            onProjectDeleted={onProjectDeleted}
            onSelectTab={onTabChange}
            onNotify={notify}
          />
        )}
      </div>
    </div>
  );
}

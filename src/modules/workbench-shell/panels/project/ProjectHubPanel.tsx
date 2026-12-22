import { useCallback, useEffect, useMemo, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { ArrowLeft, FolderGit2, Loader2, MoreHorizontal, Plus } from 'lucide-react';

import { ProjectAutomationsPanel } from '@/modules/automations';
import type { ProjectAutomationsSummary } from '@/modules/automations';
import { useWorkbenchActions } from '@/modules/workbench-shell/actions';
import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import { useWorkbenchMenus } from '@/modules/workbench-shell/menus';
import { PROJECT_TABS, TAB_LABELS } from '@/modules/workbench-shell/model';
import type { ProjectTabId } from '@/modules/workbench-shell/model';
import {
  adaptPortalAutomationsHost,
  createNodeStartOptionsFetcher,
  toAutomationMachines,
  toAutomationProjectSummary,
} from '@/modules/workbench-shell/panels/project/automationsAdapter';
import { ProjectAdoTab } from '@/modules/workbench-shell/panels/project/ProjectAdoTab';
import { ProjectDeliveryTab } from '@/modules/workbench-shell/panels/project/ProjectDeliveryTab';
import { ProjectMemoryTab } from '@/modules/workbench-shell/panels/project/ProjectMemoryTab';
import { ProjectPrsTab } from '@/modules/workbench-shell/panels/project/ProjectPrsTab';
import { ProjectSettingsTab } from '@/modules/workbench-shell/panels/project/ProjectSettingsTab';
import { useWorkbenchKey } from '@/modules/workbench-shell/store';
import type {
  WorkbenchMachineSummary,
  WorkbenchProject,
  WorkbenchSessionSummary,
} from '@/modules/workbench-shell/store';
import type { NodeTransportRegistry } from '@/shared/transport';
import { Badge, Button } from '@/shared/ui';
import { cn } from '@/shared/utils';

export type ProjectHubPanelProps = {
  project: WorkbenchProject;
  /** The account's projects, which a work item can be forwarded to. */
  projects: readonly WorkbenchProject[];
  machines: readonly WorkbenchMachineSummary[];
  sessions: readonly WorkbenchSessionSummary[];
  portalApi: PortalApiClient;
  registry: NodeTransportRegistry;
  activeTab: ProjectTabId;
  onTabChange: (tab: ProjectTabId) => void;
  automationsEnabled?: boolean;
};

/** What a tab says beside its name: something waits for the user (`dot`), else how many there are. */
type TabMark = { count?: number; dot?: string };
type TabMarks = Partial<Record<ProjectTabId, TabMark>>;

/**
 * A project's page: its header and the tabs 全面贯彻, PR, Work Items, 记忆,
 * 自动化 and 设置. Its sessions are in the sidebar, not in a tab. Mounted once
 * per project (keyed by its ID), so no tab shows another project's data.
 */
export function ProjectHubPanel({
  project,
  projects,
  machines,
  sessions,
  portalApi,
  registry,
  activeTab,
  onTabChange,
  automationsEnabled = true,
}: ProjectHubPanelProps) {
  const actions = useWorkbenchActions();
  const menus = useWorkbenchMenus();
  const preparing = useWorkbenchKey('preparing') > 0;
  const [marks, setMarks] = useState<TabMarks>({});

  const tabs: readonly ProjectTabId[] = PROJECT_TABS.filter((item) => automationsEnabled || item !== 'automations');
  const tab = tabs.includes(activeTab) ? activeTab : PROJECT_TABS[0];
  const machineCount = new Set(project.directories.map((directory) => directory.nodeId)).size;

  const mark = useCallback((of: ProjectTabId, next: TabMark) => {
    setMarks((current) => (current[of]?.count === next.count && current[of]?.dot === next.dot ? current : { ...current, [of]: next }));
  }, []);
  const markDelivery = useCallback(({ needsYou, total }: { needsYou: number; total: number }) =>
    mark('delivery', { count: total, dot: needsYou ? `${needsYou} 个 PR 需要你` : undefined }), [mark]);
  const markPrs = useCallback((count: number) => mark('prs', { count }), [mark]);
  const markAdo = useCallback((count: number) => mark('ado', { count }), [mark]);
  const markMemory = useCallback(({ totalCount, proposalCount }: { totalCount: number; proposalCount: number }) =>
    mark('memory', { count: totalCount, dot: proposalCount ? `${proposalCount} 条会话提交的记录等你确认` : undefined }), [mark]);
  const markAutomations = useCallback(({ enabledCount, failedCount }: ProjectAutomationsSummary) =>
    mark('automations', { count: enabledCount, dot: failedCount ? `${failedCount} 条自动化最近一次运行失败` : undefined }), [mark]);

  // Notes sessions proposed wait for the user wherever they are on the page.
  useEffect(() => {
    const controller = new AbortController();
    portalApi.projects.data.list(project.id, 'memory', {}, controller.signal)
      .then((answer) => markMemory({
        totalCount: typeof answer?.total === 'number' ? answer.total : Array.isArray(answer?.memory) ? answer.memory.length : 0,
        proposalCount: Array.isArray(answer?.proposals) ? answer.proposals.length : 0,
      }))
      // The 记忆 tab says what went wrong.
      .catch(() => {});
    return () => controller.abort();
  }, [markMemory, portalApi, project.id]);

  const automationsHost = useMemo(() => adaptPortalAutomationsHost(portalApi), [portalApi]);
  const automationProject = useMemo(() => toAutomationProjectSummary(project), [project]);
  const automationMachines = useMemo(() => toAutomationMachines(machines), [machines]);
  const fetchStartOptions = useMemo(
    () => createNodeStartOptionsFetcher(registry, portalApi, project.id),
    [portalApi, project.id, registry],
  );

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const next = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: tabs.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const target = tabs[(next + tabs.length) % tabs.length];
    onTabChange(target);
    document.getElementById(`wb-project-tab-${target}`)?.focus();
  };

  const openSession = (nodeId: string, sessionId: string) => actions.openSession(nodeId, sessionId);

  return (
    <div
      className="mx-auto flex w-full max-w-6xl flex-col gap-4 px-4 py-4 sm:px-6"
      data-testid="project-hub-panel"
    >
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
              onClick={() => actions.openOverview()}
            >
              <ArrowLeft className="size-3.5" />
              待处理
            </Button>
            <h1 className="truncate text-lg font-semibold tracking-tight text-foreground">{project.name}</h1>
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
              {project.directories.length > 0 ? `${machineCount} 机器 · ${project.directories.length} 目录` : '未配置目录'}
            </button>
          </div>
          {project.description && <p className="text-xs text-muted-foreground">{project.description}</p>}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {project.directories.length > 0 && (
            <Button
              type="button"
              size="sm"
              className="h-8 gap-1.5 text-xs"
              title="在项目的目录里新建会话"
              disabled={preparing}
              data-testid="project-hub-new-session-btn"
              onClick={() => void actions.startNewSession({ projectId: project.id })}
            >
              {preparing ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <Plus className="size-3.5" aria-hidden />}
              新建会话
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8 px-2"
            aria-label={`${project.name}：更多操作`}
            aria-haspopup="menu"
            onClick={(event) => menus.openProjectMenu(project.id, { anchor: event.currentTarget })}
          >
            <MoreHorizontal className="size-4" aria-hidden />
          </Button>
        </div>
      </header>

      <nav
        role="tablist"
        aria-label={`${project.name} 的标签`}
        className="flex items-center gap-1 overflow-x-auto border-b border-border pb-2"
        data-testid="project-hub-tablist"
      >
        {tabs.map((item, index) => {
          const selected = item === tab;
          const { dot, count } = marks[item] ?? {};
          return (
            <button
              key={item}
              id={`wb-project-tab-${item}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={`wb-project-panel-${item}`}
              tabIndex={selected ? 0 : -1}
              data-testid={`project-tab-${item}`}
              onClick={() => onTabChange(item)}
              onKeyDown={(event) => handleTabKeyDown(event, index)}
              className={cn(
                'inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                selected
                  ? 'bg-primary/10 text-foreground shadow-sm ring-1 ring-primary/30'
                  : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground',
              )}
            >
              <span>{TAB_LABELS[item]}</span>
              {dot ? (
                <span className="size-2 rounded-full bg-amber-500" title={dot} role="img" aria-label={dot} data-testid={`project-tab-dot-${item}`} />
              ) : count ? (
                <span
                  className={cn(
                    'rounded-full px-1.5 text-[10px] tabular-nums',
                    selected ? 'bg-primary/15 text-foreground' : 'bg-muted text-muted-foreground',
                  )}
                  data-testid={`project-tab-count-${item}`}
                >
                  {count}
                </span>
              ) : null}
            </button>
          );
        })}
      </nav>

      <div id={`wb-project-panel-${tab}`} role="tabpanel" aria-labelledby={`wb-project-tab-${tab}`} className="min-w-0 flex-1">
        {tab === 'delivery' && (
          <ProjectDeliveryTab projectId={project.id} portalApi={portalApi} registry={registry} onCountsChange={markDelivery} />
        )}
        {tab === 'prs' && (
          <ProjectPrsTab
            project={project}
            machines={machines}
            sessions={sessions}
            portalApi={portalApi}
            onOpenSession={openSession}
            onNotify={actions.notify}
            onCountChange={markPrs}
          />
        )}
        {tab === 'ado' && (
          <ProjectAdoTab
            project={project}
            projects={projects}
            machines={machines}
            portalApi={portalApi}
            onOpenSession={openSession}
            onSelectTab={onTabChange}
            onNotify={actions.notify}
            onCountChange={markAdo}
          />
        )}
        {tab === 'memory' && (
          <ProjectMemoryTab
            project={project}
            machines={machines}
            sessions={sessions}
            portalApi={portalApi}
            onOpenSession={openSession}
            onNotify={actions.notify}
            onCountChange={markMemory}
          />
        )}
        {tab === 'automations' && (
          <ProjectAutomationsPanel
            project={automationProject}
            machines={automationMachines}
            portalApi={automationsHost}
            fetchStartOptions={fetchStartOptions}
            onOpenSession={openSession}
            onNotify={actions.notify}
            onSummaryChange={markAutomations}
          />
        )}
        {tab === 'settings' && (
          <ProjectSettingsTab
            project={project}
            machines={machines}
            portalApi={portalApi}
            transportRegistry={registry}
            onProjectUpdated={actions.reloadProjects}
            onProjectDeleted={() => {
              void actions.reloadProjects();
              actions.openOverview();
            }}
            onSelectTab={onTabChange}
            onNotify={actions.notify}
          />
        )}
      </div>
    </div>
  );
}

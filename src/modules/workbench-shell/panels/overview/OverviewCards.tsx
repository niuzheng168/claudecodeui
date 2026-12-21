import { Activity, AlertCircle, ArrowUpRight, FolderKanban, Plus, Server } from 'lucide-react';

import { GROUP_LABELS } from '@/modules/workbench-shell/model/overviewModel';
import type {
  OverviewFocusFilter,
  OverviewMachinesStats,
  OverviewNewSessionTarget,
  OverviewProjectQuickLink,
} from '@/modules/workbench-shell/panels/overview/overviewPanelModel';
import type { WorkbenchOverviewTab, WorkbenchProjectTab } from '@/modules/workbench-shell/store';
import { cn } from '@/shared/utils';

export type OverviewCardsProps = {
  machinesStats: OverviewMachinesStats;
  mainNodeId: string | null;
  attention: { waiting: number; unread: number };
  pendingInboxCount: number;
  runningCount: number;
  totalSessions: number;
  activeFilter: OverviewFocusFilter;
  projectLinks: readonly OverviewProjectQuickLink[];
  onSelectFilter: (filter: OverviewFocusFilter) => void;
  onOpenProject: (projectId: string, tab?: WorkbenchProjectTab) => void;
  onNewSession?: (target?: OverviewNewSessionTarget) => void;
  onOpenOverviewTab?: (tab: WorkbenchOverviewTab) => void;
};

/**
 * Calm top-of-overview summary cards:
 * - Online / offline machines status + inline machine pills
 * - Attention (waiting + unread + inbox) & Running quick-filter KPI cards
 * - Project quick-link grid ordered by urgency
 */
export function OverviewCards({
  machinesStats,
  mainNodeId,
  attention,
  pendingInboxCount,
  runningCount,
  totalSessions,
  activeFilter,
  projectLinks,
  onSelectFilter,
  onOpenProject,
  onNewSession,
  onOpenOverviewTab,
}: OverviewCardsProps) {
  const { machines, onlineCount, offlineCount } = machinesStats;
  const attentionTotal = attention.waiting + attention.unread + pendingInboxCount;

  return (
    <div className="wb-overview-cards">
      {/* KPI Summary Row */}
      <div className="wb-stat-grid">
        {/* Machines card */}
        <section
          className="wb-card wb-stat-card wb-machines-summary-card"
          data-testid="overview-machines-card"
          aria-label="机器状态概览"
        >
          <div className="wb-card-header">
            <span className="wb-stat-label">
              <Server className="h-3.5 w-3.5 shrink-0 opacity-75" aria-hidden />
              <span>机器</span>
            </span>
            {onOpenOverviewTab && (
              <button
                type="button"
                className="wb-link-button"
                onClick={() => onOpenOverviewTab('settings')}
              >
                <span>管理机器</span>
                <ArrowUpRight className="h-3 w-3" aria-hidden />
              </button>
            )}
          </div>
          <div className="wb-stat-value-row">
            <span className="wb-stat-value" data-testid="overview-machines-online-count">
              {onlineCount} / {machines.length}
            </span>
            <span className="wb-stat-unit">在线</span>
            {offlineCount > 0 && (
              <span className="wb-chip wb-chip-offline" data-testid="overview-machines-offline-badge">
                {offlineCount} 离线
              </span>
            )}
          </div>
          {machines.length > 0 ? (
            <div className="wb-machine-pill-list" role="list" aria-label="机器列表">
              {machines.map((machine) => (
                <div
                  key={machine.id}
                  role="listitem"
                  className={cn('wb-machine-pill', machine.online ? 'is-online' : 'is-offline')}
                  data-node-id={machine.id}
                >
                  <span
                    className={cn('wb-machine-dot', machine.online ? 'is-online' : 'is-offline')}
                    aria-hidden="true"
                  />
                  <span className="wb-machine-pill-name">{machine.name}</span>
                  {machine.id === mainNodeId && (
                    <span className="wb-chip wb-chip-subtle">主</span>
                  )}
                  {!machine.online && (
                    <span className="wb-machine-pill-status">离线</span>
                  )}
                  {machine.online && onNewSession && (
                    <button
                      type="button"
                      className="wb-machine-pill-launch"
                      aria-label={`在 ${machine.name} 新建会话`}
                      title={`在 ${machine.name} 新建会话`}
                      onClick={() => onNewSession({ nodeId: machine.id })}
                    >
                      <Plus className="h-3 w-3" aria-hidden />
                    </button>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <p className="wb-stat-sub">尚未接入机器</p>
          )}
        </section>

        {/* Attention KPI card */}
        <button
          type="button"
          className={cn(
            'wb-card wb-stat-card wb-stat-card-interactive',
            activeFilter === 'attention' && 'is-active',
          )}
          data-testid="overview-attention-card"
          aria-pressed={activeFilter === 'attention'}
          onClick={() => onSelectFilter(activeFilter === 'attention' ? 'all' : 'attention')}
        >
          <div className="wb-card-header">
            <span className="wb-stat-label">
              <AlertCircle className="h-3.5 w-3.5 shrink-0 opacity-75" aria-hidden />
              <span>待处理</span>
            </span>
          </div>
          <div className="wb-stat-value-row">
            <span className="wb-stat-value">{attentionTotal}</span>
            <span className="wb-stat-unit">项</span>
          </div>
          <p className="wb-stat-sub">
            {attentionTotal > 0
              ? [
                  attention.waiting > 0 ? `${GROUP_LABELS.waiting} ${attention.waiting}` : '',
                  attention.unread > 0 ? `${GROUP_LABELS.unread} ${attention.unread}` : '',
                  pendingInboxCount > 0 ? `收件箱 ${pendingInboxCount}` : '',
                ]
                  .filter(Boolean)
                  .join(' · ')
              : '暂无待处理项'}
          </p>
        </button>

        {/* Running KPI card */}
        <button
          type="button"
          className={cn(
            'wb-card wb-stat-card wb-stat-card-interactive',
            activeFilter === 'running' && 'is-active',
          )}
          data-testid="overview-running-card"
          aria-pressed={activeFilter === 'running'}
          onClick={() => onSelectFilter(activeFilter === 'running' ? 'all' : 'running')}
        >
          <div className="wb-card-header">
            <span className="wb-stat-label">
              <Activity className="h-3.5 w-3.5 shrink-0 opacity-75" aria-hidden />
              <span>运行中</span>
            </span>
          </div>
          <div className="wb-stat-value-row">
            <span className="wb-stat-value">{runningCount}</span>
            <span className="wb-stat-unit">个活跃</span>
          </div>
          <p className="wb-stat-sub">共 {totalSessions} 个活跃/最近会话</p>
        </button>
      </div>

      {/* Project quick links */}
      {projectLinks.length > 0 && (
        <section className="wb-panel-section" aria-label="项目快捷入口">
          <div className="wb-section-header">
            <div className="wb-section-header-left">
              <FolderKanban className="h-4 w-4 shrink-0 opacity-70" aria-hidden />
              <h2 className="wb-section-title">项目快捷入口</h2>
              <span className="wb-section-count">{projectLinks.length}</span>
            </div>
          </div>

          <div className="wb-project-quick-grid" data-testid="overview-projects-grid">
            {projectLinks.map(({ project, counts, totalSessions: projectTotal }) => (
              <div
                key={project.id}
                className="wb-card wb-project-quick-card"
                data-project-card={project.id}
              >
                <button
                  type="button"
                  className="wb-project-quick-main"
                  onClick={() => onOpenProject(project.id, 'sessions')}
                >
                  <div className="wb-project-quick-head">
                    <span className="wb-project-quick-name">{project.name}</span>
                    <span className="wb-project-quick-total">{projectTotal} 会话</span>
                  </div>
                  {project.description && (
                    <p className="wb-project-quick-desc">{project.description}</p>
                  )}
                  <div className="wb-project-quick-badges">
                    {counts.waiting > 0 && (
                      <span className="wb-attention is-waiting">
                        {GROUP_LABELS.waiting} {counts.waiting}
                      </span>
                    )}
                    {counts.unread > 0 && (
                      <span className="wb-attention is-unread">
                        {GROUP_LABELS.unread} {counts.unread}
                      </span>
                    )}
                    {counts.running > 0 && (
                      <span className="wb-attention is-running">
                        {GROUP_LABELS.running} {counts.running}
                      </span>
                    )}
                    {counts.background > 0 && (
                      <span className="wb-attention is-background">
                        {GROUP_LABELS.background} {counts.background}
                      </span>
                    )}
                    {counts.waiting === 0
                      && counts.unread === 0
                      && counts.running === 0
                      && counts.background === 0 && (
                        <span className="wb-project-quick-quiet">
                          {project.directories.length > 0
                            ? `${project.directories.length} 个目录`
                            : '点击打开项目'}
                        </span>
                      )}
                  </div>
                </button>
                {onNewSession && (
                  <button
                    type="button"
                    className="wb-icon-button wb-project-quick-launch"
                    aria-label={`在 ${project.name} 新建会话`}
                    title={`在 ${project.name} 新建会话`}
                    onClick={() => onNewSession({ projectId: project.id })}
                  >
                    <Plus className="h-3.5 w-3.5" aria-hidden />
                  </button>
                )}
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

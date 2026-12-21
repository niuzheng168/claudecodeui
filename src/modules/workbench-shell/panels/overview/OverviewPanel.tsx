import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Inbox, MessageSquarePlus, RefreshCw } from 'lucide-react';

import { OverviewCards } from '@/modules/workbench-shell/panels/overview/OverviewCards';
import { OverviewSessionList } from '@/modules/workbench-shell/panels/overview/OverviewSessionList';
import { buildOverviewSnapshot } from '@/modules/workbench-shell/panels/overview/overviewPanelModel';
import type {
  OverviewFocusFilter,
  OverviewNewSessionTarget,
} from '@/modules/workbench-shell/panels/overview/overviewPanelModel';
import { useWorkbenchKey } from '@/modules/workbench-shell/store';
import type { WorkbenchOverviewTab, WorkbenchProjectTab } from '@/modules/workbench-shell/store';
import { useNewUiMode } from '@/shared/newUiMode';
import { cn } from '@/shared/utils';

export type OverviewPanelProps = {
  /** Opens an existing session on a target machine. */
  onOpenSession: (nodeId: string, sessionId: string, projectId?: string | null) => void;
  /** Opens a project hub page (defaults to `'sessions'` tab). */
  onOpenProject: (projectId: string, tab?: WorkbenchProjectTab) => void;
  /** Quick-launches a new session (optionally scoped to a machine or project). */
  onNewSession?: (target?: OverviewNewSessionTarget) => void;
  /** Switches to another top-level overview tab (e.g. `'settings'`, `'usage'`). */
  onOpenOverviewTab?: (tab: WorkbenchOverviewTab) => void;
  /** Marks unread sessions as read. */
  onMarkAllRead?: (reads: Array<{ nodeId: string; sessionId: string; at: number }>) => Promise<void> | void;
  /** Approves or rejects a pending cross-user inbox message. */
  onDecideInboxMessage?: (messageId: string, action: 'approve' | 'reject') => Promise<void> | void;
  /** Triggers a manual workbench data refresh. */
  onRefresh?: () => Promise<void> | void;
  /** Marks the refresh button as busy. */
  refreshing?: boolean;
  /** Initial focus filter (`'all' | 'attention' | 'running'`). Defaults to `'all'`. */
  defaultFilter?: OverviewFocusFilter;
  /** Deterministic clock override for tests. */
  now?: number;
  className?: string;
};

/**
 * Unified React Shell Overview / Focus Panel:
 * - Online/offline machine summary + inline machine status pills
 * - Attention & running KPI cards + project quick-link grid
 * - Pending cross-user inbox approval strip
 * - Grouped waiting, unread, active/running, and recent sessions across machines
 * - Clean loading, error, and empty states
 */
export function OverviewPanel({
  onOpenSession,
  onOpenProject,
  onNewSession,
  onOpenOverviewTab,
  onMarkAllRead,
  onDecideInboxMessage,
  onRefresh,
  refreshing = false,
  defaultFilter = 'all',
  now: nowOverride,
  className,
}: OverviewPanelProps) {
  const nodeIds = useWorkbenchKey('nodeIds');
  const nodesById = useWorkbenchKey('nodesById');
  const projectIds = useWorkbenchKey('projectIds');
  const projectsById = useWorkbenchKey('projectsById');
  const sessionsByKey = useWorkbenchKey('sessionsByKey');
  const activityByKey = useWorkbenchKey('activityByKey');
  const inboxMessagesById = useWorkbenchKey('inboxMessagesById');
  const ordersByScope = useWorkbenchKey('ordersByScope');
  const mainNodeId = useWorkbenchKey('mainNodeId');
  const activeRoute = useWorkbenchKey('activeRoute');
  const syncStatus = useWorkbenchKey('syncStatus');
  const syncError = useWorkbenchKey('syncError');
  const storeNewUi = useWorkbenchKey('newUiMode');
  const docNewUi = useNewUiMode();
  const isNewUi = storeNewUi || docNewUi;

  const [filter, setFilter] = useState<OverviewFocusFilter>(defaultFilter);
  const [clockNow, setClockNow] = useState<number>(() => nowOverride ?? Date.now());

  useEffect(() => {
    if (nowOverride !== undefined) return undefined;
    const timer = window.setInterval(() => setClockNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [nowOverride]);

  const effectiveNow = nowOverride ?? clockNow;
  const viewingKey =
    activeRoute.kind === 'session' ? `${activeRoute.nodeId}/${activeRoute.sessionId}` : '';

  const snapshot = useMemo(
    () =>
      buildOverviewSnapshot({
        nodeIds,
        nodesById,
        projectIds,
        projectsById,
        sessionsByKey,
        activityByKey,
        inboxMessagesById,
        ordersByScope,
        mainNodeId,
        viewingKey,
      }),
    [
      activityByKey,
      inboxMessagesById,
      mainNodeId,
      nodeIds,
      nodesById,
      ordersByScope,
      projectIds,
      projectsById,
      sessionsByKey,
      viewingKey,
    ],
  );

  const isInitialLoading =
    syncStatus === 'loading'
    && snapshot.machinesStats.machines.length === 0
    && snapshot.entries.length === 0
    && snapshot.projectLinks.length === 0;

  const attentionCount =
    snapshot.attention.waiting + snapshot.attention.unread + snapshot.pendingInbox.length;

  const filterOptions: ReadonlyArray<{ id: OverviewFocusFilter; label: string; count: number }> = [
    { id: 'all', label: '全部', count: snapshot.entries.length },
    { id: 'attention', label: '待处理', count: attentionCount },
    { id: 'running', label: '运行中', count: snapshot.runningCount },
  ];

  return (
    <div className={cn('wb-panel wb-overview-panel', className)} data-testid="workbench-overview-panel">
      {/* Header */}
      <header className="wb-panel-header">
        <div className="wb-panel-heading">
          <h1 className="wb-panel-title">{isNewUi ? '待处理' : '总览'}</h1>
          <p className="wb-panel-subtitle">
            {snapshot.machinesStats.onlineCount} / {snapshot.machinesStats.machines.length} 台机器在线
            {' · '}
            {snapshot.runningCount} 运行中
            {attentionCount > 0 ? ` · ${attentionCount} 待处理` : ''}
          </p>
        </div>

        <div className="wb-panel-actions">
          {onNewSession && (
            <button
              type="button"
              className="wb-primary-button"
              data-testid="overview-new-session-btn"
              onClick={() =>
                onNewSession(
                  snapshot.machinesStats.preferredOnlineNodeId
                    ? { nodeId: snapshot.machinesStats.preferredOnlineNodeId }
                    : {},
                )
              }
            >
              <MessageSquarePlus className="h-4 w-4" aria-hidden />
              <span>新建会话</span>
            </button>
          )}
          {onRefresh && (
            <button
              type="button"
              className="wb-icon-button"
              aria-label="刷新总览"
              aria-busy={refreshing}
              title="刷新机器与会话状态"
              onClick={() => void onRefresh()}
            >
              <RefreshCw className={cn('h-4 w-4', refreshing && 'animate-spin')} aria-hidden />
            </button>
          )}
        </div>
      </header>

      {/* Sync error banner (non-blocking, preserves cached view underneath) */}
      {syncStatus === 'error' && syncError && (
        <div className="wb-banner is-error wb-overview-error" role="alert" data-testid="overview-error-banner">
          <span className="wb-banner-text">
            <AlertTriangle className="mr-1.5 inline h-4 w-4 align-text-bottom" aria-hidden />
            同步失败：{syncError}
          </span>
          {onRefresh && (
            <button
              type="button"
              className="wb-ghost-button"
              onClick={() => void onRefresh()}
            >
              重试
            </button>
          )}
        </div>
      )}

      {/* Initial loading state */}
      {isInitialLoading ? (
        <div className="wb-loading-state" role="status" data-testid="overview-loading-state">
          <div className="wb-stat-grid">
            <div className="wb-card wb-skeleton-card" />
            <div className="wb-card wb-skeleton-card" />
            <div className="wb-card wb-skeleton-card" />
          </div>
          <p className="wb-loading-text">正在同步机器与会话状态...</p>
        </div>
      ) : (
        <div className="wb-panel-body">
          {/* Summary cards & project quick links */}
          <OverviewCards
            machinesStats={snapshot.machinesStats}
            mainNodeId={mainNodeId}
            attention={snapshot.attention}
            pendingInboxCount={snapshot.pendingInbox.length}
            runningCount={snapshot.runningCount}
            totalSessions={snapshot.entries.length}
            activeFilter={filter}
            projectLinks={snapshot.projectLinks}
            onSelectFilter={setFilter}
            onOpenProject={onOpenProject}
            onNewSession={onNewSession}
            onOpenOverviewTab={onOpenOverviewTab}
          />

          {/* Cross-user inbox approval strip */}
          {snapshot.pendingInbox.length > 0 && (filter === 'all' || filter === 'attention') && (
            <section
              className="wb-panel-section wb-inbox-banner"
              data-testid="overview-inbox-section"
              aria-label="跨用户消息待确认"
            >
              <div className="wb-section-header">
                <div className="wb-section-header-left">
                  <Inbox className="h-4 w-4 shrink-0 opacity-75" aria-hidden />
                  <h2 className="wb-section-title">收件箱待审批</h2>
                  <span className="wb-section-count is-urgent">{snapshot.pendingInbox.length}</span>
                </div>
              </div>
              <div className="wb-hairline-list">
                {snapshot.pendingInbox.map((message) => (
                  <div key={message.id} className="wb-inbox-row" data-inbox-id={message.id}>
                    <div className="wb-inbox-row-main">
                      <span className="wb-inbox-row-from">
                        {message.from || '外部用户'}
                        {message.to ? ` → ${message.to}` : ''}
                      </span>
                      {message.text && <p className="wb-inbox-row-text">{message.text}</p>}
                    </div>
                    {onDecideInboxMessage && (
                      <div className="wb-inbox-row-actions">
                        <button
                          type="button"
                          className="wb-inline-pill-btn"
                          onClick={() => void onDecideInboxMessage(message.id, 'approve')}
                        >
                          交给 agent
                        </button>
                        <button
                          type="button"
                          className="wb-inline-ghost-btn"
                          onClick={() => void onDecideInboxMessage(message.id, 'reject')}
                        >
                          拒绝
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* Filter pills */}
          <div className="wb-filter-bar" role="group" aria-label="会话筛选">
            {filterOptions.map((option) => (
              <button
                key={option.id}
                type="button"
                className={cn('wb-pill-btn', filter === option.id && 'is-active')}
                aria-pressed={filter === option.id}
                data-filter={option.id}
                onClick={() => setFilter(option.id)}
              >
                <span>{option.label}</span>
                <span className="wb-pill-count">{option.count}</span>
              </button>
            ))}
          </div>

          {/* Grouped sessions list */}
          <OverviewSessionList
            groups={snapshot.groups}
            filter={filter}
            now={effectiveNow}
            projectsById={projectsById}
            preferredOnlineNodeId={snapshot.machinesStats.preferredOnlineNodeId}
            isNewUi={isNewUi}
            onOpenSession={onOpenSession}
            onOpenProject={onOpenProject}
            onMarkAllRead={onMarkAllRead}
            onNewSession={onNewSession}
          />
        </div>
      )}
    </div>
  );
}

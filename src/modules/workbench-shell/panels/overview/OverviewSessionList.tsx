import { useState } from 'react';
import { CheckCheck, ChevronDown, MessageSquarePlus } from 'lucide-react';

import {
  GROUP_LABELS,
  activityText,
  activityTime,
  cardState,
  compactTime,
  groupDetail,
} from '@/modules/workbench-shell/model/overviewModel';
import type {
  GroupedOverviewActivity,
  OverviewGroupId,
} from '@/modules/workbench-shell/model/overviewModel';
import type {
  OverviewFocusFilter,
  OverviewNewSessionTarget,
  OverviewSessionEntry,
} from '@/modules/workbench-shell/panels/overview/overviewPanelModel';
import type { WorkbenchProject, WorkbenchProjectTab } from '@/modules/workbench-shell/store';
import { LLMProviderLogo } from '@/shared/ui';
import { cn } from '@/shared/utils';

const INITIAL_RECENT_LIMIT = 12;

const WAITING_LABELS: Readonly<Record<string, string>> = Object.freeze({
  permission: '确认权限',
  question: '回答问题',
});

const STATUS_LABELS: Readonly<Record<OverviewGroupId | 'failed', string>> = Object.freeze({
  waiting: '等你',
  failed: '出错',
  unread: '待看',
  running: '运行中',
  background: '后台',
  idle: '最近',
});

export type OverviewSessionListProps = {
  groups: GroupedOverviewActivity<OverviewSessionEntry>;
  filter: OverviewFocusFilter;
  now: number;
  projectsById: Readonly<Record<string, WorkbenchProject>>;
  preferredOnlineNodeId?: string;
  isNewUi?: boolean;
  onOpenSession: (nodeId: string, sessionId: string, projectId?: string | null) => void;
  onOpenProject: (projectId: string, tab?: WorkbenchProjectTab) => void;
  onMarkAllRead?: (reads: Array<{ nodeId: string; sessionId: string; at: number }>) => Promise<void> | void;
  onNewSession?: (target?: OverviewNewSessionTarget) => void;
};

type SessionRowItemProps = {
  entry: OverviewSessionEntry;
  group: OverviewGroupId;
  now: number;
  projectName: string;
  isNewUi: boolean;
  onOpenSession: (nodeId: string, sessionId: string, projectId?: string | null) => void;
  onOpenProject: (projectId: string, tab?: WorkbenchProjectTab) => void;
};

function OverviewSessionRow({
  entry,
  group,
  now,
  projectName,
  isNewUi,
  onOpenSession,
  onOpenProject,
}: SessionRowItemProps) {
  const state = cardState(entry, group);
  const statusLabel =
    state === 'waiting' && entry.waitingKind && WAITING_LABELS[entry.waitingKind]
      ? `等你 · ${WAITING_LABELS[entry.waitingKind]}`
      : STATUS_LABELS[state];
  const detailText = entry.summaryText || groupDetail(entry, group);
  const stamp =
    group === 'waiting' && entry.state === 'waiting'
      ? (entry.since ?? 0)
      : (entry.turnEndedAt ?? activityTime(entry));
  const timeText = isNewUi
    ? compactTime(stamp, now)
    : activityText(entry, group, now) || compactTime(stamp, now);

  return (
    <article
      className={cn('wb-ov-session-row', `is-${state}`)}
      data-session-key={entry.key}
      data-state={state}
    >
      <button
        type="button"
        className="wb-ov-session-main"
        onClick={() => onOpenSession(entry.nodeId, entry.sessionId, entry.projectId)}
      >
        <div className="wb-ov-session-head">
          <span className={cn('wb-status-dot', `is-${state}`)} aria-hidden="true" />
          <LLMProviderLogo provider={entry.provider} className="wb-provider h-4 w-4 shrink-0" />
          <span className="wb-ov-session-title">{entry.title}</span>
        </div>
        {detailText && (
          <p className="wb-ov-session-summary" title={detailText}>
            {detailText}
          </p>
        )}
        <div className="wb-ov-session-meta">
          <span className="wb-ov-session-machine">
            {entry.machineName}
            {entry.machineOffline ? ' (离线)' : ''}
          </span>
          {timeText && <span className="wb-ov-session-time">{timeText}</span>}
        </div>
      </button>

      <div className="wb-ov-session-right">
        {entry.projectId && projectName && (
          <button
            type="button"
            className="wb-chip wb-chip-project wb-ov-project-link"
            onClick={() => onOpenProject(entry.projectId!, 'sessions')}
          >
            {projectName}
          </button>
        )}
        {entry.machineOffline && (
          <span className="wb-chip wb-chip-offline" title="该机器当前离线，显示最后已知状态">
            机器离线
          </span>
        )}
        <span className={cn('wb-card-state', `is-${state}`)}>{statusLabel}</span>
      </div>
    </article>
  );
}

/**
 * Grouped cross-machine session list for the Overview panel:
 * renders Waiting/Failed, Unread (with Mark All Read), Running/Background, and Recent sessions.
 */
export function OverviewSessionList({
  groups,
  filter,
  now,
  projectsById,
  preferredOnlineNodeId,
  isNewUi = false,
  onOpenSession,
  onOpenProject,
  onMarkAllRead,
  onNewSession,
}: OverviewSessionListProps) {
  const [recentExpanded, setRecentExpanded] = useState(false);

  const showAttention = filter === 'all' || filter === 'attention';
  const showRunning = filter === 'all' || filter === 'running';
  const showRecent = filter === 'all';

  const runningEntries: Array<{ entry: OverviewSessionEntry; group: OverviewGroupId }> = [
    ...groups.running.map((entry) => ({ entry, group: 'running' as const })),
    ...groups.background.map((entry) => ({ entry, group: 'background' as const })),
  ];

  const visibleRecent = recentExpanded
    ? groups.idle
    : groups.idle.slice(0, INITIAL_RECENT_LIMIT);
  const hiddenRecentCount = Math.max(0, groups.idle.length - visibleRecent.length);

  const hasVisibleSessions =
    (showAttention && (groups.waiting.length > 0 || groups.unread.length > 0))
    || (showRunning && runningEntries.length > 0)
    || (showRecent && groups.idle.length > 0);

  const handleMarkAllRead = () => {
    if (!onMarkAllRead || groups.unread.length === 0) return;
    const reads = groups.unread.map((entry) => ({
      nodeId: entry.nodeId,
      sessionId: entry.sessionId,
      at: now,
    }));
    void onMarkAllRead(reads);
  };

  if (!hasVisibleSessions) {
    const emptyTitle =
      filter === 'attention'
        ? '暂无待处理会话'
        : filter === 'running'
          ? '当前没有运行中的会话'
          : '还没有会话记录';
    const emptyHint =
      filter === 'attention'
        ? '所有机器上的会话都已处理完毕，保持专注。'
        : filter === 'running'
          ? '所有会话当前都处于空闲状态，可随时启动一个新会话。'
          : '选择一台在线机器或项目，立即发起第一个会话。';

    return (
      <section className="wb-empty-state" data-testid="overview-empty-state">
        <p className="wb-empty-state-title">{emptyTitle}</p>
        <p className="wb-empty-state-desc">{emptyHint}</p>
        {onNewSession && (
          <button
            type="button"
            className="wb-primary-button"
            onClick={() =>
              onNewSession(preferredOnlineNodeId ? { nodeId: preferredOnlineNodeId } : {})
            }
          >
            <MessageSquarePlus className="h-4 w-4" aria-hidden />
            <span>新建会话</span>
          </button>
        )}
      </section>
    );
  }

  return (
    <div className="wb-overview-sections">
      {/* Waiting & Failed */}
      {showAttention && groups.waiting.length > 0 && (
        <section
          className="wb-panel-section"
          data-testid="overview-section-waiting"
          aria-label="等你处理"
        >
          <div className="wb-section-header">
            <div className="wb-section-header-left">
              <h2 className="wb-section-title">{GROUP_LABELS.waiting}</h2>
              <span className="wb-section-count is-urgent">{groups.waiting.length}</span>
            </div>
          </div>
          <div className="wb-hairline-list">
            {groups.waiting.map((entry) => (
              <OverviewSessionRow
                key={entry.key}
                entry={entry}
                group="waiting"
                now={now}
                projectName={entry.projectId ? (projectsById[entry.projectId]?.name ?? '') : ''}
                isNewUi={isNewUi}
                onOpenSession={onOpenSession}
                onOpenProject={onOpenProject}
              />
            ))}
          </div>
        </section>
      )}

      {/* Unread */}
      {showAttention && groups.unread.length > 0 && (
        <section
          className="wb-panel-section"
          data-testid="overview-section-unread"
          aria-label="待看会话"
        >
          <div className="wb-section-header">
            <div className="wb-section-header-left">
              <h2 className="wb-section-title">{GROUP_LABELS.unread}</h2>
              <span className="wb-section-count">{groups.unread.length}</span>
            </div>
            {onMarkAllRead && (
              <button
                type="button"
                className="wb-ghost-button"
                onClick={handleMarkAllRead}
              >
                <CheckCheck className="h-3.5 w-3.5" aria-hidden />
                <span>全部已读</span>
              </button>
            )}
          </div>
          <div className="wb-hairline-list">
            {groups.unread.map((entry) => (
              <OverviewSessionRow
                key={entry.key}
                entry={entry}
                group="unread"
                now={now}
                projectName={entry.projectId ? (projectsById[entry.projectId]?.name ?? '') : ''}
                isNewUi={isNewUi}
                onOpenSession={onOpenSession}
                onOpenProject={onOpenProject}
              />
            ))}
          </div>
        </section>
      )}

      {/* Running & Background */}
      {showRunning && runningEntries.length > 0 && (
        <section
          className="wb-panel-section"
          data-testid="overview-section-running"
          aria-label="运行中会话"
        >
          <div className="wb-section-header">
            <div className="wb-section-header-left">
              <h2 className="wb-section-title">运行中</h2>
              <span className="wb-section-count">{runningEntries.length}</span>
            </div>
          </div>
          <div className="wb-hairline-list">
            {runningEntries.map(({ entry, group }) => (
              <OverviewSessionRow
                key={entry.key}
                entry={entry}
                group={group}
                now={now}
                projectName={entry.projectId ? (projectsById[entry.projectId]?.name ?? '') : ''}
                isNewUi={isNewUi}
                onOpenSession={onOpenSession}
                onOpenProject={onOpenProject}
              />
            ))}
          </div>
        </section>
      )}

      {/* Recent Idle Sessions */}
      {showRecent && groups.idle.length > 0 && (
        <section
          className="wb-panel-section"
          data-testid="overview-section-recent"
          aria-label="最近会话"
        >
          <div className="wb-section-header">
            <div className="wb-section-header-left">
              <h2 className="wb-section-title">最近会话</h2>
              <span className="wb-section-count">{groups.idle.length}</span>
            </div>
          </div>
          <div className="wb-hairline-list">
            {visibleRecent.map((entry) => (
              <OverviewSessionRow
                key={entry.key}
                entry={entry}
                group="idle"
                now={now}
                projectName={entry.projectId ? (projectsById[entry.projectId]?.name ?? '') : ''}
                isNewUi={isNewUi}
                onOpenSession={onOpenSession}
                onOpenProject={onOpenProject}
              />
            ))}
          </div>
          {hiddenRecentCount > 0 && (
            <button
              type="button"
              className="wb-quiet-disclosure-btn"
              onClick={() => setRecentExpanded(true)}
            >
              <ChevronDown className="h-3.5 w-3.5" aria-hidden />
              <span>展开其余 {hiddenRecentCount} 个最近会话</span>
            </button>
          )}
        </section>
      )}
    </div>
  );
}

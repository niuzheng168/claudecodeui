import { useMemo, useState } from 'react';

import { useWorkbenchActions } from '@/modules/workbench-shell/actions';
import { groupActivity } from '@/modules/workbench-shell/model/overviewModel';
import type { OverviewGroupId } from '@/modules/workbench-shell/model/overviewModel';
import { OverviewByProject } from '@/modules/workbench-shell/panels/overview/OverviewByProject';
import { OverviewInboxRow } from '@/modules/workbench-shell/panels/overview/OverviewInboxRow';
import {
  OverviewEmpty,
  OverviewFold,
  OverviewNotices,
  OverviewSection,
  OverviewWaiting,
  ReadAllButton,
} from '@/modules/workbench-shell/panels/overview/OverviewParts';
import { OverviewSessionRow } from '@/modules/workbench-shell/panels/overview/OverviewSessionRow';
import { overviewProjectName, readGroupBy, storeGroupBy } from '@/modules/workbench-shell/panels/overview/overviewPanelModel';
import type { OverviewFilter, OverviewGroupBy } from '@/modules/workbench-shell/panels/overview/overviewPanelModel';
import { useNowMs } from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import { useKeptState } from '@/modules/workbench-shell/panels/project/projectTabHelpers';
import { useWorkbenchKey } from '@/modules/workbench-shell/store';
import { cn } from '@/shared/utils';

import '@/styles/workbench-overview.css';

const GROUP_BY_LABELS: ReadonlyArray<readonly [OverviewGroupBy, string]> = [['state', '按状态'], ['project', '按项目']];

/** 待处理: what needs the user, what runs, or every session, from what the machines report. Used by the app root for the overview's first tab. */
export function OverviewPanel() {
  const actions = useWorkbenchActions();
  const overview = useWorkbenchKey('overview');
  const inbox = useWorkbenchKey('inbox');
  const projectsById = useWorkbenchKey('projectsById');
  const viewing = useWorkbenchKey('viewingKey');
  const now = useNowMs();
  // Which sessions are listed; the choice holds while the user goes in and out of sessions.
  const [filter, setFilter] = useKeptState<OverviewFilter>('overview-filter', () => 'pending');
  // The running sessions under 待处理, folded at first.
  const [showRunning, setShowRunning] = useKeptState('overview-running', () => false);
  // The idle sessions of 按状态 stay folded until the user asks, each time the page opens.
  const [showIdle, setShowIdle] = useState(false);
  // How 全部 is grouped, kept in the browser.
  const [groupBy, setGroupBy] = useState<OverviewGroupBy>(readGroupBy);
  const groups = useMemo(() => groupActivity(overview?.entries ?? [], { viewing }), [overview, viewing]);

  const rows = (...listed: OverviewGroupId[]) => listed.flatMap((group) => groups[group].map((entry) => (
    <OverviewSessionRow
      key={entry.key}
      entry={entry}
      group={group}
      now={now}
      projectName={overviewProjectName(projectsById, entry.projectId)}
    />
  )));
  const pending = [
    ...rows('waiting'),
    ...inbox.map((message) => <OverviewInboxRow key={message.id} message={message} />),
    ...rows('unread'),
  ];
  const running = rows('running', 'background');
  const total = overview?.entries.length ?? 0;
  const filters: ReadonlyArray<readonly [OverviewFilter, string, number]> = [
    ['pending', '待处理', pending.length],
    ['running', '运行中', running.length],
    ['all', '全部', total],
  ];

  const renderAll = () => {
    if (groupBy === 'project') {
      return (
        <OverviewByProject
          entries={overview?.entries ?? []}
          now={now}
          onOpenProject={(projectId) => actions.openProject(projectId)}
        />
      );
    }
    const idle = rows('idle');
    return (
      <>
        {!total && !inbox.length && <OverviewEmpty>最近没有会话活动</OverviewEmpty>}
        {pending.length > 0 && (
          <OverviewSection title="待处理" count={pending.length}>
            <div className="wb-hairline-list">{pending}</div>
          </OverviewSection>
        )}
        {running.length > 0 && (
          <OverviewSection title="进行中" count={running.length}>
            <div className="wb-hairline-list">{running}</div>
          </OverviewSection>
        )}
        {idle.length > 0 && (
          <OverviewFold label="空闲" count={idle.length} expanded={showIdle} onToggle={() => setShowIdle((open) => !open)}>
            {idle}
          </OverviewFold>
        )}
      </>
    );
  };

  return (
    <div className="wb-panel" data-testid="workbench-overview-panel">
      <header className="wb-panel-header">
        <h1 className="wb-panel-title">待处理</h1>
      </header>
      <div className="wb-panel-body">
        <div className="wb-ov-toolbar">
          <div className="wb-filter-bar" role="group" aria-label="待处理筛选">
            {filters.map(([value, label, count]) => (
              <button
                key={value}
                type="button"
                className={cn('wb-pill-btn', filter === value && 'is-active')}
                aria-pressed={filter === value}
                data-filter={value}
                onClick={() => setFilter(value)}
              >
                <span>{label}</span>
                <span className="wb-pill-count">{count}</span>
              </button>
            ))}
          </div>
          <div className="wb-ov-toolbar-right">
            {filter === 'all' && (
              <div className="wb-filter-bar" role="group" aria-label="会话怎么分组">
                {GROUP_BY_LABELS.map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    className={cn('wb-pill-btn', groupBy === value && 'is-active')}
                    aria-pressed={groupBy === value}
                    onClick={() => {
                      setGroupBy(value);
                      storeGroupBy(value);
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}
            {filter !== 'running' && <ReadAllButton unread={groups.unread} />}
          </div>
        </div>
        <OverviewNotices />
        {!overview && <OverviewWaiting />}
        {filter === 'pending' && (
          <>
            {pending.length > 0 && <div className="wb-hairline-list">{pending}</div>}
            {overview && !pending.length && <OverviewEmpty>一切清净，当前没有待处理项</OverviewEmpty>}
            {running.length > 0 && (
              <OverviewFold
                label="运行中"
                count={running.length}
                expanded={showRunning}
                onToggle={() => setShowRunning((open) => !open)}
              >
                {running}
              </OverviewFold>
            )}
          </>
        )}
        {filter === 'running' && (running.length > 0
          ? <div className="wb-hairline-list">{running}</div>
          : overview && <OverviewEmpty>当前没有运行中的会话</OverviewEmpty>)}
        {filter === 'all' && (overview || inbox.length > 0) && renderAll()}
      </div>
    </div>
  );
}

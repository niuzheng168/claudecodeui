import { useMemo, useState } from 'react';

import { groupActivity } from '@/modules/workbench-shell/model/overviewModel';
import type { OverviewGroupId } from '@/modules/workbench-shell/model/overviewModel';
import {
  OverviewEmpty,
  OverviewFold,
  OverviewNotices,
  OverviewSection,
  OverviewWaiting,
  ReadAllButton,
} from '@/modules/workbench-shell/panels/overview/OverviewParts';
import { OverviewSessionRow } from '@/modules/workbench-shell/panels/overview/OverviewSessionRow';
import { UnwatchedList } from '@/modules/workbench-shell/panels/overview/UnwatchedList';
import { useUnwatchedSessions } from '@/modules/workbench-shell/panels/overview/useUnwatchedSessions';
import { useNowMs } from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import { useWorkbenchKey } from '@/modules/workbench-shell/store';

import '@/styles/workbench-overview.css';

/** 未归入项目 (`?overview=none`): the sessions in no project. Used by the app root for the `ungrouped` route. */
export function UngroupedPanel() {
  const overview = useWorkbenchKey('overview');
  const viewing = useWorkbenchKey('viewingKey');
  const now = useNowMs();
  // The idle sessions stay folded until the user asks, each time the page opens.
  const [showIdle, setShowIdle] = useState(false);
  const unwatched = useUnwatchedSessions(null);
  const unwatchedCount = unwatched.listed.length + unwatched.archived;
  const groups = useMemo(
    () => groupActivity((overview?.entries ?? []).filter((entry) => !entry.projectId), { viewing }),
    [overview, viewing],
  );

  const rows = (...listed: OverviewGroupId[]) => listed.flatMap((group) => groups[group].map((entry) => (
    <OverviewSessionRow key={entry.key} entry={entry} group={group} now={now} />
  )));
  const pending = rows('waiting', 'unread');
  const active = rows('running', 'background');
  const idle = rows('idle');

  return (
    <div className="wb-panel" data-testid="workbench-ungrouped-panel">
      <header className="wb-panel-header">
        <h1 className="wb-panel-title">未归入项目</h1>
      </header>
      <div className="wb-panel-body">
        <OverviewNotices />
        {!overview && <OverviewWaiting />}
        {overview && !pending.length && !active.length && !idle.length && (
          <OverviewEmpty>{unwatchedCount ? '关注的会话最近没有活动' : '未归入项目的会话最近没有活动'}</OverviewEmpty>
        )}
        {pending.length > 0 && (
          <OverviewSection title="待处理" count={pending.length} action={<ReadAllButton unread={groups.unread} />}>
            <div className="wb-hairline-list">{pending}</div>
          </OverviewSection>
        )}
        {active.length > 0 && (
          <OverviewSection title="进行中" count={active.length}>
            <div className="wb-hairline-list">{active}</div>
          </OverviewSection>
        )}
        {idle.length > 0 && (
          <OverviewFold label="空闲" count={idle.length} expanded={showIdle} onToggle={() => setShowIdle((open) => !open)}>
            {idle}
          </OverviewFold>
        )}
        {unwatchedCount > 0 && (
          <OverviewSection title="已取消关注" count={unwatchedCount}>
            <UnwatchedList projectId={null} />
            <p className="wb-ov-hint">会话保留，不计入提醒，后台工作照常。</p>
          </OverviewSection>
        )}
      </div>
    </div>
  );
}

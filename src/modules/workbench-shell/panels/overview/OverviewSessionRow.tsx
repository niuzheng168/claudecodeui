import type { MouseEvent } from 'react';
import { MoreHorizontal } from 'lucide-react';

import { useWorkbenchActions } from '@/modules/workbench-shell/actions';
import { useWorkbenchMenus } from '@/modules/workbench-shell/menus';
import {
  activityText,
  activityTime,
  cardState,
  compactTime,
  groupDetail,
} from '@/modules/workbench-shell/model/overviewModel';
import type { OverviewGroupId } from '@/modules/workbench-shell/model/overviewModel';
import type { WorkbenchSessionActivity } from '@/modules/workbench-shell/store';
import { LLMProviderLogo } from '@/shared/ui';
import { cn } from '@/shared/utils';

const WAITING_LABELS: Readonly<Record<string, string>> = { permission: '确认权限', question: '回答问题' };
const STATE_LABELS: Readonly<Record<OverviewGroupId | 'failed', string>> = {
  waiting: '等你',
  failed: '出错',
  unread: '待看',
  running: '运行中',
  background: '后台',
  idle: '',
};

type OverviewSessionRowProps = {
  entry: WorkbenchSessionActivity;
  group: OverviewGroupId;
  now: number;
  /** Shown where the list mixes projects. */
  projectName?: string;
  isUnwatched?: boolean;
};

/** One session with what it is at and its latest summary. Used by the overview, 未归入项目 and the unwatched sessions. */
export function OverviewSessionRow({ entry, group, now, projectName, isUnwatched = false }: OverviewSessionRowProps) {
  const actions = useWorkbenchActions();
  const { openSessionMenu } = useWorkbenchMenus();
  const { key, nodeId, sessionId } = entry;
  const title = entry.title || '未命名会话';
  const state = cardState(entry, group);
  const label = state === 'waiting' ? (WAITING_LABELS[entry.waitingKind ?? ''] ?? STATE_LABELS.waiting) : STATE_LABELS[state];
  const detail = entry.summary || entry.note || groupDetail(entry, group);
  const stamp = state === 'waiting' ? (entry.since ?? 0) : (entry.turnEndedAt ?? activityTime(entry));
  const time = compactTime(stamp, now);

  const openMenuAt = (event: MouseEvent) => {
    event.preventDefault();
    openSessionMenu(key, { point: { x: event.clientX, y: event.clientY } });
  };

  return (
    <article className={cn('wb-ov-session-row', `is-${state}`)} data-session-key={key} data-state={state} onContextMenu={openMenuAt}>
      <button type="button" className="wb-ov-session-main" onClick={() => actions.openSession(nodeId, sessionId)}>
        <span className="wb-ov-session-head">
          <span className={cn('wb-status-dot', `is-${state}`)} aria-hidden="true" />
          <LLMProviderLogo provider={entry.provider} className="wb-provider h-4 w-4 shrink-0" />
          <span className="wb-ov-session-title" title={title}>{title}</span>
        </span>
        {detail && <span className="wb-ov-session-summary w-full" title={detail}>{detail}</span>}
        <span className="wb-ov-session-meta">
          {projectName && <span className="wb-ov-session-project">{projectName}</span>}
          <span className="wb-ov-session-machine">{`${entry.machine || nodeId}${entry.offline ? ' (离线)' : ''}`}</span>
          {time && <span className="wb-ov-session-time" title={activityText(entry, group, now)}>{time}</span>}
        </span>
      </button>
      <div className="wb-ov-session-right">
        {label && <span className={cn('wb-card-state', `is-${state}`)}>{label}</span>}
        {entry.summary && (
          <button
            type="button"
            className="wb-link-button"
            title="这个会话之前的摘要"
            onClick={() => actions.openDialog({ kind: 'summaries', nodeId, sessionId })}
          >
            历史
          </button>
        )}
        {isUnwatched && (
          <button
            type="button"
            className="wb-link-button"
            title="会话和它的 PR 放回原来的位置"
            onClick={() => void actions.rewatchSession(key)}
          >
            恢复关注
          </button>
        )}
        <button
          type="button"
          className="wb-icon-button"
          title="会话操作"
          aria-label={`${title}：会话操作`}
          aria-haspopup="menu"
          onClick={(event) => openSessionMenu(key, { anchor: event.currentTarget })}
        >
          <MoreHorizontal className="h-4 w-4" aria-hidden />
        </button>
      </div>
    </article>
  );
}

import type { ReactNode } from 'react';
import { CheckCheck, ChevronRight } from 'lucide-react';

import { useWorkbenchActions } from '@/modules/workbench-shell/actions';
import { useWorkbenchKey } from '@/modules/workbench-shell/store';
import type { WorkbenchMachineSummary, WorkbenchSessionActivity } from '@/modules/workbench-shell/store';
import { cn } from '@/shared/utils';

type OverviewSectionProps = {
  title: string;
  count: number;
  /** Makes the title a link. */
  onOpen?: () => void;
  action?: ReactNode;
  children?: ReactNode;
};

/** A titled part of the overview and of 未归入项目. */
export function OverviewSection({ title, count, onOpen, action, children }: OverviewSectionProps) {
  return (
    <section className="wb-panel-section" aria-label={title}>
      <div className="wb-section-header">
        <div className="wb-section-header-left">
          {onOpen ? (
            <button type="button" className="wb-ov-section-link" onClick={onOpen}>{title}</button>
          ) : (
            <h2 className="wb-section-title">{title}</h2>
          )}
          <span className="wb-section-count">{count}</span>
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

type OverviewFoldProps = {
  label: string;
  count: number;
  expanded: boolean;
  onToggle: () => void;
  children: ReactNode;
};

/** Sessions kept out of the way until asked for: the idle ones, and under 待处理 the running ones. */
export function OverviewFold({ label, count, expanded, onToggle, children }: OverviewFoldProps) {
  return (
    <div className="wb-ov-fold">
      <button type="button" className="wb-quiet-disclosure-btn" aria-expanded={expanded} onClick={onToggle}>
        <ChevronRight className={cn('wb-ov-fold-caret h-3.5 w-3.5', expanded && 'is-open')} aria-hidden />
        <span>{label}</span>
        <span className="wb-section-count">{count}</span>
      </button>
      {expanded && <div className="wb-hairline-list">{children}</div>}
    </div>
  );
}

/** Marks the unread sessions of a list as read; nothing when there are none. Used by the overview and 未归入项目. */
export function ReadAllButton({ unread }: { unread: readonly WorkbenchSessionActivity[] }) {
  const actions = useWorkbenchActions();
  if (!unread.length) return null;
  return (
    <button
      type="button"
      className="wb-ghost-button"
      title="将待看会话全部标为已读"
      onClick={() => actions.markRead(unread.map((entry) => entry.key))}
    >
      <CheckCheck className="h-3.5 w-3.5" aria-hidden />
      <span>全部已读</span>
    </button>
  );
}

const names = (nodes: readonly WorkbenchMachineSummary[]) => nodes.map((node) => node.name || node.id).join('、');

/** What could not be read, and the machines the lists say nothing or nothing new about. Used by the overview and 未归入项目. */
export function OverviewNotices() {
  const nodeIds = useWorkbenchKey('nodeIds');
  const nodesById = useWorkbenchKey('nodesById');
  const nodesLoaded = useWorkbenchKey('nodesLoaded');
  const nodesError = useWorkbenchKey('nodesError');
  const projectsError = useWorkbenchKey('projectsError');
  const nodes = nodeIds.flatMap((id) => nodesById[id] ?? []);
  const silent = nodes.filter((node) => node.reporting === null);
  const stopped = nodes.filter((node) => node.reporting === false);
  return (
    <div className="wb-ov-notices">
      {nodesError && <p className="wb-ov-hint is-error" role="alert">{`机器列表读取失败：${nodesError}`}</p>}
      {projectsError && <p className="wb-ov-hint is-error" role="alert">{`项目读取失败：${projectsError}`}</p>}
      {nodesLoaded && !nodesError && !nodes.length && <p className="wb-ov-hint">当前账号还没有可用的 Workspace 机器。</p>}
      {silent.length > 0 && <p className="wb-ov-hint">{`这些机器升级后才会出现在概览里：${names(silent)}`}</p>}
      {stopped.length > 0 && (
        <p className="wb-ov-hint">{`这些机器最近没有上报，显示的是最后已知的状态：${names(stopped)}`}</p>
      )}
    </div>
  );
}

/** Used by the overview and 未归入项目 where a list has nothing to show. */
export function OverviewEmpty({ children }: { children: string }) {
  return (
    <div className="wb-empty-state">
      <p className="wb-empty-state-desc">{children}</p>
    </div>
  );
}

/** Used by the overview and 未归入项目 while the Portal has not said anything about sessions. */
export function OverviewWaiting() {
  const activitySupported = useWorkbenchKey('activitySupported');
  return (
    <p className="wb-ov-hint" role="status">
      {activitySupported === false ? '这个 Portal 还不提供会话概览。' : '正在读取会话状态…'}
    </p>
  );
}

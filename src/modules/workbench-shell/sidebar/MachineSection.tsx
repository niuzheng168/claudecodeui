import { memo } from 'react';
import { ArrowUpRight, GitFork, RefreshCw } from 'lucide-react';

import { useWorkbenchActions } from '@/modules/workbench-shell/actions';
import { useWorkbenchMenus } from '@/modules/workbench-shell/menus';
import { ListToolbar, SessionList } from '@/modules/workbench-shell/sidebar/SessionList';
import { useIsFolded, useSidebarContext } from '@/modules/workbench-shell/sidebar/SidebarContext';
import { isSameView } from '@/modules/workbench-shell/sidebar/sidebarModel';
import type { MachineView, RepositoryView } from '@/modules/workbench-shell/sidebar/sidebarModel';
import { Caret, MenuButton, RowButton } from '@/modules/workbench-shell/sidebar/SidebarParts';
import { menuButtonOf, useDragRow } from '@/modules/workbench-shell/sidebar/sidebarRows';
import { useWorkbenchEntry, useWorkbenchFields } from '@/modules/workbench-shell/store';
import type { WorkbenchMachineSummary } from '@/modules/workbench-shell/store';
import { cn } from '@/shared/utils';

type RepositorySectionProps = {
  nodeId: string;
  view: RepositoryView;
  /** Names each session's project. */
  showProject: boolean;
};

/** One repository of a machine: its main checkout with every worktree of it. */
const RepositorySection = memo(function RepositorySection({ nodeId, view, showProject }: RepositorySectionProps) {
  const { key, name, trees } = view;
  const actions = useWorkbenchActions();
  const menus = useWorkbenchMenus();
  const folded = useIsFolded(key);
  const drag = useDragRow({ kind: 'repo', list: `n:${nodeId}`, id: view.groupKey });
  return (
    <section className="wb-sb-group is-repository" aria-label={name}>
      <div
        className="wb-sb-line"
        data-repository-key={key}
        {...drag}
        onContextMenu={(event) => {
          event.preventDefault();
          menus.openRepositoryMenu(key, {
            anchor: menuButtonOf(event.currentTarget),
            point: { x: event.clientX, y: event.clientY },
          });
        }}
      >
        <button
          type="button"
          className="wb-sb-toggle"
          title={view.path}
          aria-expanded={!folded}
          onClick={() => actions.toggleCollapsed(key)}
        >
          <Caret />
          <span className="wb-sb-name">{name}</span>
          {view.worktrees > 0 && (
            <span className="wb-chip" title={`${view.worktrees} 个 worktree`}>
              <GitFork className="h-3 w-3" aria-hidden />
              {view.worktrees}
            </span>
          )}
          <span className="wb-sb-total">{view.count}</span>
        </button>
        <MenuButton
          label={`${name}：更多操作`}
          title="新建会话、把目录加入项目"
          onClick={(anchor) => menus.openRepositoryMenu(key, { anchor })}
        />
      </div>
      {!folded && (
        <div className="wb-sb-body">
          <ListToolbar
            list={key}
            title={`在 ${view.mainPath} 新建会话`}
            hasSessions={trees.length > 0}
            onNewSession={() => void actions.startNewSession({ repositoryKey: key })}
          />
          {trees.length > 0
            ? <SessionList list={key} trees={trees} sources={view.sources} showProject={showProject} />
            : <p className="wb-sb-hint">还没有会话</p>}
        </div>
      )}
    </section>
  );
}, isSameView);

function listingLabel({ listing, syncing }: WorkbenchMachineSummary): string {
  if (listing === 'error') return '不可用';
  if (listing !== 'ready') return '读取中';
  return syncing ? '扫描中' : '';
}

const LISTING_DOTS: Readonly<Record<string, string>> = { error: 'is-error', ready: 'is-online' };

type MachineSectionProps = {
  view: MachineView;
  /** Said when nothing of it is to be shown. */
  emptyText: string;
  showProject?: boolean;
};

/** Used by the sidebar's tree for each machine, in 未归类 and in the machines view. */
export const MachineSection = memo(function MachineSection({ view, emptyText, showProject = false }: MachineSectionProps) {
  const { nodeId, repositories } = view;
  const list = `n:${nodeId}`;
  const actions = useWorkbenchActions();
  const { query } = useSidebarContext();
  const folded = useIsFolded(list);
  const node = useWorkbenchEntry('nodesById', nodeId);
  const isWorkspaceOpen = useWorkbenchFields(['activeRoute'], ({ activeRoute }) =>
    activeRoute.kind === 'machine' && activeRoute.nodeId === nodeId);
  if (!node) return null;
  const { name, region, listing, syncing, error } = node;
  const status = listingLabel(node);
  return (
    <section className="wb-sb-group is-machine" aria-label={name}>
      <div className={cn('wb-sb-line', isWorkspaceOpen && 'is-active')}>
        <button
          type="button"
          className="wb-sb-toggle"
          aria-expanded={!folded}
          onClick={() => actions.toggleCollapsed(list)}
        >
          <Caret />
          <span className={cn('wb-machine-dot', LISTING_DOTS[listing ?? ''] ?? 'is-loading')} aria-hidden="true" />
          <span className="wb-sb-name">{name}</span>
          {region && <span className="wb-sb-side">{region}</span>}
          {status && <span className="wb-sb-side">{status}</span>}
        </button>
        <RowButton
          label={`${name} 的 Workspace 和它自带的侧栏`}
          title={isWorkspaceOpen ? '隐藏 Workspace 自带的侧栏' : '在右侧打开这台机器的 Workspace，带它自带的侧栏（项目设置、归档的会话等）'}
          isPressed={isWorkspaceOpen}
          onClick={() => actions.openMachine(nodeId)}
        >
          <ArrowUpRight className="h-4 w-4" aria-hidden />
        </RowButton>
        <RowButton
          label={`重新扫描 ${name}`}
          title="重新扫描这台机器的会话"
          disabled={syncing}
          onClick={() => void actions.rescan(nodeId)}
        >
          <RefreshCw className={cn('h-3.5 w-3.5', syncing && 'animate-spin')} aria-hidden />
        </RowButton>
      </div>
      {!folded && (
        <div className="wb-sb-body">
          {error && listing === 'error' && <p className="wb-sb-hint is-error">{`读取失败：${error}`}</p>}
          {error && listing === 'ready' && <p className="wb-sb-hint is-error">{`刷新失败，显示的是上次结果：${error}`}</p>}
          {listing === 'ready' && !repositories.length && <p className="wb-sb-hint">{query ? '没有匹配的会话' : emptyText}</p>}
          {repositories.map((repository) => (
            <RepositorySection key={repository.key} nodeId={nodeId} view={repository} showProject={showProject} />
          ))}
        </div>
      )}
    </section>
  );
}, isSameView);

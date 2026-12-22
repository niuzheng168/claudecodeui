import { memo } from 'react';
import { ArrowUpRight, Folder, FolderOpen, Plus } from 'lucide-react';

import { useWorkbenchActions } from '@/modules/workbench-shell/actions';
import { useWorkbenchMenus } from '@/modules/workbench-shell/menus';
import type { MenuAt } from '@/modules/workbench-shell/menus';
import { ListToolbar, SessionList } from '@/modules/workbench-shell/sidebar/SessionList';
import { useIsFolded } from '@/modules/workbench-shell/sidebar/SidebarContext';
import { PROJECTS_ORDER, isSameView, openProjectTab } from '@/modules/workbench-shell/sidebar/sidebarModel';
import type { AttentionCounts, ProjectView } from '@/modules/workbench-shell/sidebar/sidebarModel';
import { MenuButton, RowButton } from '@/modules/workbench-shell/sidebar/SidebarParts';
import { menuButtonOf, useDragRow } from '@/modules/workbench-shell/sidebar/sidebarRows';
import { toggleSelection, useIsSelecting, useSidebarUiStore } from '@/modules/workbench-shell/sidebar/sidebarUi';
import { useWorkbenchFields, useWorkbenchKey, useWorkbenchStore } from '@/modules/workbench-shell/store';
import { cn } from '@/shared/utils';

type ProjectSectionProps = { view: ProjectView; attention?: AttentionCounts };

/** Used by the sidebar's tree for each project: its sessions, wherever they run. */
export const ProjectSection = memo(function ProjectSection({ view, attention }: ProjectSectionProps) {
  const { id, name, trees, sources, hasDirectories } = view;
  const list = `wp:${id}`;
  const actions = useWorkbenchActions();
  const menus = useWorkbenchMenus();
  const store = useWorkbenchStore();
  const ui = useSidebarUiStore();
  const folded = useIsFolded(list);
  const isSelecting = useIsSelecting(list);
  const hasProjectPages = useWorkbenchKey('activitySupported');
  const isPageOpen = useWorkbenchFields(['activeRoute'], ({ activeRoute }) =>
    activeRoute.kind === 'project' && activeRoute.projectId === id);
  const drag = useDragRow({ kind: 'project', list: PROJECTS_ORDER, id });

  const startSession = () => void actions.startNewSession({ projectId: id });
  const openMenu = (at: MenuAt) => menus.openProjectMenu(
    id,
    at,
    isSelecting ? undefined : { onSelect: () => toggleSelection(ui, actions, list) },
  );
  const ProjectIcon = folded ? Folder : FolderOpen;

  return (
    <section className="wb-sb-group is-project" aria-label={name} data-drop-project={id}>
      <div
        className={cn('wb-sb-line', isPageOpen && 'is-active')}
        {...drag}
        onContextMenu={(event) => {
          event.preventDefault();
          openMenu({ anchor: menuButtonOf(event.currentTarget), point: { x: event.clientX, y: event.clientY } });
        }}
      >
        <button
          type="button"
          className="wb-sb-toggle"
          title={view.tooltip}
          aria-expanded={!folded}
          onClick={() => actions.toggleCollapsed(list)}
        >
          <ProjectIcon className="wb-sb-icon" aria-hidden />
          <span className="wb-sb-name">{name}</span>
          {attention?.waiting ? (
            <span className="wb-sb-count is-urgent" title={`等你 ${attention.waiting}`}>{attention.waiting}</span>
          ) : (
            <>
              {attention?.unread ? <span className="wb-sb-unread" role="img" aria-label={`${attention.unread} 个待看会话`} /> : null}
              <span className="wb-sb-total">{view.sessionCount}</span>
            </>
          )}
        </button>
        {hasDirectories && (
          <RowButton label={`在 ${name} 新建会话`} title="在项目的目录里新建会话" onClick={startSession}>
            <Plus className="h-4 w-4" aria-hidden />
          </RowButton>
        )}
        {hasProjectPages && (
          <RowButton
            className="is-page"
            label={`${name} 的项目页`}
            title="在右侧打开项目页：会话、任务、资源和设置"
            isPressed={isPageOpen}
            onClick={() => actions.openProject(id, openProjectTab(store.getState().activeRoute, id))}
          >
            <ArrowUpRight className="h-4 w-4" aria-hidden />
          </RowButton>
        )}
        <MenuButton label={`${name}：更多操作`} title="新建会话、编辑项目" onClick={(anchor) => openMenu({ anchor })} />
      </div>
      {!folded && (
        <div className="wb-sb-body">
          {view.notices.map((notice) => <p key={notice} className="wb-sb-hint">{notice}</p>)}
          {!hasDirectories && !view.sessionCount && (
            <p className="wb-sb-hint">还没有会话。把会话或目录拖到这里，或在 ⋯ 里编辑项目、添加目录。</p>
          )}
          {hasDirectories && (
            <ListToolbar list={list} title="在项目的目录里新建会话" hasSessions={trees.length > 0} onNewSession={startSession} />
          )}
          {hasDirectories && !trees.length && <p className="wb-sb-hint">这些目录里还没有会话</p>}
          {trees.length > 0 && (
            <SessionList
              list={list}
              trees={trees}
              sources={sources}
              showMachine={view.showMachine}
              showDirectory={view.showDirectory}
            />
          )}
        </div>
      )}
    </section>
  );
}, isSameView);

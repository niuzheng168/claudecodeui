import type { WorkbenchActions } from '@/modules/workbench-shell/actions';
import type { WorkbenchMenuEntry } from '@/modules/workbench-shell/menus/menuContext';
import type { MenuContent } from '@/modules/workbench-shell/menus/sessionMenu';
import { openProjectTab, projectsWithDirectory } from '@/modules/workbench-shell/sidebar/sidebarModel';
import type { WorkbenchStoreState } from '@/modules/workbench-shell/store';

/** What one can do with a project from its row. */
export function projectMenu(
  projectId: string,
  state: WorkbenchStoreState,
  actions: WorkbenchActions,
  { onSelect }: { onSelect?: () => void } = {},
): MenuContent | null {
  const project = state.projectsById[projectId];
  if (!project) return null;
  const hasSessions = Object.values(state.sessionsByKey)
    .some((session) => session.projectId === projectId && !session.outsideListing);
  const items: WorkbenchMenuEntry[] = [];
  if (project.directories.length) {
    items.push({ label: '新建会话', run: () => actions.startNewSession({ projectId }) });
  }
  if (hasSessions && onSelect) {
    items.push({ label: '选择会话', hint: '勾选几个会话，一起移动、归档或删除', run: onSelect });
  }
  if (state.activitySupported) {
    items.push({
      label: '项目页',
      hint: '全面贯彻、PR、Work Items、记忆和设置',
      run: () => actions.openProject(projectId, openProjectTab(state.activeRoute, projectId)),
    });
  }
  items.push({ label: '编辑项目…', hint: '名称和目录', run: () => actions.openDialog({ kind: 'project', projectId }) });
  return { heading: { title: project.name, detail: `${project.directories.length} 个目录` }, items };
}

/** What one can do with a repository of a machine from its row. */
export function repositoryMenu(
  repositoryKey: string,
  state: WorkbenchStoreState,
  actions: WorkbenchActions,
): MenuContent | null {
  const repository = state.repositories.find((item) => item.key === repositoryKey);
  if (!repository) return null;
  const directory = { nodeId: repository.nodeId, path: repository.path };
  const items: WorkbenchMenuEntry[] = [
    { label: '新建会话', run: () => actions.startNewSession({ repositoryKey }) },
  ];
  if (state.projectsSupported) {
    items.push(
      'separator',
      {
        label: '把目录加入项目…',
        hint: '目录里还不属于任何项目的会话会归入',
        run: () => actions.openDialog({ kind: 'add-directory', repositoryKey }),
      },
      ...projectsWithDirectory(state, directory).map((project) => ({
        label: `从「${project.name}」移除这个目录`,
        run: () => actions.removeProjectDirectory(project.id, directory),
      })),
    );
  }
  const machine = state.nodesById[repository.nodeId]?.name ?? repository.nodeId;
  return { heading: { title: repository.name, detail: `${machine} · ${repository.path}` }, items };
}

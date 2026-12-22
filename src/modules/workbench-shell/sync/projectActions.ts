import type { ProjectDirectoryRef, WorkbenchActions } from '@/modules/workbench-shell/actions/types';
import {
  discoverDirectoryAddition,
  mergeProjectDirectories,
  projectDirectoryBody,
} from '@/modules/workbench-shell/model/directoryRules';
import { pathKey } from '@/modules/workbench-shell/model/workbenchModel';
import { errorStatus, errorText } from '@/modules/workbench-shell/sync/engineCore';
import type { EngineCore } from '@/modules/workbench-shell/sync/engineCore';
import type { Listings } from '@/modules/workbench-shell/sync/listings';
import type { WorkbenchProject } from '@/modules/workbench-shell/store';

export type ProjectActions = Pick<WorkbenchActions,
  | 'reloadProjects' | 'saveProject' | 'deleteProject' | 'discoverDirectory' | 'addProjectDirectory' | 'removeProjectDirectory'
>;

function sameDirectory(left: ProjectDirectoryRef, right: ProjectDirectoryRef): boolean {
  return left.nodeId === right.nodeId && pathKey(left.path) === pathKey(right.path);
}

function sameAssociations(left: ProjectDirectoryRef, right: ProjectDirectoryRef): boolean {
  return JSON.stringify(left.worktrees ?? []) === JSON.stringify(right.worktrees ?? []);
}

/** Creating and changing projects, and the directories they take new sessions from. */
export function createProjectActions(core: EngineCore, listings: Pick<Listings, 'loadProjects'>): ProjectActions {
  const { portalApi } = core;

  const save = async (projectId: string | null, changes: Record<string, unknown>) => {
    const result = projectId ? await portalApi.projects.update(projectId, changes) : await portalApi.projects.create(changes);
    return result as { project?: WorkbenchProject; released?: number };
  };

  const directoriesOf = (project: WorkbenchProject) => project.directories as ProjectDirectoryRef[];

  /** Asks Git on the machine, without registering a workspace project. */
  const discoverDirectory: ProjectActions['discoverDirectory'] = (directory) =>
    discoverDirectoryAddition(directory, async ({ nodeId, path }) => {
      if (!core.machineAvailable(nodeId)) throw new Error('机器现在不可用');
      try {
        const result = await core.nodeRequest<{ data?: { paths?: unknown } }>(
          nodeId, `/api/worktrees/directories?${new URLSearchParams({ path })}`,
        );
        return result?.data?.paths;
      } catch (error) {
        if (errorStatus(error) === 404) throw new Error('请更新这台机器的 Workspace 以支持自动发现');
        throw error;
      }
    });

  const addProjectDirectory: ProjectActions['addProjectDirectory'] = async (projectId, directory, options = {}) => {
    const { name = directory.path, discover = true, isCurrent = () => true } = options;
    const addition = discover ? await discoverDirectory(directory) : { directories: [directory], warning: '' };
    // Discovery takes a while: a dialog may be closed, and other changes made meanwhile stay.
    const project = isCurrent() ? core.projectById(projectId) : null;
    if (!project) return;
    const before = projectDirectoryBody(directoriesOf(project));
    const merged = mergeProjectDirectories(directoriesOf(project), addition.directories);
    const changed = merged.filter((item) => !before.some((existing) => sameDirectory(existing, item) && sameAssociations(existing, item)));
    if (!changed.length) {
      core.notify(`「${project.name}」已有目录「${name}」`);
      return;
    }
    await save(projectId, { directories: projectDirectoryBody(merged) });
    await listings.loadProjects();
    core.notify(`已把「${name}」加入「${project.name}」${addition.warning ? `。${addition.warning}` : ''}`, 'success', {
      label: '撤销',
      run: () => void (async () => {
        const current = core.projectById(projectId);
        if (!current) return;
        try {
          // Puts back this change and what it replaced; later edits stay.
          const restored = directoriesOf(current).flatMap((item) => {
            if (!changed.some((entry) => sameDirectory(entry, item) && sameAssociations(entry, item))) return [item];
            const previous = before.find((entry) => sameDirectory(entry, item));
            return previous ? [previous] : [];
          });
          await save(projectId, { directories: projectDirectoryBody(restored) });
          await listings.loadProjects();
        } catch (error) {
          core.notify(`没有撤销：${errorText(error)}`, 'error');
        }
      })(),
    });
  };

  return {
    reloadProjects: listings.loadProjects,

    saveProject: async (projectId, changes) => {
      const result = await save(projectId, changes);
      await listings.loadProjects();
      return core.projectById(result?.project?.id ?? projectId) ?? result?.project ?? null;
    },

    deleteProject: async (projectId) => {
      await portalApi.projects.delete(projectId);
      await listings.loadProjects();
    },

    discoverDirectory,
    addProjectDirectory,

    removeProjectDirectory: async (projectId, directory) => {
      const project = core.projectById(projectId);
      if (!project) return;
      const removed = directoriesOf(project).find((item) => sameDirectory(item, directory)) ?? directory;
      try {
        const result = await save(projectId, {
          directories: projectDirectoryBody(directoriesOf(project).filter((item) => !sameDirectory(item, directory))),
        });
        const released = result?.released ? `，${result.released} 个会话退出项目` : '';
        core.notify(`已把 ${core.nodeName(directory.nodeId)} · ${directory.path} 移出「${project.name}」${released}`, 'success', {
          label: '撤销',
          run: () => void addProjectDirectory(projectId, removed, { discover: false })
            .catch((error) => core.notify(`没有撤销：${errorText(error)}`, 'error')),
        });
      } catch (error) {
        core.notify(`没有完成：${errorText(error)}`, 'error');
      }
      await listings.loadProjects();
    },
  };
}

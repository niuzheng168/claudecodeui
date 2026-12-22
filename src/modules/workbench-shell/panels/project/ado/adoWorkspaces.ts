import {
  adoTaskName,
  homeDirectories,
  homeRepoPath,
  isRepoHome,
  isTaskPath,
  taskBranch,
  taskHome,
  workDirectories,
} from '@/modules/workbench-shell/model';
import type { AdoDirectoryRef, AdoIntakeItem } from '@/modules/workbench-shell/panels/project/ado/adoIntake';
import type { WorkbenchProject } from '@/modules/workbench-shell/store';

/** Where a start may run: the diagnosis's own place, the item's task folder, a new worktree, or a directory itself. */
export type StartWorkspace = {
  mode: 'diagnosis' | 'task' | 'worktree' | 'here';
  directory: AdoDirectoryRef;
  label: string;
};

export const refKey = (directory: AdoDirectoryRef) => `${directory.nodeId}\n${directory.path}`;
const same = (left?: AdoDirectoryRef | null, right?: AdoDirectoryRef | null) =>
  Boolean(left && right && refKey(left) === refKey(right));
export const workspaceKey = (workspace: Pick<StartWorkspace, 'mode' | 'directory'>) => `${workspace.mode}\n${refKey(workspace.directory)}`;

/**
 * The workspaces a start of `item` may choose, and the one it starts from: the
 * diagnosis's, else what the triage suggests. Work in a machine's main folder
 * runs in the item's task folder there; its repositories are not offered one
 * by one.
 */
export function startWorkspaces(
  project: WorkbenchProject,
  item: AdoIntakeItem,
  machineName: (nodeId: string) => string,
): { workspaces: StartWorkspace[]; preferred: string } {
  const homes = project.repos?.length ? [...homeDirectories(project).values()] : [];
  const directories = workDirectories(project).filter((entry) => !taskHome(project, entry));
  const session = item.diagnosisSession;
  const triage = item.triage ?? {};
  const retrying = item.status === 'starting';
  const suggested = retrying && item.directory ? item.directory : triage.directory;
  const suggestedMode = triage.worktree === false ? 'here' : 'worktree';
  const suggestedHome = taskHome(project, suggested);
  const alternatives = triage.alternatives ?? [];
  const mark = (isSuggested: boolean, isAlternative: boolean) => (isSuggested ? '（建议）' : isAlternative ? '（备选）' : '');
  const task = adoTaskName(item.id);
  const branch = taskBranch(project, task);

  const workspaces: StartWorkspace[] = [];
  if (session) {
    workspaces.push({
      mode: 'diagnosis',
      directory: { nodeId: session.nodeId, path: session.path },
      label: `${machineName(session.nodeId)} · ${session.path} · ${isTaskPath(session.path) ? '诊断的任务目录' : '诊断的 worktree'}${
        session.branch ? `（分支 ${session.branch}）` : ''
      }`,
    });
  }
  for (const home of homes) {
    workspaces.push({
      mode: 'task',
      directory: home,
      label: `${machineName(home.nodeId)} · ${homeRepoPath(homeRepoPath(home.path, 'tasks'), task)} · 任务目录（要改的仓库各建 worktree，分支 ${branch}）${
        mark(same(home, suggestedHome), alternatives.some((entry) => same(taskHome(project, entry), home)))
      }`,
    });
  }
  for (const directory of directories) {
    for (const mode of ['worktree', 'here'] as const) {
      const fits = mode === suggestedMode;
      workspaces.push({
        mode,
        directory,
        label: `${machineName(directory.nodeId)} · ${directory.path} · ${mode === 'worktree' ? `新建 worktree（分支 ${branch}）` : '直接在这个目录里'}${
          mark(fits && same(directory, suggested), fits && alternatives.some((entry) => same(entry, directory)))
        }`,
      });
    }
  }

  const retriesInDiagnosis = retrying && session
    && same(item.directory, { nodeId: session.nodeId, path: session.directory ?? '' });
  const preferredHome = suggestedHome ?? (directories.length ? null : homes[0]);
  const preferredDirectory = directories.find((entry) => same(entry, suggested)) ?? directories[0];
  const preferred = session && (!retrying || retriesInDiagnosis)
    ? workspaces[0]
    : preferredHome
      ? { mode: 'task' as const, directory: preferredHome }
      : preferredDirectory
        ? { mode: suggestedMode as StartWorkspace['mode'], directory: preferredDirectory }
        : workspaces[0];
  return { workspaces, preferred: preferred ? workspaceKey(preferred) : '' };
}

/** Where a diagnosis may run: it makes a worktree, which a main folder holding repositories cannot have. */
export function diagnosisDirectories(project: WorkbenchProject): AdoDirectoryRef[] {
  return workDirectories(project).filter((entry) => !isRepoHome(project, entry.path));
}

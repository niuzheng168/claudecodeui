import type { WorkbenchActions } from '@/modules/workbench-shell/actions/types';
import {
  deepestChoice,
  homeDirectories,
  homeRepoPath,
  isHomeDirectory,
  isTaskPath,
  projectMachineIds,
} from '@/modules/workbench-shell/model/projectHomeModel';
import {
  isPathWithin,
  pathKey,
  projectDirectoryScopes,
  sessionKey,
} from '@/modules/workbench-shell/model/workbenchModel';
import {
  errorStatus,
  errorText,
  listedDirectory,
} from '@/modules/workbench-shell/sync/engineCore';
import type { EngineCore, SessionRow } from '@/modules/workbench-shell/sync/engineCore';
import type { ListActions } from '@/modules/workbench-shell/sync/listActions';
import type { Listings } from '@/modules/workbench-shell/sync/listings';
import type {
  WorkbenchDraft,
  WorkbenchDraftChoice,
  WorkbenchProject,
  WorkbenchRoute,
} from '@/modules/workbench-shell/store';

const HOME_TIMEOUT_MS = 30_000;
const HOME_STALE_MS = 60_000;
/** How long a new session waits to learn which repositories each machine has cloned; a slow machine only leaves them out. */
const HOME_CHOICES_WAIT_MS = 2_000;
const NEW_TASK = '新任务';

type HomeStatus = { path: string; tasks?: boolean; repos: Array<{ name: string; state: string }> };
type TaskFolder = { path: string; name: string; projectId: string; created?: boolean };

export type NewSessions = Pick<WorkbenchActions, 'startNewSession'> & {
  /** Another of the places the new session's page offers. */
  chooseDirectory: (index: number) => Promise<void>;
  /** Brings back what a new session's page offers after the Workbench was loaded at its address. */
  restoreDraft: () => Promise<void>;
  /** The workspace opened a session; a draft that became one joins its project. */
  followSession: (nodeId: string, sessionId: string, startedIn?: string | null) => void;
};

/**
 * Setting up a new session: which directories and task folders it may start
 * in, and making the picked one known to its machine before its page opens
 * there. The session is filed into the project when it starts.
 */
export function createNewSessions(core: EngineCore, { listings, lists, navigate, isCurrent }: {
  listings: Listings;
  lists: Pick<ListActions, 'placeSessions'>;
  navigate: (route: WorkbenchRoute, options?: { replace?: boolean }) => void;
  /** Counts what the user opened, so an opening that waited on a machine does not undo a later one. */
  isCurrent: { mark: () => number; is: (mark: number) => boolean };
}): NewSessions {
  const { state, store } = core;
  const homes = new Map<string, { at: number; byNode: Map<string, HomeStatus> }>();

  const preparing = async <T>(task: () => Promise<T>): Promise<T> => {
    store.setState((current) => ({ preparing: current.preparing + 1 }));
    try {
      return await task();
    } finally {
      store.setState((current) => ({ preparing: Math.max(0, current.preparing - 1) }));
    }
  };

  /** What each machine says about the project's main folder; empty for a project without one. */
  const readHomes = async (project: WorkbenchProject): Promise<Map<string, HomeStatus>> => {
    if (!project.home || !project.repos?.length) return new Map();
    const known = homes.get(project.id);
    if (known && Date.now() - known.at < HOME_STALE_MS) return known.byNode;
    const read = { at: Date.now(), byNode: new Map(known?.byNode ?? []) };
    homes.set(project.id, read);
    const reading = Promise.all(projectMachineIds(project).filter(core.machineAvailable).map(async (nodeId) => {
      try {
        const result = await core.nodeRequest<{ data?: HomeStatus }>(nodeId, '/api/project-home/status', {
          method: 'POST', body: { home: project.home, repos: project.repos }, timeoutMs: HOME_TIMEOUT_MS,
        });
        if (typeof result?.data?.path === 'string' && Array.isArray(result.data.repos)) read.byNode.set(nodeId, result.data);
      } catch {
        // An older workspace, or one that does not answer, offers no task folder.
      }
    }));
    await Promise.race([reading, new Promise((resolve) => setTimeout(resolve, HOME_CHOICES_WAIT_MS))]);
    return read.byNode;
  };

  /**
   * A new task on every machine that makes task folders, then the project's
   * directories, each main folder with its checked-out repositories and the
   * task folders the project's sessions (`rows`, latest first) already ran in.
   */
  const projectChoices = (project: WorkbenchProject, rows: readonly SessionRow[], statuses: ReadonlyMap<string, HomeStatus>): WorkbenchDraftChoice[] => {
    const tasks = project.repos?.length
      ? [...homeDirectories(project)].filter(([nodeId]) => statuses.get(nodeId)?.tasks === true)
        .map(([nodeId, home]): WorkbenchDraftChoice => {
          const taskRoot = homeRepoPath(home.path, 'tasks');
          return { nodeId, path: taskRoot, projectId: '', name: NEW_TASK, worktree: '', task: true, taskRoot };
        })
      : [];
    const seen = new Set<string>();
    const directories = project.directories.flatMap((directory): Array<{ nodeId: string; path: string; name?: string }> => {
      if (!isHomeDirectory(project.home, directory.path)) return [directory];
      const ready = (statuses.get(directory.nodeId)?.repos ?? []).filter((repo) => repo.state === 'ready');
      const tasksRoot = project.repos?.length ? homeRepoPath(directory.path, 'tasks') : null;
      return [
        directory,
        ...ready.map(({ name }) => ({ nodeId: directory.nodeId, path: homeRepoPath(directory.path, name), name })),
        ...(tasksRoot ? rows : [])
          .filter((row) => row.node.id === directory.nodeId && isTaskPath(row.entry.project.fullPath)
            && isPathWithin(row.entry.project.fullPath, tasksRoot))
          .map((row) => ({ nodeId: directory.nodeId, path: row.entry.project.fullPath })),
      ];
    }).filter((directory) => {
      const key = `${directory.nodeId}\n${pathKey(directory.path)}`;
      return !seen.has(key) && seen.add(key);
    });
    return [...tasks, ...directories.map((directory) => directoryChoice(directory))];
  };

  /** A directory named as its machine's workspace lists it. */
  const directoryChoice = (directory: { nodeId: string; path: string; name?: string }, worktree = ''): WorkbenchDraftChoice => {
    const listed = listedDirectory(core, directory.nodeId, directory.path);
    return {
      nodeId: directory.nodeId,
      path: directory.path,
      projectId: listed?.projectId ?? '',
      name: listed?.displayName ?? directory.name ?? (directory.path.split(/[\\/]/).filter(Boolean).pop() || directory.path),
      worktree,
    };
  };

  /**
   * A task folder for a new session: one started by hand that nothing happened
   * in yet, else a new one with the project's next number from the Portal.
   */
  const openTask = async (project: WorkbenchProject, nodeId: string): Promise<TaskFolder> => {
    const post = <T>(path: string, body: unknown) =>
      core.nodeRequest<T>(nodeId, path, { method: 'POST', body, timeoutMs: HOME_TIMEOUT_MS });
    const unused = (await post<{ data?: { task?: TaskFolder | null } }>('/api/project-home/tasks/reusable', { home: project.home }))?.data?.task;
    if (unused?.projectId) return unused;
    // A number whose folder is already there (a main folder another project shares) is passed over.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const { task } = await core.portalApi.projects.createTaskFolder(project.id) as { task: { name: string; branch: string } };
      const opened = (await post<{ data?: TaskFolder }>('/api/project-home/tasks', {
        home: project.home, name: task.name, branch: task.branch, project: project.name.slice(0, 200),
      }))?.data;
      if (!opened?.projectId || typeof opened.path !== 'string') throw new Error('这台机器没有建好任务目录');
      if (opened.created !== false) return opened;
    }
    throw new Error('这台机器上接连几个任务编号的目录都已存在');
  };

  /** A directory no session ever ran in is added to its machine's workspace first, as its "new project" does. */
  const registerDirectory = async (nodeId: string, path: string): Promise<string> => {
    try {
      const result = await core.nodeRequest<{ project?: { projectId?: string } }>(nodeId, '/api/projects/create-project', {
        method: 'POST', body: { path },
      });
      if (result?.project?.projectId) return result.project.projectId;
    } catch (error) {
      if (errorStatus(error) !== 409) throw error;
    }
    await listings.loadMachine(nodeId);
    const listed = listedDirectory(core, nodeId, path);
    if (!listed) throw new Error('这台机器的 Workspace 里找不到这个目录');
    return listed.projectId;
  };

  /** Opens the new session's page at its picked place, made ready first. */
  const load = async (draft: WorkbenchDraft, { replace = false } = {}) => {
    const mark = isCurrent.mark();
    let choice = draft.choices[draft.index];
    if (!choice.projectId) {
      const project = core.projectById(draft.workbenchProjectId);
      try {
        choice = await preparing(async () => {
          if (!choice.task) return { ...choice, projectId: await registerDirectory(choice.nodeId, choice.path) };
          if (!project) throw new Error('项目已不存在');
          const task = await openTask(project, choice.nodeId);
          return { ...choice, path: task.path, projectId: task.projectId, name: task.name };
        });
      } catch (error) {
        if (isCurrent.is(mark)) core.notify(`${choice.task ? '没有建好任务目录' : '没有打开新会话'}：${errorText(error)}`, 'error');
        return;
      }
      // Something else was opened meanwhile.
      if (!isCurrent.is(mark)) return;
    }
    const choices = draft.choices.map((item, index) => (index === draft.index ? choice : item));
    store.setState({ draft: { ...draft, choices } });
    navigate({
      kind: 'new-session',
      nodeId: choice.nodeId,
      projectId: choice.projectId,
      directory: choice.path,
      name: choice.name,
      ...(draft.workbenchProjectId ? { workbenchProjectId: draft.workbenchProjectId } : {}),
    }, { replace });
  };

  const projectRows = (projectId: string) => core.sessionRows()
    .filter((row) => core.sessionProjectId(row) === projectId)
    .sort((left, right) => right.time - left.time);

  const startInProject = async (projectId: string) => {
    let project = core.projectById(projectId);
    if (!project) return;
    const mark = isCurrent.mark();
    const statuses = await preparing(() => readHomes(project as WorkbenchProject));
    if (!isCurrent.is(mark)) return;
    project = core.projectById(projectId) ?? project;
    const rows = projectRows(projectId);
    const choices = projectChoices(project, rows, statuses);
    const available = (index: number) => index >= 0 && core.machineAvailable(choices[index].nodeId);
    const newTask = (nodeId?: string) => choices.findIndex((choice) =>
      choice.task && (!nodeId || choice.nodeId === nodeId) && core.machineAvailable(choice.nodeId));
    const latest = rows[0];
    let index = latest ? newTask(latest.node.id) : -1;
    if (index < 0) index = newTask();
    if (index < 0 && latest) {
      const { path, root } = core.placementFacts(latest);
      index = deepestChoice(choices, latest.node.id, [path, root]);
      if (index < 0) {
        // In a worktree one of the directories stands for.
        const holding = project.directories.find((directory) => directory.nodeId === latest.node.id
          && projectDirectoryScopes([directory]).some((scope) => [path, root].some((value) => value && isPathWithin(value, scope.path))));
        index = holding ? choices.findIndex((choice) => !choice.task && choice.nodeId === holding.nodeId && pathKey(choice.path) === pathKey(holding.path)) : -1;
      }
    }
    if (!available(index)) index = choices.findIndex((_choice, at) => available(at));
    if (index < 0) {
      core.notify(choices.length ? `「${project.name}」的机器现在都不可用` : `「${project.name}」还没有目录，先在项目设置里添加`, 'error');
      return;
    }
    await load({ choices, index, workbenchProjectId: projectId });
  };

  return {
    startNewSession: async (target) => {
      if ('repositoryKey' in target) {
        const item = core.repositoryItems().find((entry) => `g:${entry.node.id}:${entry.group.key}` === target.repositoryKey);
        if (!item) return;
        const main = item.group.entries.findIndex((entry) => !entry.worktree);
        await load({
          choices: item.group.entries.map((entry) => directoryChoice(
            { nodeId: item.node.id, path: entry.project.fullPath },
            entry.worktree?.label ?? '',
          )),
          index: Math.max(main, 0),
          workbenchProjectId: null,
        });
      } else if ('nodeId' in target) {
        await load({
          choices: [directoryChoice({ nodeId: target.nodeId, path: target.path })],
          index: 0,
          workbenchProjectId: target.projectId ?? null,
        });
      } else {
        await startInProject(target.projectId);
      }
    },

    chooseDirectory: async (index) => {
      const { draft } = store.getState();
      const choice = draft?.choices[index];
      if (!draft || !choice || index === draft.index || !core.machineAvailable(choice.nodeId)) return;
      await load({ ...draft, index }, { replace: true });
    },

    restoreDraft: async () => {
      const route = store.getState().activeRoute;
      const project = route.kind === 'new-session' ? core.projectById(route.workbenchProjectId) : null;
      if (route.kind !== 'new-session' || !project || store.getState().draft) return;
      const statuses = await readHomes(project);
      if (store.getState().activeRoute !== route || store.getState().draft) return;
      const choices = projectChoices(project, projectRows(project.id), statuses);
      let index = choices.findIndex((choice) =>
        !choice.task && choice.nodeId === route.nodeId && pathKey(choice.path) === pathKey(route.directory));
      if (index < 0) index = choices.push(directoryChoice({ nodeId: route.nodeId, path: route.directory, name: route.name })) - 1;
      store.setState({ draft: { choices, index, workbenchProjectId: project.id } });
    },

    followSession: (nodeId, sessionId, startedIn) => {
      const { activeRoute } = store.getState();
      const started = activeRoute.kind === 'new-session' && activeRoute.nodeId === nodeId ? activeRoute : null;
      const projectId = startedIn ?? started?.workbenchProjectId;
      // Only a session that began here belongs to the project, not one opened from the draft's page.
      if (projectId && !core.findSession(nodeId, sessionId)
        && !state.workbench.placements.has(sessionKey(nodeId, sessionId)) && core.projectById(projectId)) {
        lists.placeSessions([{ nodeId, sessionId, projectId }])
          .catch((error) => core.notify(`没有归入项目：${errorText(error)}`, 'error'));
      }
      if (started) store.setState({ draft: null });
      listings.noticeSession(nodeId, sessionId);
    },
  };
}

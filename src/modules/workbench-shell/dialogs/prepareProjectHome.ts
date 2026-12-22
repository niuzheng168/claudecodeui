import type { WorkbenchActions } from '@/modules/workbench-shell/actions';
import { mergeProjectDirectories, projectDirectoryBody } from '@/modules/workbench-shell/model/directoryRules';
import { homeDirectories } from '@/modules/workbench-shell/model/projectHomeModel';
import { errorMessage } from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import type { WorkbenchProject, WorkbenchStore } from '@/modules/workbench-shell/store';
import type { NodeTransportRegistry } from '@/shared/transport';

const TIMEOUT_MS = 30_000;
const TOO_OLD = 'Workspace 版本太旧';

type PrepareProjectHomeOptions = {
  project: WorkbenchProject;
  nodeIds: readonly string[];
  store: WorkbenchStore;
  actions: Pick<WorkbenchActions, 'notify' | 'saveProject'>;
  transports: NodeTransportRegistry | null;
};

/** Has one machine create the main folder and start its clones; resolves to the folder's path there, throws why not. */
async function prepareMachine(transports: NodeTransportRegistry | null, nodeId: string, project: WorkbenchProject): Promise<string> {
  if (!transports) throw new Error('机器现在不可用');
  let response: Response;
  try {
    response = await transports.getTransport(nodeId).fetch('/api/project-home/prepare', {
      method: 'POST',
      body: JSON.stringify({ home: project.home, repos: project.repos ?? [] }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (cause) {
    if (cause instanceof Error && cause.name === 'TimeoutError') throw new Error('机器没有及时回应');
    throw cause;
  }
  // Older Workspaces answer with their app page (not JSON) or not at all.
  const answer = await response.json().catch(() => null) as {
    data?: { path?: unknown; repos?: unknown };
    error?: string | { message?: string };
    message?: string;
  } | null;
  if (response.status === 404 || response.status === 405) throw new Error(TOO_OLD);
  if (!response.ok) {
    const reason = typeof answer?.error === 'string' ? answer.error : answer?.error?.message;
    throw new Error(reason || answer?.message || `HTTP ${response.status}`);
  }
  const path = answer?.data?.path;
  if (typeof path !== 'string' || !Array.isArray(answer?.data?.repos)) throw new Error(TOO_OLD);
  return path;
}

/**
 * Creates a new project's main folder on the machines, which clone its
 * repositories in the background, then adds each folder to the project's
 * directories so its sessions join the project. Used by 新建项目.
 */
export async function prepareProjectHome({ project, nodeIds, store, actions, transports }: PrepareProjectHomeOptions): Promise<void> {
  const results = await Promise.all(nodeIds.map(async (nodeId) => {
    try {
      return { nodeId, path: await prepareMachine(transports, nodeId, project), error: '' };
    } catch (cause) {
      return { nodeId, path: '', error: errorMessage(cause) };
    }
  }));
  const failed = results.filter((result) => result.error);
  if (failed.length) {
    const { nodesById } = store.getState();
    actions.notify(failed.map(({ nodeId, error }) => `${nodesById[nodeId]?.name ?? nodeId}：${error}`).join('；'), 'error');
  }
  // What the project has by now: the machines may have taken a while.
  const current = store.getState().projectsById[project.id] ?? project;
  const registered = homeDirectories(current);
  const additions = results
    .filter(({ nodeId, path }) => path && !registered.has(nodeId))
    .map(({ nodeId, path }) => ({ nodeId, path }));
  if (!additions.length) return;
  try {
    await actions.saveProject(project.id, {
      directories: projectDirectoryBody(mergeProjectDirectories(projectDirectoryBody(current.directories), additions)),
    });
  } catch (cause) {
    actions.notify(`主目录没有加入项目的目录：${errorMessage(cause)}`, 'error');
  }
}

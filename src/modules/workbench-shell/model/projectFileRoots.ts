import { baseName, isPathWithin, pathKey, worktreeOf } from '@/modules/workbench-shell/model/workbenchModel';
import type { NodeListedProject } from '@/modules/workbench-shell/model/workbenchModel';

export type ProjectFileRootMachine = {
  nodeId: string;
  name?: string;
  basePath?: string;
  available?: boolean;
  projects?: readonly NodeListedProject[];
};

export type ProjectFileRootDirectory = {
  nodeId: string;
  path: string;
  worktrees?: readonly string[];
};

export type ProjectFileRoot = {
  id: string;
  nodeId: string;
  path: string;
  name: string;
  projectId: string;
  kind: 'folder' | 'repository' | 'worktree';
  branch: string;
  machine: string;
  basePath: string;
  available: boolean;
};

/**
 * File roots are project-wide, not session-wide. Keeps explicit folders, known
 * repositories below them, and their linked checkouts (even outside a folder).
 * Machine + path, never a basename or a node-local project ID, is the identity.
 */
export function projectFileRoots({
  directories = [],
  machines = [],
  current = null,
}: {
  directories?: readonly ProjectFileRootDirectory[];
  machines?: readonly ProjectFileRootMachine[];
  current?: { nodeId: string; path: string } | null;
}): ProjectFileRoot[] {
  const roots = new Map<string, ProjectFileRoot>();
  const listings = new Map(machines.map((machine) => [machine.nodeId, machine]));

  const add = (nodeId: string, path: string, kind: 'folder' | 'repository' | 'worktree' = 'folder') => {
    if (!path) return;
    const id = `${nodeId}:${pathKey(path)}`;
    if (roots.has(id)) return;
    const machine = listings.get(nodeId);
    const project = machine?.projects?.find((item) => pathKey(item.fullPath) === pathKey(path));
    const worktree = worktreeOf(project ?? { fullPath: path });
    roots.set(id, {
      id,
      nodeId,
      path,
      name: project?.displayName || baseName(path),
      projectId: project?.projectId || '',
      kind: worktree ? 'worktree' : project?.repository ? 'repository' : kind,
      branch: project?.repository?.branch || worktree?.label || '',
      machine: machine?.name || nodeId,
      basePath: machine?.basePath || '',
      available: Boolean(machine?.available),
    });
  };

  for (const directory of directories) {
    add(directory.nodeId, directory.path);
    for (const path of directory.worktrees ?? []) add(directory.nodeId, path, 'worktree');
    for (const project of listings.get(directory.nodeId)?.projects ?? []) {
      const worktree = worktreeOf(project);
      const checkout = project.repository?.checkout || project.fullPath;
      if (pathKey(checkout) !== pathKey(project.fullPath)) continue;
      if (
        isPathWithin(checkout, directory.path)
        || (worktree?.root && isPathWithin(worktree.root, directory.path))
      ) {
        if (project.repository || worktree) add(directory.nodeId, project.fullPath);
      }
    }
  }
  if (current) add(current.nodeId, current.path);
  return [...roots.values()];
}

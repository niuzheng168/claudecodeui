import { pathKey } from '@/modules/workbench-shell/model/workbenchModel';
import type { WorkbenchProject } from '@/modules/workbench-shell/store';

type Directory = { nodeId: string; path: string };

export function isSameDirectory(left: Directory, right: Directory): boolean {
  return left.nodeId === right.nodeId && pathKey(left.path) === pathKey(right.path);
}

/** Projects that list exactly this directory (a directory may serve several). Used by the project dialogs. */
export function projectsWithDirectory(
  projectsById: Readonly<Record<string, WorkbenchProject>>,
  directory: Directory,
  exceptId: string | null = null,
): WorkbenchProject[] {
  return Object.values(projectsById)
    .filter((project) => project.id !== exceptId && project.directories.some((item) => isSameDirectory(item, directory)));
}

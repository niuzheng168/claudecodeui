import { pathKey } from '@/modules/workbench-shell/model/workbenchModel';

/** Explicit directories and background associations have separate Portal limits. */
const MAX_DIRECTORIES = 64;
const MAX_WORKTREES = 1024;

export type ProjectDirectoryInput = {
  nodeId: string;
  path: string;
  worktrees?: string[];
  [key: string]: unknown;
};

/** Only explicitly added directories are list entries; worktrees are hidden metadata. */
export function projectDirectoryBody(
  directories: readonly ProjectDirectoryInput[],
): Array<{ nodeId: string; path: string; worktrees?: string[] }> {
  return directories.map(({ nodeId, path, worktrees }) => ({
    nodeId,
    path,
    ...(Array.isArray(worktrees) ? { worktrees: [...worktrees] } : {}),
  }));
}

/** Merge explicit entries, refreshing associations without changing their order or spelling. */
export function mergeProjectDirectories<T extends ProjectDirectoryInput>(
  current: readonly T[],
  additions: readonly T[],
): T[] {
  const directories = new Map<string, T>();
  for (const directory of [...current, ...additions]) {
    const key = `${directory.nodeId}\n${pathKey(directory.path)}`;
    const previous = directories.get(key);
    if (!previous) directories.set(key, directory);
    else if (Array.isArray(directory.worktrees)) {
      directories.set(key, { ...previous, worktrees: directory.worktrees });
    }
  }
  if (directories.size > MAX_DIRECTORIES) {
    throw new Error(`一个项目最多 ${MAX_DIRECTORIES} 个目录，请减少目录后重试`);
  }
  return [...directories.values()];
}

/**
 * Associate worktrees only on an explicit add, never a save/refresh/removal.
 * Old/offline nodes must not stop users adding an ordinary directory.
 */
export async function discoverDirectoryAddition<T extends ProjectDirectoryInput>(
  directory: T,
  readPaths: (directory: T) => Promise<unknown>,
): Promise<{ directories: T[]; warning: string }> {
  let paths: unknown;
  try {
    paths = await readPaths(directory);
    if (!Array.isArray(paths)) throw new Error('节点返回的目录列表无效');
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    return {
      directories: [directory],
      warning: `未能自动发现 worktree（${message || '节点不可用'}）；仅添加所选目录。`,
    };
  }
  const worktrees = new Map<string, string>();
  const selectedKey = pathKey(directory.path);
  for (const path of paths.filter(
    (value): value is string =>
      typeof value === 'string'
      && value === value.trim()
      && value.length <= 1024
      && !/[\u0000-\u001f\u007f]/.test(value)
      && /^(?:\/|[A-Za-z]:[\\/]|\\\\[^\\])/.test(value),
  )) {
    const key = pathKey(path);
    if (key !== selectedKey && !worktrees.has(key)) worktrees.set(key, path);
  }
  if (worktrees.size > MAX_WORKTREES) {
    throw new Error(`一个目录最多关联 ${MAX_WORKTREES} 个 worktree`);
  }
  return { directories: [{ ...directory, worktrees: [...worktrees.values()] }], warning: '' };
}

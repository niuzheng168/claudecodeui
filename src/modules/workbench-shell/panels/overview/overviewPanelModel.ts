import type { WorkbenchProject, WorkbenchSessionActivity } from '@/modules/workbench-shell/store';

export type OverviewFilter = 'pending' | 'running' | 'all';
export type OverviewGroupBy = 'project' | 'state';

const GROUP_BY_KEY = 'codey.workbench.overviewGroupBy.v1';

/** How the user last had 全部 grouped in this browser. */
export function readGroupBy(): OverviewGroupBy {
  try {
    return window.localStorage.getItem(GROUP_BY_KEY) === 'state' ? 'state' : 'project';
  } catch {
    return 'project';
  }
}

export function storeGroupBy(groupBy: OverviewGroupBy): void {
  try {
    window.localStorage.setItem(GROUP_BY_KEY, groupBy);
  } catch {
    // Private browsing may refuse storage; the choice still holds for this visit.
  }
}

export function overviewProjectName(
  projectsById: Readonly<Record<string, WorkbenchProject>>,
  projectId: string | null | undefined,
): string {
  return projectId ? (projectsById[projectId]?.name ?? '已删除的项目') : '未归入项目';
}

/** The projects that have sessions with theirs: in the sidebar's order, then those it does not list, then no project. */
export function entriesByProject(
  entries: readonly WorkbenchSessionActivity[],
  projectIds: readonly string[],
): Array<{ projectId: string | null; entries: WorkbenchSessionActivity[] }> {
  const byProject = new Map<string | null, WorkbenchSessionActivity[]>();
  for (const entry of entries) {
    const projectId = entry.projectId ?? null;
    const own = byProject.get(projectId);
    if (own) own.push(entry);
    else byProject.set(projectId, [entry]);
  }
  const listed = new Set(projectIds);
  const ids = [
    ...projectIds,
    ...[...byProject.keys()].filter((id) => id !== null && !listed.has(id)),
    null,
  ];
  return ids.flatMap((projectId) => {
    const own = byProject.get(projectId);
    return own ? [{ projectId, entries: own }] : [];
  });
}

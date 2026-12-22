import { useMemo } from 'react';

import { unwatchedActivity } from '@/modules/workbench-shell/model/overviewModel';
import { useWorkbenchKey } from '@/modules/workbench-shell/store';

const SKIP_NONE: ReadonlySet<string> = new Set();

/**
 * A project's (`null`: no project's) sessions under 取消关注 with their groups, latest activity
 * first, and how many more are archived; without the keys in `skip`. Used by `UnwatchedList`
 * and by the pages around it, for the count in their heading.
 */
export function useUnwatchedSessions(projectId: string | null, skip: ReadonlySet<string> = SKIP_NONE) {
  const overview = useWorkbenchKey('overview');
  const viewing = useWorkbenchKey('viewingKey');
  return useMemo(() => {
    const own = (overview?.unwatched ?? []).filter((entry) => (entry.projectId ?? null) === projectId && !skip.has(entry.key));
    const listed = unwatchedActivity(own.filter((entry) => !entry.archived), { viewing });
    return { listed, archived: own.length - listed.length };
  }, [overview, projectId, skip, viewing]);
}

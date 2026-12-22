import { groupActivity } from '@/modules/workbench-shell/model/overviewModel';
import type { OverviewGroupId } from '@/modules/workbench-shell/model/overviewModel';
import {
  OverviewEmpty,
  OverviewFold,
  OverviewSection,
  ReadAllButton,
} from '@/modules/workbench-shell/panels/overview/OverviewParts';
import { OverviewSessionRow } from '@/modules/workbench-shell/panels/overview/OverviewSessionRow';
import { entriesByProject, overviewProjectName } from '@/modules/workbench-shell/panels/overview/overviewPanelModel';
import { useKeptState } from '@/modules/workbench-shell/panels/project/projectTabHelpers';
import { useWorkbenchKey } from '@/modules/workbench-shell/store';
import type { WorkbenchSessionActivity } from '@/modules/workbench-shell/store';

type OverviewByProjectProps = {
  entries: readonly WorkbenchSessionActivity[];
  now: number;
  onOpenProject: (projectId: string | null) => void;
};

/** Every session under its project, in the sidebar's order. Used by the overview's 全部. */
export function OverviewByProject({ entries, now, onOpenProject }: OverviewByProjectProps) {
  const projectIds = useWorkbenchKey('projectIds');
  const projectsById = useWorkbenchKey('projectsById');
  const viewing = useWorkbenchKey('viewingKey');
  // Projects whose idle sessions are unfolded; they stay so while the user goes in and out of sessions.
  const [expanded, setExpanded] = useKeptState<readonly string[]>('overview-expanded', () => []);
  const projects = entriesByProject(entries, projectIds);
  if (!projects.length) return <OverviewEmpty>最近没有会话活动</OverviewEmpty>;

  return projects.map(({ projectId, entries: own }) => {
    const id = projectId ?? 'none';
    const groups = groupActivity(own, { viewing });
    const rows = (...listed: OverviewGroupId[]) => listed.flatMap((group) => groups[group].map((entry) => (
      <OverviewSessionRow key={entry.key} entry={entry} group={group} now={now} />
    )));
    const busy = rows('waiting', 'unread', 'running', 'background');
    return (
      <OverviewSection
        key={id}
        title={overviewProjectName(projectsById, projectId)}
        count={own.length}
        onOpen={() => onOpenProject(projectId)}
        action={<ReadAllButton unread={groups.unread} />}
      >
        {busy.length > 0 && <div className="wb-hairline-list">{busy}</div>}
        {groups.idle.length > 0 && (
          <OverviewFold
            label="空闲"
            count={groups.idle.length}
            expanded={expanded.includes(id)}
            onToggle={() => setExpanded((open) => (open.includes(id) ? open.filter((item) => item !== id) : [...open, id]))}
          >
            {rows('idle')}
          </OverviewFold>
        )}
      </OverviewSection>
    );
  });
}

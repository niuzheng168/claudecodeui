import { OverviewSessionRow } from '@/modules/workbench-shell/panels/overview/OverviewSessionRow';
import { useUnwatchedSessions } from '@/modules/workbench-shell/panels/overview/useUnwatchedSessions';
import { useNowMs } from '@/modules/workbench-shell/panels/project/projectPanelUtils';

import '@/styles/workbench-overview.css';

type UnwatchedListProps = {
  projectId: string | null;
  /** Sessions (keys) the page has another line for. */
  skip?: ReadonlySet<string>;
};

/** The sessions the user keeps but does not watch, without a heading. Used by a project's page and 未归入项目. */
export function UnwatchedList({ projectId, skip }: UnwatchedListProps) {
  const now = useNowMs();
  const { listed, archived } = useUnwatchedSessions(projectId, skip);
  if (!listed.length && !archived) return null;
  return (
    <>
      {listed.length > 0 && (
        <div className="wb-hairline-list">
          {listed.map(([entry, group]) => (
            <OverviewSessionRow key={entry.key} entry={entry} group={group} now={now} isUnwatched />
          ))}
        </div>
      )}
      {archived > 0 && <p className="wb-ov-hint">{`其中 ${archived} 个会话已归档，没有列出。`}</p>}
    </>
  );
}

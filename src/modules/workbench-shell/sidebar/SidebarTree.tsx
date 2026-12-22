import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Plus } from 'lucide-react';

import { useWorkbenchActions } from '@/modules/workbench-shell/actions';
import { mySharedSessions, sharedSessions } from '@/modules/workbench-shell/model/sharedModel';
import { MachineSection } from '@/modules/workbench-shell/sidebar/MachineSection';
import { PinnedSection } from '@/modules/workbench-shell/sidebar/PinnedSection';
import { ProjectSection } from '@/modules/workbench-shell/sidebar/ProjectSection';
import { SessionTreeRow } from '@/modules/workbench-shell/sidebar/SessionRow';
import { MySharedSection, SharedSection } from '@/modules/workbench-shell/sidebar/SharedSections';
import { SidebarContext } from '@/modules/workbench-shell/sidebar/SidebarContext';
import {
  PROJECTS_SECTION,
  RECENT_LIST,
  UNGROUPED_SECTION,
  isSameView,
  readProjectAttention,
  readSidebarLists,
} from '@/modules/workbench-shell/sidebar/sidebarModel';
import type { SidebarLists, SidebarView } from '@/modules/workbench-shell/sidebar/sidebarModel';
import { SidebarSection } from '@/modules/workbench-shell/sidebar/SidebarParts';
import { setSidebarView, useSidebarUiStore } from '@/modules/workbench-shell/sidebar/sidebarUi';
import { useSidebarDrag } from '@/modules/workbench-shell/sidebar/useSidebarDrag';
import { useWorkbenchFields, useWorkbenchKey } from '@/modules/workbench-shell/store';

const CLOCK_MS = 60_000;
const DRAG_QUERY = '(hover: hover) and (pointer: fine)';

function subscribePointer(listener: () => void): () => void {
  const query = window.matchMedia?.(DRAG_QUERY);
  query?.addEventListener?.('change', listener);
  return () => query?.removeEventListener?.('change', listener);
}

function hasFinePointer(): boolean {
  return Boolean(window.matchMedia?.(DRAG_QUERY)?.matches);
}

/** What the lists are made of. While a row is dragged they stay as they were when it was picked up. */
function useSidebarLists(query: string, view: SidebarView, isHeld: boolean): SidebarLists {
  const sessionsByKey = useWorkbenchKey('sessionsByKey');
  const repositories = useWorkbenchKey('repositories');
  const projectIds = useWorkbenchKey('projectIds');
  const projectsById = useWorkbenchKey('projectsById');
  const nodeIds = useWorkbenchKey('nodeIds');
  const nodesById = useWorkbenchKey('nodesById');
  const pinnedKeys = useWorkbenchKey('pinnedKeys');
  const pinStates = useWorkbenchKey('pinStates');
  const orders = useWorkbenchKey('orders');
  const lists = useMemo(
    () => readSidebarLists(
      { sessionsByKey, repositories, projectIds, projectsById, nodeIds, nodesById, pinnedKeys, pinStates, orders },
      { query, view },
    ),
    [nodeIds, nodesById, orders, pinStates, pinnedKeys, projectIds, projectsById, query, repositories, sessionsByKey, view],
  );
  // The lists as the current drag found them, null while nothing is dragged.
  const [held, setHeld] = useState<SidebarLists | null>(null);
  if (isHeld && !held) setHeld(lists);
  if (!isHeld && held) setHeld(null);
  return (isHeld && held) || lists;
}

function MachinesBanner() {
  const actions = useWorkbenchActions();
  const ui = useSidebarUiStore();
  const hasSettings = useWorkbenchKey('activitySupported') !== false;
  return (
    <div className="wb-machines-banner">
      <span className="wb-machines-banner-title">按机器浏览</span>
      <span className="wb-sb-banner-actions">
        {hasSettings && (
          <button type="button" className="wb-machines-banner-btn" onClick={() => actions.openOverview('settings')}>管理</button>
        )}
        <button type="button" className="wb-machines-banner-btn" onClick={() => setSidebarView(ui, 'projects')}>← 项目</button>
      </span>
    </div>
  );
}

type SidebarTreeProps = {
  /** The search, trimmed and in lower case. */
  query: string;
  view: SidebarView;
  /** The minute shown times are read at; the clock when left out. */
  now?: number;
};

/** Used by `WorkbenchSidebar` for everything between the search and the footer: 置顶, 最近会话, what is shared, projects and machines. */
export function SidebarTree({ query, view, now }: SidebarTreeProps) {
  const actions = useWorkbenchActions();
  const nodesLoaded = useWorkbenchKey('nodesLoaded');
  const nodesError = useWorkbenchKey('nodesError');
  const hasMachines = useWorkbenchFields(['nodeIds'], (state) => state.nodeIds.length > 0);
  const projectsSupported = useWorkbenchKey('projectsSupported');
  const projectsError = useWorkbenchKey('projectsError');
  const sharedWithMe = useWorkbenchKey('sharedWithMe');
  const sharedByMe = useWorkbenchKey('sharedByMe');
  const attention = useWorkbenchFields(['overview', 'viewingKey'], readProjectAttention, isSameView);
  // Read once a minute, so "6m" on the rows moves on without anything else changing.
  const [clock, setClock] = useState(() => Date.now());
  // Set between a drag's start and its end.
  const [isDragging, setIsDragging] = useState(false);

  useEffect(() => {
    const timer = window.setInterval(() => setClock(Date.now()), CLOCK_MS);
    return () => window.clearInterval(timer);
  }, []);

  const finePointer = useSyncExternalStore(subscribePointer, hasFinePointer, () => false);
  const canDrag = finePointer && Boolean(projectsSupported);
  const context = useMemo(() => ({ query, now: now ?? clock, canDrag }), [canDrag, clock, now, query]);

  const treeRef = useRef<HTMLElement>(null);
  const drag = useSidebarDrag(setIsDragging);
  const lists = useSidebarLists(query, view, isDragging);
  const shared = useMemo(() => sharedSessions(sharedWithMe, query), [query, sharedWithMe]);
  const mine = useMemo(() => mySharedSessions(sharedByMe, query), [query, sharedByMe]);

  // Another view starts at its top.
  useEffect(() => {
    if (treeRef.current) treeRef.current.scrollTop = 0;
  }, [view]);

  const renderLists = () => {
    if (!nodesLoaded) return <p className="wb-sb-hint">正在读取机器列表…</p>;
    if (nodesError) return <p className="wb-sb-hint is-error">{`机器列表读取失败：${nodesError}`}</p>;
    if (!hasMachines) return <p className="wb-sb-hint">当前账号还没有可用的 Workspace 机器。</p>;
    const isEmptySearch = Boolean(query)
      && !lists.pinned && !shared.length && !mine.length && !lists.projects.length && !lists.machines.length;
    return (
      <>
        {view === 'machines' && projectsSupported !== false && <MachinesBanner />}
        {lists.pinned && <PinnedSection view={lists.pinned} />}
        {lists.recent.length > 0 && (
          <SidebarSection list={RECENT_LIST} title="最近会话">
            <div className="wb-sb-body">
              {lists.recent.map((tree) => (
                <SessionTreeRow key={tree.key} tree={tree} list={RECENT_LIST} showMachine showDirectory />
              ))}
            </div>
          </SidebarSection>
        )}
        {shared.length > 0 && <SharedSection grants={shared} />}
        {mine.length > 0 && <MySharedSection entries={mine} />}
        {view === 'projects' && (
          <>
            <SidebarSection
              list={PROJECTS_SECTION}
              title="项目"
              action={(
                <button
                  type="button"
                  className="wb-icon-button wb-sb-action"
                  title="新建项目"
                  aria-label="新建项目"
                  onClick={() => actions.openDialog({ kind: 'project', projectId: null })}
                >
                  <Plus className="h-4 w-4" aria-hidden />
                </button>
              )}
            >
              {projectsError && <p className="wb-sb-hint is-error">{`项目读取失败：${projectsError}`}</p>}
              {!lists.projects.length && !projectsError && !query && (
                <p className="wb-sb-hint">
                  还没有项目。项目里放的是会话；给项目加上目录，目录里还不属于任何项目的会话会自动归入。
                </p>
              )}
              {lists.projects.map((project) => (
                <ProjectSection key={project.id} view={project} attention={attention[project.id]} />
              ))}
            </SidebarSection>
            {(!query || lists.machines.length > 0) && (
              <SidebarSection list={UNGROUPED_SECTION} title="未归类" drop={UNGROUPED_SECTION}>
                {lists.machines.map((machine) => (
                  <MachineSection key={machine.nodeId} view={machine} emptyText="这台机器上的会话都已归入项目" />
                ))}
              </SidebarSection>
            )}
          </>
        )}
        {view === 'machines' && lists.machines.map((machine) => (
          <MachineSection key={machine.nodeId} view={machine} emptyText="这台机器上还没有项目" showProject />
        ))}
        {isEmptySearch && (
          <p className="wb-sb-hint is-search-empty" role="status">
            {view === 'projects'
              ? '没有匹配的项目、机器、目录或会话。试试更短的关键词，或清除搜索。'
              : '没有匹配的机器、目录或会话'}
          </p>
        )}
      </>
    );
  };

  return (
    <SidebarContext.Provider value={context}>
      <nav ref={treeRef} className="wb-tree wb-sb-tree" aria-label={view === 'projects' ? '项目和会话' : '机器和会话'} {...drag}>
        {renderLists()}
      </nav>
    </SidebarContext.Provider>
  );
}

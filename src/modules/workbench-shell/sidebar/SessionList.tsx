import { Plus } from 'lucide-react';

import { useWorkbenchActions } from '@/modules/workbench-shell/actions';
import { SelectionBar } from '@/modules/workbench-shell/sidebar/SelectionBar';
import { SessionTreeRow } from '@/modules/workbench-shell/sidebar/SessionRow';
import type { SessionRowOptions } from '@/modules/workbench-shell/sidebar/SessionRow';
import { useSidebarContext } from '@/modules/workbench-shell/sidebar/SidebarContext';
import type { ListSource, SidebarTree } from '@/modules/workbench-shell/sidebar/sidebarModel';
import { SelectToggle } from '@/modules/workbench-shell/sidebar/SidebarParts';
import { useShownKeys } from '@/modules/workbench-shell/sidebar/sidebarRows';
import {
  growList,
  listLimit,
  toggleSelection,
  useIsSelecting,
  useSidebarUi,
  useSidebarUiStore,
} from '@/modules/workbench-shell/sidebar/sidebarUi';

type SessionListProps = Omit<SessionRowOptions, 'isSelecting'> & {
  trees: readonly SidebarTree[];
  /** The directories "more" reads further. */
  sources: readonly ListSource[];
};

/** Used by projects and repositories: the first sessions of a list, "more" of them, and its selection bar while ticking. */
export function SessionList({ list, trees, sources, ...options }: SessionListProps) {
  const actions = useWorkbenchActions();
  const ui = useSidebarUiStore();
  const { query } = useSidebarContext();
  const limit = useSidebarUi('limits', ({ limits }) => listLimit(limits, list));
  const isSelecting = useIsSelecting(list);
  const shown = query ? trees : trees.slice(0, limit);
  const shownKeys = useShownKeys(shown);
  const canGrow = !query && (trees.length > shown.length || sources.some((source) => source.hasMore));
  const isReading = sources.some((source) => source.loadingMore);
  const failed = sources.find((source) => source.moreError);

  const showMore = () => {
    if (trees.length < growList(ui, list)) void actions.loadMore(sources.filter((source) => source.hasMore));
  };

  return (
    <>
      {isSelecting && <SelectionBar list={list} shownKeys={shownKeys} canGrow={canGrow} />}
      {shown.map((tree) => <SessionTreeRow key={tree.key} tree={tree} list={list} isSelecting={isSelecting} {...options} />)}
      {canGrow && (
        <button type="button" className="wb-sb-more" disabled={isReading} onClick={showMore}>
          {isReading ? '正在读取…' : '更多会话'}
        </button>
      )}
      {failed && <p className="wb-sb-hint is-error">{`读取失败：${failed.moreError}`}</p>}
    </>
  );
}

type ListToolbarProps = {
  list: string;
  title: string;
  hasSessions: boolean;
  onNewSession: () => void;
};

/** Used by projects and repositories as the first row of their list: a new session, and ticking the ones there are. */
export function ListToolbar({ list, title, hasSessions, onNewSession }: ListToolbarProps) {
  const actions = useWorkbenchActions();
  const ui = useSidebarUiStore();
  const isSelecting = useIsSelecting(list);
  return (
    <div className="wb-sb-toolbar">
      <button type="button" className="wb-sb-new-session" title={title} onClick={onNewSession}>
        <Plus className="h-3.5 w-3.5" aria-hidden />
        <span>新建会话</span>
      </button>
      {(hasSessions || isSelecting) && (
        <SelectToggle label="选择会话" isPressed={isSelecting} onClick={() => toggleSelection(ui, actions, list)} />
      )}
    </div>
  );
}

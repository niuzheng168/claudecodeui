import { useWorkbenchActions } from '@/modules/workbench-shell/actions';
import { PINNED_LIST } from '@/modules/workbench-shell/sidebar/sidebarModel';
import type { SidebarSelection } from '@/modules/workbench-shell/sidebar/sidebarUi';
import { tickAgain, toggleSelection, useSidebarUi, useSidebarUiStore } from '@/modules/workbench-shell/sidebar/sidebarUi';
import { useWorkbenchKey } from '@/modules/workbench-shell/store';
import { cn } from '@/shared/utils';

type SelectionBarProps = {
  list: string;
  /** The sessions whose rows are on screen: only these can be ticked and acted on. */
  shownKeys: readonly string[];
  /** There are sessions of the list that are not shown yet. */
  canGrow: boolean;
};

/** Used by the sidebar's lists while their sessions are being ticked: tick everything shown, leave, and the bulk actions. */
export function SelectionBar({ list, shownKeys, canGrow }: SelectionBarProps) {
  const actions = useWorkbenchActions();
  const ui = useSidebarUiStore();
  const selection = useSidebarUi('selection', (state) => state.selection);
  const isFilingSupported = useWorkbenchKey('projectsSupported');
  const ticked = shownKeys.filter((key) => selection?.keys.has(key));
  const isAll = shownKeys.length > 0 && ticked.length === shownKeys.length;

  /** Leaves the ticking, unless another one was started meanwhile. */
  const leave = (current: SidebarSelection | null) => {
    if (ui.getState().selection === current) ui.setState({ selection: null });
  };
  const pin = () => {
    leave(selection);
    void (list === PINNED_LIST ? actions.unpinSessions(ticked) : actions.pinSessions(ticked));
  };
  const archive = async (withoutMemory: boolean) => {
    leave(selection);
    tickAgain(ui, list, await actions.archiveSessions(ticked, withoutMemory ? { withoutMemory } : undefined));
  };
  const askDelete = () => actions.openDialog({
    kind: 'delete',
    keys: ticked,
    onDone: (left) => {
      leave(selection);
      tickAgain(ui, list, left);
    },
  });

  const button = (label: string, onClick: () => void, className = '') => (
    <button type="button" className={cn('wb-batch-btn', className)} disabled={!ticked.length} onClick={onClick}>{label}</button>
  );

  return (
    <div className="wb-sb-selection" role="group" aria-label="批量操作">
      <div className="wb-sb-selection-line">
        <button
          type="button"
          className="wb-link-button"
          onClick={() => ui.setState({ selection: { list, keys: new Set(isAll ? [] : shownKeys) } })}
        >
          {isAll ? '清除选择' : canGrow ? '全选已显示' : '全选'}
        </button>
        <span className="wb-sb-selection-count" role="status">已选 {ticked.length} 个</span>
        <button type="button" className="wb-link-button" onClick={() => toggleSelection(ui, actions, list)}>取消</button>
      </div>
      <div className="wb-sb-selection-actions">
        {isFilingSupported && button(list === PINNED_LIST ? '取消置顶' : '置顶', pin)}
        {isFilingSupported && button('移到项目…', () =>
          actions.openDialog({ kind: 'move', keys: ticked, onMoved: () => leave(selection) }))}
        {button('归档', () => void archive(false))}
        {button('归档但不记忆', () => void archive(true))}
        {button('永久删除…', askDelete, 'is-danger')}
      </div>
    </div>
  );
}

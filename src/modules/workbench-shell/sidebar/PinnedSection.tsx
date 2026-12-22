import { memo } from 'react';

import { useWorkbenchActions } from '@/modules/workbench-shell/actions';
import { useWorkbenchMenus } from '@/modules/workbench-shell/menus';
import { SelectionBar } from '@/modules/workbench-shell/sidebar/SelectionBar';
import { SessionIcon, SessionTreeRow } from '@/modules/workbench-shell/sidebar/SessionRow';
import { useSidebarContext } from '@/modules/workbench-shell/sidebar/SidebarContext';
import { PINNED_LIST, isSameView } from '@/modules/workbench-shell/sidebar/sidebarModel';
import type { PinnedEntry, PinnedView } from '@/modules/workbench-shell/sidebar/sidebarModel';
import { MenuButton, SelectToggle, SidebarSection } from '@/modules/workbench-shell/sidebar/SidebarParts';
import { menuButtonOf, useShownKeys } from '@/modules/workbench-shell/sidebar/sidebarRows';
import { toggleSelection, useIsSelecting, useSidebarUiStore } from '@/modules/workbench-shell/sidebar/sidebarUi';

/** A pinned session that cannot be shown. Rows dropped on it land next to it; its menu unpins it. */
function MissingPin({ entry }: { entry: Extract<PinnedEntry, { missing: string }> }) {
  const menus = useWorkbenchMenus();
  const { key, missing, where, detail } = entry;
  return (
    <div
      className="wb-session-row is-missing"
      data-drag-kind="session"
      data-drag-list={PINNED_LIST}
      data-drag-id={key}
      onContextMenu={(event) => {
        event.preventDefault();
        menus.openSessionMenu(key, {
          anchor: menuButtonOf(event.currentTarget),
          point: { x: event.clientX, y: event.clientY },
        });
      }}
    >
      <span className="wb-session" title={[missing, where, detail].filter(Boolean).join('\n')}>
        <SessionIcon provider="" />
        <span className="wb-session-text">
          <span className="wb-session-title">{missing}</span>
          <span className="wb-session-meta"><span className="wb-sb-meta-text">{where}</span></span>
        </span>
      </span>
      <MenuButton
        label={`${missing}：会话操作`}
        title="会话操作"
        onClick={(anchor) => menus.openSessionMenu(key, { anchor })}
      />
    </div>
  );
}

/** Used by the sidebar's tree for 置顶: the pinned sessions, each with those under it, in the order they were dragged into. */
export const PinnedSection = memo(function PinnedSection({ view }: { view: PinnedView }) {
  const actions = useWorkbenchActions();
  const ui = useSidebarUiStore();
  const { query } = useSidebarContext();
  const isSelecting = useIsSelecting(PINNED_LIST);
  const trees = view.entries.flatMap((entry) => (entry.tree ? [entry.tree] : []));
  const shownKeys = useShownKeys(trees);
  return (
    <SidebarSection
      list={PINNED_LIST}
      title="置顶"
      drop={PINNED_LIST}
      action={((trees.length > 0 && !query) || isSelecting) && (
        <SelectToggle label="选择置顶的会话" isPressed={isSelecting} onClick={() => toggleSelection(ui, actions, PINNED_LIST)} />
      )}
    >
      <div className="wb-sb-body">
        {isSelecting && <SelectionBar list={PINNED_LIST} shownKeys={shownKeys} canGrow={false} />}
        {view.entries.map((entry) => (entry.tree ? (
          <SessionTreeRow
            key={entry.key}
            tree={entry.tree}
            dragAs={entry.key}
            list={PINNED_LIST}
            showMachine
            showDirectory
            isSelecting={isSelecting}
          />
        ) : <MissingPin key={entry.key} entry={entry} />))}
        {view.notes.map((note) => <p key={note} className="wb-sb-hint">{note}</p>)}
      </div>
    </SidebarSection>
  );
}, isSameView);

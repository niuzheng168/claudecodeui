import { memo } from 'react';
import type { ReactNode } from 'react';
import { Square, SquareCheckBig } from 'lucide-react';

import { useWorkbenchActions } from '@/modules/workbench-shell/actions';
import { useWorkbenchMenus } from '@/modules/workbench-shell/menus';
import { compactTime } from '@/modules/workbench-shell/model/overviewModel';
import { sessionAddress } from '@/modules/workbench-shell/model/sharedModel';
import { splitSessionKey } from '@/modules/workbench-shell/model/workbenchModel';
import { serializeWorkbenchRoute } from '@/modules/workbench-shell/routing/routeUrl';
import {
  PINNED_LIST,
  RECENT_LIST,
  getSessionDisplayTitle,
  isSameView,
  providerLabel,
  sessionStatus,
  statusAriaLabel,
} from '@/modules/workbench-shell/sidebar/sidebarModel';
import type { SessionStatus, SidebarTree } from '@/modules/workbench-shell/sidebar/sidebarModel';
import { childrenKey, useIsFolded, useSidebarContext } from '@/modules/workbench-shell/sidebar/SidebarContext';
import { Caret, MenuButton } from '@/modules/workbench-shell/sidebar/SidebarParts';
import { menuButtonOf, useDragRow } from '@/modules/workbench-shell/sidebar/sidebarRows';
import { toggleTicked, useSidebarUi, useSidebarUiStore } from '@/modules/workbench-shell/sidebar/sidebarUi';
import { useWorkbenchEntry, useWorkbenchEntrySelector, useWorkbenchFields } from '@/modules/workbench-shell/store';
import { LLMProviderLogo } from '@/shared/ui';
import { cn } from '@/shared/utils';

const MAX_CHILD_INDENT_DEPTH = 3;

/** Used by the sidebar's session rows: the provider's mark over a short bar for what the session is doing. */
export function SessionIcon({ provider, status }: { provider: string; status?: SessionStatus }) {
  return (
    <span className="wb-session-icon" data-state={status?.state || 'idle'}>
      <LLMProviderLogo provider={provider || 'unknown'} className="wb-provider h-4 w-4" />
      {status?.state && (
        <span
          className={`wb-state-bar is-${status.state}`}
          role="img"
          aria-label={statusAriaLabel(status.state)}
          title={status.detail}
        />
      )}
    </span>
  );
}

export type SessionRowOptions = {
  /** The list it is in. */
  list: string;
  showMachine?: boolean;
  showDirectory?: boolean;
  /** Names the project it belongs to. */
  showProject?: boolean;
  /** Its list is being ticked: rows are checkboxes, without a menu or dragging. */
  isSelecting?: boolean;
};

type SessionRowProps = SessionRowOptions & {
  sessionKey: string;
  /** Its key in the list, for dragging. */
  dragId: string;
  childToggle: ReactNode;
};

/** One session. It reads its own session and activity, so only its own news renders it again. */
function SessionRow({
  sessionKey,
  dragId,
  list,
  showMachine,
  showDirectory,
  showProject,
  isSelecting,
  childToggle,
}: SessionRowProps) {
  const actions = useWorkbenchActions();
  const menus = useWorkbenchMenus();
  const ui = useSidebarUiStore();
  const { now } = useSidebarContext();
  const { nodeId, sessionId } = splitSessionKey(sessionKey);
  const session = useWorkbenchEntry('sessionsByKey', sessionKey);
  const activity = useWorkbenchEntry('activityByKey', sessionKey);
  const machine = useWorkbenchEntrySelector('nodesById', nodeId, (node) => node?.name ?? nodeId);
  const project = useWorkbenchEntrySelector('projectsById', session?.projectId ?? '', (entry) => entry?.name ?? '');
  const isViewing = useWorkbenchFields(['viewingKey'], (state) => state.viewingKey === sessionKey);
  const isActive = useWorkbenchFields(['activeRoute'], ({ activeRoute }) =>
    activeRoute.kind === 'session' && activeRoute.nodeId === nodeId && activeRoute.sessionId === sessionId);
  const waiting = useWorkbenchFields(['inbox'], ({ inbox }) =>
    inbox.filter((message) => message.to?.address === sessionAddress(nodeId, sessionId)).length);
  const isTicked = useSidebarUi('selection', ({ selection }) => Boolean(isSelecting && selection?.keys.has(sessionKey)));
  const drag = useDragRow({ kind: 'session', list, id: dragId });

  const title = getSessionDisplayTitle(session);
  const provider = session?.provider ?? '';
  const status = sessionStatus(activity, isViewing);
  const time = compactTime(session?.time ?? 0, now);
  const pinnedProject = list === PINNED_LIST ? project : '';
  const busy = status.state === 'running' ? '运行中' : status.state === 'background' ? '后台' : '';
  const rightMeta = pinnedProject || busy || time;
  const place = [showMachine ? machine : '', showDirectory ? session?.repositoryName : ''].filter(Boolean);
  // A line of its own only for where it runs; there it also says when, if the right end says something else.
  const meta = place.length && rightMeta !== time ? [...place, time].filter(Boolean) : place;
  const chip = showProject ? project : '';
  const tooltip = [
    title,
    [providerLabel(provider), machine, session?.path].filter(Boolean).join(' · '),
    status.detail,
  ].filter(Boolean).join('\n');

  const content = (
    <>
      <SessionIcon provider={provider} status={status} />
      <span className="wb-session-text">
        <span className="wb-session-head">
          <span className="wb-session-title">{title}</span>
          {waiting > 0 && (
            <span className="wb-sb-inbox-dot" title={`${waiting} 条其他用户的消息等待你确认`}>{waiting}</span>
          )}
          {rightMeta && (
            <span className={cn('wb-session-time', pinnedProject && 'is-project')} aria-hidden="true">{rightMeta}</span>
          )}
        </span>
        {(meta.length > 0 || chip) && (
          <span className="wb-session-meta">
            {meta.length > 0 && <span className="wb-sb-meta-text">{meta.join(' · ')}</span>}
            {chip && <span className="wb-chip">{chip}</span>}
          </span>
        )}
      </span>
    </>
  );

  if (isSelecting) {
    return (
      <div className={cn('wb-session-row', isTicked && 'is-selected')} data-session-key={sessionKey}>
        <button
          type="button"
          className="wb-session"
          role="checkbox"
          aria-checked={isTicked}
          title={tooltip}
          onClick={() => toggleTicked(ui, sessionKey)}
        >
          {isTicked
            ? <SquareCheckBig className="wb-sb-check is-ticked" aria-hidden />
            : <Square className="wb-sb-check" aria-hidden />}
          {content}
        </button>
        {childToggle}
      </div>
    );
  }

  const open = (inNewTab: boolean) => {
    if (inNewTab) window.open(serializeWorkbenchRoute({ kind: 'session', nodeId, sessionId }), '_blank', 'noopener');
    else actions.openSession(nodeId, sessionId);
  };

  return (
    <div
      className={cn('wb-session-row', isActive && 'is-active')}
      data-session-key={sessionKey}
      {...drag}
      onContextMenu={(event) => {
        event.preventDefault();
        menus.openSessionMenu(sessionKey, {
          anchor: menuButtonOf(event.currentTarget),
          point: { x: event.clientX, y: event.clientY },
        });
      }}
    >
      <button
        type="button"
        className="wb-session"
        title={tooltip}
        aria-current={isActive ? 'true' : undefined}
        onClick={(event) => open(event.ctrlKey || event.metaKey)}
      >
        {content}
      </button>
      {childToggle}
      <MenuButton
        label={`${title}：会话操作`}
        title="会话操作"
        onClick={(anchor) => menus.openSessionMenu(sessionKey, { anchor })}
      />
    </div>
  );
}

type SessionTreeRowProps = SessionRowOptions & {
  tree: SidebarTree;
  /** In 置顶 every row of a tree drags as its pin: the tree moves together. */
  dragAs?: string;
};

/** Used by every list of the sidebar: a session with the ones under it, folded or not. */
export const SessionTreeRow = memo(function SessionTreeRow({ tree, dragAs, ...options }: SessionTreeRowProps) {
  const actions = useWorkbenchActions();
  const list = childrenKey(tree.key);
  const folded = useIsFolded(list);
  const title = useWorkbenchEntrySelector('sessionsByKey', tree.key, getSessionDisplayTitle);
  const { sessionId } = splitSessionKey(tree.key);
  // A repository's list orders its sessions by their own IDs, every other list by their keys.
  const dragId = dragAs ?? (options.list.startsWith('g:') || options.list === RECENT_LIST ? sessionId : tree.key);
  if (!tree.children.length) {
    return <SessionRow {...options} sessionKey={tree.key} dragId={dragId} childToggle={null} />;
  }
  const toggleTitle = folded ? `展开 ${tree.below} 个子会话` : '折叠子会话';
  return (
    <div className="wb-sb-branch">
      <SessionRow
        {...options}
        sessionKey={tree.key}
        dragId={dragId}
        childToggle={(
          <button
            type="button"
            className="wb-sb-children-toggle"
            title={toggleTitle}
            aria-label={`${title}：${toggleTitle}`}
            aria-expanded={!folded}
            data-row-action=""
            onClick={() => actions.toggleCollapsed(list)}
          >
            {folded && <span>+{tree.below}</span>}
            <Caret />
          </button>
        )}
      />
      {!folded && (
        <div className={cn('wb-sb-children', tree.depth >= MAX_CHILD_INDENT_DEPTH && 'is-max-depth')}>
          {tree.children.map((child) => <SessionTreeRow key={child.key} tree={child} dragAs={dragAs} {...options} />)}
        </div>
      )}
    </div>
  );
}, isSameView);

import { useWorkbenchActions } from '@/modules/workbench-shell/actions';
import { sharedSessionMenu, useWorkbenchMenus } from '@/modules/workbench-shell/menus';
import type { MenuAt } from '@/modules/workbench-shell/menus';
import {
  MINE_LIST,
  SHARED_LIST,
  grantDescription,
  mySharedMeta,
  sharedMeta,
  sharedTitle,
} from '@/modules/workbench-shell/model/sharedModel';
import type { MySharedSession } from '@/modules/workbench-shell/model/sharedModel';
import { SessionIcon } from '@/modules/workbench-shell/sidebar/SessionRow';
import { useSidebarContext } from '@/modules/workbench-shell/sidebar/SidebarContext';
import { getSessionDisplayTitle, providerLabel, sessionStatus } from '@/modules/workbench-shell/sidebar/sidebarModel';
import { MenuButton, SidebarSection } from '@/modules/workbench-shell/sidebar/SidebarParts';
import { menuButtonOf } from '@/modules/workbench-shell/sidebar/sidebarRows';
import { useWorkbenchEntry, useWorkbenchEntrySelector, useWorkbenchFields } from '@/modules/workbench-shell/store';
import type { WorkbenchSharedGrant } from '@/modules/workbench-shell/store';
import { cn } from '@/shared/utils';

function SharedRow({ grant }: { grant: WorkbenchSharedGrant }) {
  const actions = useWorkbenchActions();
  const menus = useWorkbenchMenus();
  const { now } = useSidebarContext();
  const isActive = useWorkbenchFields(['activeRoute'], ({ activeRoute }) =>
    activeRoute.kind === 'shared-session' && activeRoute.grantId === grant.id);
  const title = sharedTitle(grant);
  const meta = sharedMeta(grant, now);
  const tooltip = [
    title,
    [providerLabel(grant.session.provider), meta].filter(Boolean).join(' · '),
    grant.access === 'chat' ? '可以看历史、直接对话' : '可以给它发消息，看不到会话内容',
  ].join('\n');
  const openMenu = (at: MenuAt) => {
    const { heading, items } = sharedSessionMenu(grant, actions);
    menus.openMenu(heading, items, at);
  };
  return (
    <div
      className={cn('wb-session-row', isActive && 'is-active')}
      onContextMenu={(event) => {
        event.preventDefault();
        openMenu({ anchor: menuButtonOf(event.currentTarget), point: { x: event.clientX, y: event.clientY } });
      }}
    >
      <button
        type="button"
        className="wb-session"
        title={tooltip}
        aria-current={isActive ? 'true' : undefined}
        onClick={() => actions.openShared(grant)}
      >
        <SessionIcon provider={grant.session.provider ?? ''} />
        <span className="wb-session-text">
          <span className="wb-session-title">{title}</span>
          <span className="wb-session-meta"><span className="wb-sb-meta-text">{meta}</span></span>
        </span>
      </button>
      <MenuButton label={`${title}：会话操作`} title="会话操作" onClick={(anchor) => openMenu({ anchor })} />
    </div>
  );
}

/** Used by the sidebar's tree for 他人共享: sessions other users let the user read or message. */
export function SharedSection({ grants }: { grants: readonly WorkbenchSharedGrant[] }) {
  return (
    <SidebarSection list={SHARED_LIST} title="他人共享">
      <div className="wb-sb-body">
        {grants.map((grant) => <SharedRow key={grant.id} grant={grant} />)}
      </div>
    </SidebarSection>
  );
}

function MySharedRow({ entry }: { entry: MySharedSession }) {
  const actions = useWorkbenchActions();
  const { nodeId, sessionId } = entry;
  const key = `${nodeId}/${sessionId}`;
  const session = useWorkbenchEntry('sessionsByKey', key);
  const activity = useWorkbenchEntry('activityByKey', key);
  const machine = useWorkbenchEntrySelector('nodesById', nodeId, (node) => node?.name ?? nodeId);
  const isViewing = useWorkbenchFields(['viewingKey'], (state) => state.viewingKey === key);
  const isActive = useWorkbenchFields(['activeRoute'], ({ activeRoute }) =>
    activeRoute.kind === 'session' && activeRoute.nodeId === nodeId && activeRoute.sessionId === sessionId);
  const title = session ? getSessionDisplayTitle(session) : sharedTitle(entry);
  const manage = () => actions.openDialog({ kind: 'share', nodeId, sessionId, title });
  return (
    <div
      className={cn('wb-session-row', isActive && 'is-active')}
      onContextMenu={(event) => {
        event.preventDefault();
        manage();
      }}
    >
      <button
        type="button"
        className="wb-session"
        title={[
          title,
          [providerLabel(entry.session.provider), machine].filter(Boolean).join(' · '),
          ...entry.grants.map((grant) => grantDescription(grant)),
        ].join('\n')}
        aria-current={isActive ? 'true' : undefined}
        onClick={() => actions.openSession(nodeId, sessionId)}
      >
        <SessionIcon provider={entry.session.provider ?? ''} status={session && sessionStatus(activity, isViewing)} />
        <span className="wb-session-text">
          <span className="wb-session-title">{title}</span>
          <span className="wb-session-meta"><span className="wb-sb-meta-text">{mySharedMeta(entry)}</span></span>
        </span>
      </button>
      <MenuButton label={`${title}：管理共享`} title="管理共享" onClick={manage} />
    </div>
  );
}

/** Used by the sidebar's tree for 我共享的: a row opens the session, its ⋯ manages whom it is shared with. */
export function MySharedSection({ entries }: { entries: readonly MySharedSession[] }) {
  return (
    <SidebarSection list={MINE_LIST} title="我共享的">
      <div className="wb-sb-body">
        {entries.map((entry) => <MySharedRow key={entry.address} entry={entry} />)}
      </div>
    </SidebarSection>
  );
}

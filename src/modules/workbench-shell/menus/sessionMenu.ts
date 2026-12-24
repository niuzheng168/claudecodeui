import type { WorkbenchActions } from '@/modules/workbench-shell/actions';
import type { WorkbenchMenuEntry, WorkbenchMenuHeading, WorkbenchMenuItem } from '@/modules/workbench-shell/menus/menuContext';
import { sessionAddress } from '@/modules/workbench-shell/model/sharedModel';
import { splitSessionKey } from '@/modules/workbench-shell/model/workbenchModel';
import { serializeWorkbenchRoute } from '@/modules/workbench-shell/routing/routeUrl';
import { getSessionDisplayTitle, providerLabel } from '@/modules/workbench-shell/sidebar/sidebarModel';
import type { WorkbenchStoreState } from '@/modules/workbench-shell/store';
import { copyTextToClipboard } from '@/shared/utils';

export type MenuContent = { heading: WorkbenchMenuHeading; items: readonly WorkbenchMenuEntry[] };

const FORKABLE_PROVIDERS: ReadonlySet<string> = new Set(['claude', 'codex', 'antigravity']);

/** Copilot's sessions fork only on a machine that runs Copilot itself. */
function canFork(state: WorkbenchStoreState, nodeId: string, provider: string): boolean {
  return FORKABLE_PROVIDERS.has(provider) || (provider === 'copilot' && state.nodesById[nodeId]?.copilotIsNative === true);
}

/** Only enrolled machines can receive messages and share their sessions. */
const ENROLLED_NODE_ID = /^n-[a-f0-9]{24}$/;

function present(items: ReadonlyArray<WorkbenchMenuEntry | null>): WorkbenchMenuEntry[] {
  return items.filter((item): item is WorkbenchMenuEntry => item !== null);
}

function nodeName(state: WorkbenchStoreState, nodeId: string): string {
  return state.nodesById[nodeId]?.name ?? nodeId;
}

/**
 * The provider's own session id (what `claude --resume` or `codex resume`
 * takes). It costs a request, so it is read when the menu opens; the item
 * then copies it, or retries the read when that failed.
 */
function providerIdItem(key: string, provider: string, actions: WorkbenchActions): WorkbenchMenuItem {
  const label = providerLabel(provider) || '会话';
  let providerId = '';
  let reading: Promise<void> | null = null;
  const read: NonNullable<WorkbenchMenuItem['init']> = (setLabel) => {
    providerId = '';
    setLabel(`正在读取 ${label} 会话 ID…`);
    reading = actions.readProviderSessionId(key)
      .catch((error: Error) => ({ error: error.message }))
      .then((result) => {
        if ('id' in result) {
          providerId = result.id;
          setLabel(`复制 ${label} 会话 ID`, result.id);
        } else {
          setLabel(`读取 ${label} 会话 ID 失败`, `${result.error}，点此重试`);
        }
      })
      .finally(() => {
        reading = null;
      });
  };
  return {
    label: `复制 ${label} 会话 ID`,
    keepOpen: true,
    init: read,
    run: async (setLabel) => {
      if (reading) await reading;
      if (!providerId) {
        read(setLabel);
        return;
      }
      const copied = await copyTextToClipboard(providerId);
      setLabel(copied ? `已复制 ${label} 会话 ID` : '复制失败，再点一次', providerId);
    },
  };
}

/** Copies a session's Codey ID, which an agent in another session passes to the `send_message` tool. */
export function copyAddressItem(address: string, hint: string): WorkbenchMenuItem {
  return {
    label: '复制 Codey 会话 ID',
    hint,
    keepOpen: true,
    run: async (setLabel) => {
      const copied = await copyTextToClipboard(address);
      setLabel(copied ? '已复制 Codey 会话 ID' : '复制失败，再点一次', address);
    },
  };
}

function codeyIdItem(nodeId: string, sessionId: string): WorkbenchMenuItem | null {
  if (!ENROLLED_NODE_ID.test(nodeId)) return null;
  return copyAddressItem(sessionAddress(nodeId, sessionId), '其他会话用它给这个会话发消息');
}

/** What one can do to a session with a row; null for one the listings do not have. */
export function sessionMenu(key: string, state: WorkbenchStoreState, actions: WorkbenchActions): MenuContent | null {
  const session = state.sessionsByKey[key];
  if (!session) return null;
  const { nodeId, sessionId } = session;
  const title = getSessionDisplayTitle(session);
  const provider = session.provider ?? '';
  const label = providerLabel(provider);
  const project = session.projectId ? state.projectsById[session.projectId] : undefined;
  const hasSubSessions = actions.descendantsOf(key).length > 0;
  const pinnedBy = actions.pinnedBy(key);
  const unwatchedBy = actions.unwatchedAbove(key);

  const filing: Array<WorkbenchMenuEntry | null> = state.projectsSupported ? [
    'separator',
    pinnedBy
      ? {
        label: '取消置顶',
        hint: pinnedBy === key ? undefined : `随「${getSessionDisplayTitle(state.sessionsByKey[pinnedBy])}」置顶，会一起取消`,
        run: () => actions.unpinSessions([key]),
      }
      : {
        label: '置顶',
        hint: hasSubSessions ? '连同子会话放到左栏最上面的「置顶」里' : '放到左栏最上面的「置顶」里',
        run: () => actions.pinSessions([key]),
      },
    unwatchedBy.length
      ? {
        label: '恢复关注',
        hint: unwatchedBy.includes(key) ? '放回项目页原来的位置，重新计入提醒' : '它的父会话取消了关注，会一起恢复',
        run: () => actions.rewatchSession(key),
      }
      : {
        label: '取消关注',
        hint: `${hasSubSessions ? '连同子会话' : ''}移到项目页最下面，不再计入提醒；后台工作照常`,
        run: () => actions.unwatchSession(key),
      },
    { label: project ? '移到其他项目…' : '加入项目…', run: () => actions.openDialog({ kind: 'move', keys: [key] }) },
    project
      ? {
        label: `移出「${project.name}」`,
        hint: '这个会话不再属于任何项目',
        run: async () => {
          await actions.moveSessions([key], null);
        },
      }
      : null,
  ] : [];

  return {
    heading: { title, detail: [nodeName(state, nodeId), label ? `${label} 会话` : ''].filter(Boolean).join(' · ') },
    items: present([
      { label: '打开', run: () => actions.openSession(nodeId, sessionId) },
      {
        label: '新标签页打开',
        run: () => {
          window.open(serializeWorkbenchRoute({ kind: 'session', nodeId, sessionId }), '_blank', 'noopener');
        },
      },
      'separator',
      { label: '重命名', run: () => actions.openDialog({ kind: 'rename', key }) },
      providerIdItem(key, provider, actions),
      codeyIdItem(nodeId, sessionId),
      ENROLLED_NODE_ID.test(nodeId)
        ? {
          label: '共享给其他用户…',
          hint: '对方可以发消息，或看历史并对话；可随时撤销',
          run: () => actions.openDialog({ kind: 'share', nodeId, sessionId, title }),
        }
        : null,
      canFork(state, nodeId, provider)
        ? { label: 'Fork 会话', hint: '从副本继续，原会话保持不变', run: () => actions.forkSession(key) }
        : null,
      session.desktopOwned
        ? { label: '脱离桌面端', hint: '由 Codey 接管此会话，可直接继续对话，无需 Fork', run: () => actions.detachDesktopSession(key) }
        : null,
      session.parentSessionId
        ? { label: '脱离父会话', hint: '变成独立会话，不再归属在父会话下面', run: () => actions.detachSession(key) }
        : null,
      ...filing,
      'separator',
      {
        label: '归档',
        hint: '移出列表，记录保留，可以撤销',
        run: async () => {
          await actions.archiveSessions([key]);
        },
      },
      {
        label: '归档但不记忆',
        hint: '保留会话记录，本次不更新项目记忆，可以撤销',
        run: async () => {
          await actions.archiveSessions([key], { withoutMemory: true });
        },
      },
      { label: '永久删除…', danger: true, run: () => actions.openDialog({ kind: 'delete', keys: [key] }) },
    ]),
  };
}

function unlistedHeading(key: string, state: WorkbenchStoreState, title: string): WorkbenchMenuHeading {
  const { nodeId, sessionId } = splitSessionKey(key);
  return { title, detail: `${nodeName(state, nodeId)} · ${sessionId}` };
}

/** While a session only its activity knows is read from its machine. */
export function loadingSessionMenu(key: string, state: WorkbenchStoreState): MenuContent {
  return {
    heading: unlistedHeading(key, state, '会话操作'),
    items: [{ label: '正在读取会话…', disabled: true }],
  };
}

/** What is left for a session that could not be read. */
export function failedSessionMenu(key: string, state: WorkbenchStoreState, retry: () => void, reason = ''): MenuContent {
  const { nodeId, sessionId } = splitSessionKey(key);
  return {
    heading: unlistedHeading(key, state, '会话操作'),
    items: present([
      codeyIdItem(nodeId, sessionId),
      { label: '读取会话失败，重试', hint: reason || undefined, run: retry },
    ]),
  };
}

/** A pinned or unwatched session that cannot be shown can still leave its list. */
export function hiddenSessionMenu(key: string, state: WorkbenchStoreState, actions: WorkbenchActions): MenuContent | null {
  const pinned = state.pinnedKeys.includes(key);
  const items = present([
    pinned ? { label: '取消置顶', run: () => actions.unpinSessions([key]) } : null,
    state.unwatchedKeys.includes(key) ? { label: '恢复关注', run: () => actions.rewatchSession(key) } : null,
  ]);
  if (!items.length) return null;
  return { heading: unlistedHeading(key, state, pinned ? '置顶的会话' : '取消关注的会话'), items };
}

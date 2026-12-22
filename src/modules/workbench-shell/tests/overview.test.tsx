import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { WorkbenchActionsContext } from '@/modules/workbench-shell/actions';
import type { WorkbenchActions } from '@/modules/workbench-shell/actions';
import { WorkbenchMenusContext } from '@/modules/workbench-shell/menus/menuContext';
import type { WorkbenchMenus } from '@/modules/workbench-shell/menus/menuContext';
import { OverviewPanel, UngroupedPanel, UnwatchedList } from '@/modules/workbench-shell/panels/overview';
import { forgetKeptState } from '@/modules/workbench-shell/panels/project/projectTabHelpers';
import { WorkbenchStoreContext, createWorkbenchStore } from '@/modules/workbench-shell/store';
import type { WorkbenchSessionActivity, WorkbenchStoreState } from '@/modules/workbench-shell/store';

const GROUP_BY_KEY = 'codey.workbench.overviewGroupBy.v1';
const MINUTE = 60_000;

function ago(minutes: number): number {
  return Date.now() - minutes * MINUTE;
}

function entry(key: string, overrides: Partial<WorkbenchSessionActivity> = {}): WorkbenchSessionActivity {
  const [nodeId, sessionId] = key.split('/');
  return { key, nodeId, sessionId, state: 'idle', title: `会话 ${sessionId}`, machine: 'GPU Box', projectId: null, provider: 'claude', ...overrides };
}

const ENTRIES = [
  entry('gpu/wait', { state: 'waiting', waitingKind: 'permission', since: ago(12), title: '部署脚本', projectId: 'p-codey' }),
  entry('gpu/failed', { outcome: 'failed', turnEndedAt: ago(30), projectId: 'p-codey' }),
  entry('vm/unread', { turnEndedAt: ago(5), summary: '测试都过了，等你看', machine: 'Build VM', offline: true, provider: 'codex', projectId: 'p-docs' }),
  entry('gpu/run', { state: 'running', since: ago(3), projectId: 'p-codey' }),
  entry('gpu/old', { lastActivity: ago(300) }),
];

function setup(ui: ReactElement, state: Partial<WorkbenchStoreState> = {}) {
  const store = createWorkbenchStore({
    nodesLoaded: true,
    nodeIds: ['gpu', 'vm'],
    nodesById: {
      gpu: { id: 'gpu', name: 'GPU Box', online: true, reporting: true },
      vm: { id: 'vm', name: 'Build VM', online: false, reporting: false },
    },
    projectIds: ['p-docs', 'p-codey'],
    projectsById: {
      'p-codey': { id: 'p-codey', name: 'codey', directories: [] },
      'p-docs': { id: 'p-docs', name: '文档', directories: [] },
    },
    overview: { entries: ENTRIES, unwatched: [] },
    ...state,
  });
  const actions = {
    markRead: vi.fn(),
    openDialog: vi.fn(),
    openProject: vi.fn(),
    openSession: vi.fn(),
    respondToMessage: vi.fn(async () => ''),
    rewatchSession: vi.fn(async () => {}),
  };
  const menus = { openSessionMenu: vi.fn() };
  const view = render(
    <WorkbenchStoreContext.Provider value={store}>
      <WorkbenchActionsContext.Provider value={actions as unknown as WorkbenchActions}>
        <WorkbenchMenusContext.Provider value={menus as unknown as WorkbenchMenus}>{ui}</WorkbenchMenusContext.Provider>
      </WorkbenchActionsContext.Provider>
    </WorkbenchStoreContext.Provider>,
  );
  return { ...view, store, actions, menus };
}

/** The sessions on screen, in order. */
function shownKeys(container: HTMLElement): Array<string | undefined> {
  return [...container.querySelectorAll<HTMLElement>('[data-session-key]')].map((row) => row.dataset.sessionKey);
}

function row(container: HTMLElement, key: string): HTMLElement {
  const found = container.querySelector<HTMLElement>(`[data-session-key="${key}"]`);
  if (!found) throw new Error(`no row for ${key}`);
  return found;
}

function filter(name: string): HTMLElement {
  return within(screen.getByRole('group', { name: '待处理筛选' })).getByRole('button', { name: new RegExp(`^${name}`) });
}

afterEach(() => {
  cleanup();
  forgetKeptState();
  window.localStorage.clear();
});

describe('OverviewPanel', () => {
  it('opens on what needs the user, with the running sessions folded below', () => {
    const { container } = setup(<OverviewPanel />);
    expect(shownKeys(container)).toEqual(['gpu/failed', 'gpu/wait', 'vm/unread']);
    expect(filter('待处理').getAttribute('aria-pressed')).toBe('true');
    expect(filter('待处理').textContent).toBe('待处理3');
    expect(filter('运行中').textContent).toBe('运行中1');
    expect(filter('全部').textContent).toBe('全部5');

    const fold = screen.getByRole('button', { expanded: false });
    expect(fold.textContent).toBe('运行中1');
    fireEvent.click(fold);
    expect(shownKeys(container).includes('gpu/run')).toBe(true);
  });

  it('says what each session is at, where it runs and what it last did', () => {
    const { container } = setup(<OverviewPanel />);
    const waiting = row(container, 'gpu/wait');
    expect(waiting.textContent).toContain('确认权限');
    expect(waiting.textContent).toContain('等待你确认权限');
    expect(waiting.textContent).toContain('codey');
    expect(waiting.querySelector('.wb-ov-session-time')?.textContent).toBe('12m');
    expect(waiting.querySelector('.wb-ov-session-time')?.getAttribute('title')).toBe('等了 12 分钟');
    expect(row(container, 'gpu/failed').textContent).toContain('出错');

    const unread = row(container, 'vm/unread');
    expect(unread.textContent).toContain('测试都过了，等你看');
    expect(unread.textContent).toContain('Build VM (离线)');
    expect(unread.textContent).toContain('待看');
  });

  it('opens sessions, their summaries and their menu', () => {
    const { container, actions, menus } = setup(<OverviewPanel />);
    fireEvent.click(screen.getByText('部署脚本'));
    expect(actions.openSession).toHaveBeenCalledWith('gpu', 'wait');

    const unread = within(row(container, 'vm/unread'));
    fireEvent.click(unread.getByRole('button', { name: '历史' }));
    expect(actions.openDialog).toHaveBeenCalledWith({ kind: 'summaries', nodeId: 'vm', sessionId: 'unread' });
    expect(within(row(container, 'gpu/wait')).queryAllByRole('button', { name: '历史' }).length).toBe(0);

    const more = unread.getByRole('button', { name: '会话 unread：会话操作' });
    fireEvent.click(more);
    expect(menus.openSessionMenu).toHaveBeenLastCalledWith('vm/unread', { anchor: more });
    fireEvent.contextMenu(row(container, 'gpu/wait'), { clientX: 40, clientY: 50 });
    expect(menus.openSessionMenu).toHaveBeenLastCalledWith('gpu/wait', { point: { x: 40, y: 50 } });
  });

  it('marks only the unread sessions as read', () => {
    const { actions } = setup(<OverviewPanel />);
    fireEvent.click(screen.getByRole('button', { name: '全部已读' }));
    expect(actions.markRead).toHaveBeenCalledWith(['vm/unread']);
    fireEvent.click(filter('运行中'));
    expect(screen.queryAllByRole('button', { name: '全部已读' }).length).toBe(0);
  });

  it('groups all sessions by project in the sidebar’s order, each with its own idle sessions and 全部已读', () => {
    const { container, actions } = setup(<OverviewPanel />);
    fireEvent.click(filter('全部'));
    const sections = [...container.querySelectorAll('section')];
    expect(sections.map((section) => section.getAttribute('aria-label'))).toEqual(['文档', 'codey', '未归入项目']);
    expect(shownKeys(sections[1])).toEqual(['gpu/failed', 'gpu/wait', 'gpu/run']);

    fireEvent.click(within(sections[0]).getByRole('button', { name: '全部已读' }));
    expect(actions.markRead).toHaveBeenCalledWith(['vm/unread']);
    fireEvent.click(within(sections[1]).getByRole('button', { name: 'codey' }));
    expect(actions.openProject).toHaveBeenLastCalledWith('p-codey');
    fireEvent.click(within(sections[2]).getByRole('button', { name: '未归入项目' }));
    expect(actions.openProject).toHaveBeenLastCalledWith(null);

    expect(shownKeys(sections[2])).toEqual([]);
    fireEvent.click(within(sections[2]).getByRole('button', { expanded: false }));
    expect(shownKeys(sections[2])).toEqual(['gpu/old']);
  });

  it('keeps the grouping in the browser and the filter while the user is in a session', () => {
    const first = setup(<OverviewPanel />);
    fireEvent.click(filter('全部'));
    fireEvent.click(screen.getByRole('button', { name: '按状态' }));
    expect(window.localStorage.getItem(GROUP_BY_KEY)).toBe('state');
    first.unmount();

    const { container } = setup(<OverviewPanel />);
    expect(filter('全部').getAttribute('aria-pressed')).toBe('true');
    expect([...container.querySelectorAll('section')].map((section) => section.getAttribute('aria-label'))).toEqual(['待处理', '进行中']);
  });

  it('does not count the session on screen as unread', () => {
    setup(<OverviewPanel />, { viewingKey: 'vm/unread' });
    expect(filter('待处理').textContent).toBe('待处理2');
  });

  it('shows other users’ messages among what waits, and passes them on or declines them', async () => {
    const { container, actions } = setup(<OverviewPanel />, {
      inbox: [{
        id: 'm-1',
        from: { user: 'bob', address: 'codey://n-other/s-9' },
        to: { address: 'codey://gpu/wait', title: '部署脚本' },
        text: '帮我\n看一下',
      }],
    });
    expect(filter('待处理').textContent).toBe('待处理4');
    const message = within(container.querySelector<HTMLElement>('[data-inbox-id="m-1"]') as HTMLElement);
    fireEvent.click(message.getByRole('button', { name: 'bob · 部署脚本' }));
    expect(actions.openSession).toHaveBeenCalledWith('gpu', 'wait');
    message.getByText('帮我 看一下');
    await act(async () => { fireEvent.click(message.getByRole('button', { name: '交给 agent' })); });
    expect(actions.respondToMessage).toHaveBeenLastCalledWith('m-1', true);
    await act(async () => { fireEvent.click(message.getByRole('button', { name: '拒绝' })); });
    expect(actions.respondToMessage).toHaveBeenLastCalledWith('m-1', false);
  });

  it('says which machines the list knows nothing new about, and what could not be read', () => {
    const { container } = setup(<OverviewPanel />, {
      nodeIds: ['gpu', 'vm', 'mac'],
      nodesById: {
        gpu: { id: 'gpu', name: 'GPU Box', online: true, reporting: true },
        vm: { id: 'vm', name: 'Build VM', online: false, reporting: false },
        mac: { id: 'mac', name: 'Mac', online: true, reporting: null },
      },
      nodesError: '网络断开',
      projectsError: 'HTTP 500',
    });
    expect(container.textContent).toContain('这些机器升级后才会出现在概览里：Mac');
    expect(container.textContent).toContain('这些机器最近没有上报，显示的是最后已知的状态：Build VM');
    expect(container.textContent).toContain('机器列表读取失败：网络断开');
    expect(container.textContent).toContain('项目读取失败：HTTP 500');
  });

  it('only says all is quiet once the Portal has answered', () => {
    const { container, store } = setup(<OverviewPanel />, { overview: null });
    expect(container.textContent).toContain('正在读取会话状态…');
    expect(container.textContent).not.toContain('一切清净');
    act(() => { store.setState({ overview: { entries: [], unwatched: [] } }); });
    expect(container.textContent).toContain('一切清净，当前没有待处理项');
  });
});

describe('UngroupedPanel', () => {
  it('lists the sessions in no project by what they need', () => {
    const { container, actions } = setup(<UngroupedPanel />, {
      overview: {
        entries: [
          ...ENTRIES,
          entry('gpu/free-unread', { turnEndedAt: ago(2) }),
          entry('gpu/free-run', { state: 'background', since: ago(2) }),
        ],
        unwatched: [],
      },
    });
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('未归入项目');
    expect(shownKeys(container)).toEqual(['gpu/free-unread', 'gpu/free-run']);
    fireEvent.click(screen.getByRole('button', { name: '全部已读' }));
    expect(actions.markRead).toHaveBeenCalledWith(['gpu/free-unread']);
    fireEvent.click(screen.getByRole('button', { expanded: false }));
    expect(shownKeys(container)).toEqual(['gpu/free-unread', 'gpu/free-run', 'gpu/old']);
  });

  it('keeps the unwatched ones apart', () => {
    const { container } = setup(<UngroupedPanel />, {
      overview: { entries: [], unwatched: [entry('gpu/muted'), entry('gpu/gone', { archived: true }), entry('gpu/other', { projectId: 'p-docs' })] },
    });
    expect(container.textContent).toContain('关注的会话最近没有活动');
    const section = screen.getByRole('region', { name: '已取消关注' });
    expect(section.querySelector('.wb-section-count')?.textContent).toBe('2');
    expect(shownKeys(section)).toEqual(['gpu/muted']);
    expect(section.textContent).toContain('会话保留，不计入提醒，后台工作照常。');
  });
});

describe('UnwatchedList', () => {
  it('lists a project’s unwatched sessions, latest first, without the skipped and archived ones', () => {
    const { container, actions } = setup(<UnwatchedList projectId="p-docs" skip={new Set(['gpu/has-pr'])} />, {
      overview: {
        entries: [],
        unwatched: [
          entry('gpu/older', { projectId: 'p-docs', lastActivity: ago(90) }),
          entry('gpu/newer', { projectId: 'p-docs', lastActivity: ago(5) }),
          entry('gpu/noted', { projectId: 'p-docs', note: '机器连不上，暂时看不到' }),
          entry('gpu/has-pr', { projectId: 'p-docs' }),
          entry('gpu/archived', { projectId: 'p-docs', archived: true }),
          entry('gpu/elsewhere', { projectId: 'p-codey' }),
        ],
      },
    });
    expect(shownKeys(container)).toEqual(['gpu/newer', 'gpu/older', 'gpu/noted']);
    expect(row(container, 'gpu/noted').textContent).toContain('机器连不上，暂时看不到');
    expect(container.textContent).toContain('其中 1 个会话已归档，没有列出。');
    fireEvent.click(within(row(container, 'gpu/older')).getByRole('button', { name: '恢复关注' }));
    expect(actions.rewatchSession).toHaveBeenCalledWith('gpu/older');
  });

  it('draws nothing when the project has none', () => {
    const { container } = setup(<UnwatchedList projectId="p-codey" />);
    expect(container.childElementCount).toBe(0);
  });
});

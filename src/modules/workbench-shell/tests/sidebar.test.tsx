import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WorkbenchActionsContext } from '@/modules/workbench-shell/actions';
import type { WorkbenchActions } from '@/modules/workbench-shell/actions';
import { WorkbenchMenuProvider } from '@/modules/workbench-shell/menus';
import { WorkbenchSidebar } from '@/modules/workbench-shell/sidebar';
import type { WorkbenchSidebarProps } from '@/modules/workbench-shell/sidebar';
import { dragScrollStep } from '@/modules/workbench-shell/sidebar/useSidebarDrag';
import { WorkbenchStoreContext, createWorkbenchStore } from '@/modules/workbench-shell/store';
import type {
  WorkbenchMachineSummary,
  WorkbenchRepository,
  WorkbenchSessionActivity,
  WorkbenchSessionSummary,
  WorkbenchStore,
  WorkbenchStoreState,
} from '@/modules/workbench-shell/store';

const NOW = Date.UTC(2026, 11, 18, 12, 0, 0);
const MINUTE = 60_000;

function machine(id: string, name: string, values: Partial<WorkbenchMachineSummary> = {}): WorkbenchMachineSummary {
  return { id, name, online: true, listing: 'ready', ...values };
}

function repository(nodeId: string, path: string, sessions: readonly WorkbenchSessionSummary[], values: Partial<WorkbenchRepository> = {}): WorkbenchRepository {
  const key = `g:${nodeId}:${path}`;
  const own = sessions.filter((session) => session.repositoryKey === key && !session.outsideListing);
  return {
    key,
    nodeId,
    groupKey: path,
    name: path.slice(path.lastIndexOf('/') + 1),
    path,
    isStarred: false,
    entries: [{ nodeProjectId: `dir:${path}`, path, name: path, worktree: '', hasMore: false, loadingMore: false, moreError: '' }],
    mainEntry: 0,
    sessionKeys: [...own].sort((left, right) => (right.time ?? 0) - (left.time ?? 0)).map((session) => session.key),
    total: own.length,
    time: Math.max(0, ...own.map((session) => session.time ?? 0)),
    covered: false,
    ...values,
  };
}

function session(nodeId: string, id: string, path: string, values: Partial<WorkbenchSessionSummary> = {}): WorkbenchSessionSummary {
  return {
    key: `${nodeId}/${id}`,
    nodeId,
    sessionId: id,
    projectId: null,
    nodeProjectId: `dir:${path}`,
    path,
    title: `标题 ${id}`,
    provider: 'claude',
    time: NOW - 30 * MINUTE,
    repositoryKey: `g:${nodeId}:${path}`,
    repositoryName: path.slice(path.lastIndexOf('/') + 1),
    ...values,
  };
}

/** Two machines: one with a project's sessions and a sub-session, one with a repository no project holds. */
const SESSIONS = [
  session('gpu', 'a1', '/work/codey', { projectId: 'codey', title: '重写侧栏', time: NOW - 6 * MINUTE }),
  session('gpu', 'a2', '/work/codey', { projectId: 'codey', title: '侧栏测试', parentSessionId: 'a1', time: NOW - 5 * MINUTE }),
  session('mac', 'b1', '/work/codey', { projectId: 'codey', title: '另一台机器', provider: 'codex', time: NOW - 2 * 60 * MINUTE }),
  session('mac', 'c1', '/work/notes', { title: '散落的会话', time: NOW - 26 * 60 * MINUTE }),
];

const REPOSITORIES = [
  repository('gpu', '/work/codey', SESSIONS, { covered: true }),
  repository('mac', '/work/codey', SESSIONS, { covered: true }),
  repository('mac', '/work/notes', SESSIONS),
];

function byKey(sessions: readonly WorkbenchSessionSummary[]): Record<string, WorkbenchSessionSummary> {
  return Object.fromEntries(sessions.map((item) => [item.key, item]));
}

function createStore(values: Partial<WorkbenchStoreState> = {}): WorkbenchStore {
  return createWorkbenchStore({
    nodesLoaded: true,
    projectsSupported: true,
    activitySupported: true,
    nodeIds: ['gpu', 'mac'],
    nodesById: { gpu: machine('gpu', 'GPU 机器', { region: 'west2' }), mac: machine('mac', 'MacBook') },
    projectIds: ['codey', 'empty'],
    projectsById: {
      codey: { id: 'codey', name: 'Codey', directories: [{ nodeId: 'gpu', path: '/work/codey' }] },
      empty: { id: 'empty', name: '空项目', directories: [] },
    },
    repositories: REPOSITORIES,
    sessionsByKey: byKey(SESSIONS),
    ...values,
  });
}

function activity(key: string, values: Partial<WorkbenchSessionActivity>): WorkbenchSessionActivity {
  const [nodeId, sessionId] = key.split('/');
  return { key, nodeId, sessionId, state: 'idle', ...values };
}

function createActions(store: WorkbenchStore, values: Partial<WorkbenchActions> = {}): WorkbenchActions {
  const known: Record<string, unknown> = {
    pinnedBy: vi.fn(() => null),
    unwatchedAbove: vi.fn(() => []),
    descendantsOf: vi.fn(() => []),
    archiveSessions: vi.fn(async () => []),
    readProviderSessionId: vi.fn(async () => ({ id: 'provider-id' })),
    toggleCollapsed: vi.fn((key: string, collapsed?: boolean) => store.setState(({ sidebarCollapsedSections }) => ({
      sidebarCollapsedSections: { ...sidebarCollapsedSections, [key]: collapsed ?? !sidebarCollapsedSections[key] },
    }))),
    openDialog: vi.fn((dialog) => store.setState({ dialog })),
    ...values,
  };
  return new Proxy(known, {
    get: (target, name: string) => (target[name] ??= vi.fn(async () => undefined)),
  }) as unknown as WorkbenchActions;
}

function renderSidebar(store = createStore(), values: Partial<WorkbenchActions> = {}, props: WorkbenchSidebarProps = {}) {
  const actions = createActions(store, values);
  const view = render(
    <WorkbenchStoreContext.Provider value={store}>
      <WorkbenchActionsContext.Provider value={actions}>
        <WorkbenchMenuProvider>
          <WorkbenchSidebar now={NOW} {...props} />
        </WorkbenchMenuProvider>
      </WorkbenchActionsContext.Provider>
    </WorkbenchStoreContext.Provider>,
  );
  return { store, actions, ...view };
}

/** The titles of the session rows in a part of the sidebar, from top to bottom. */
function titles(part: HTMLElement): string[] {
  return [...part.querySelectorAll('.wb-session-title')].map((item) => item.textContent ?? '');
}

const section = (name: string) => screen.getByRole('region', { name });
const hasSection = (name: string) => screen.queryAllByRole('region', { name }).length > 0;

function row(part: HTMLElement, title: string): HTMLElement {
  return within(part).getByText(title).closest<HTMLElement>('.wb-session-row')!;
}

/** Leaves only the parts a test is about on screen. */
const ONLY_PROJECTS = { recent: true, 'section:ungrouped': true };

const search = (text: string) => fireEvent.change(screen.getByRole('textbox', { name: '搜索项目、会话、目录或机器' }), { target: { value: text } });

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('session rows', () => {
  it('say what a session is doing, where it runs and when', () => {
    const store = createStore({
      activityByKey: {
        'gpu/a1': activity('gpu/a1', { state: 'running' }),
        'mac/b1': activity('mac/b1', { state: 'waiting', waitingKind: 'permission' }),
        'gpu/a2': activity('gpu/a2', { localState: 'background', detail: '后台任务：构建' }),
      },
      inbox: [{ id: 'm1', to: { address: 'codey://gpu/a1' } }, { id: 'm2', to: { address: 'codey://gpu/a1' } }],
      sidebarCollapsedSections: ONLY_PROJECTS,
    });
    renderSidebar(store);
    const project = section('Codey');
    const running = row(project, '重写侧栏');
    expect(running.querySelector('.wb-session-time')?.textContent).toBe('运行中');
    expect(within(running).getByRole('img', { name: '进行中' }).title).toBe('进行中');
    expect(within(running).getByTitle('2 条其他用户的消息等待你确认').textContent).toBe('2');
    expect(running.querySelector('.wb-session')?.getAttribute('title')).toBe('重写侧栏\nClaude · GPU 机器 · /work/codey\n进行中');
    expect(row(project, '侧栏测试').querySelector('.wb-session-time')?.textContent).toBe('后台');
    expect(within(row(project, '侧栏测试')).getByRole('img', { name: '后台任务' }).title).toBe('后台任务：构建');
    const waiting = row(project, '另一台机器');
    expect(waiting.querySelector('.wb-session-time')?.textContent).toBe('2h');
    expect(within(waiting).getByRole('img', { name: '等待输入' }).title).toBe('等待你确认权限');
    // The project spans two machines and two checkouts, so each row says which.
    expect(waiting.querySelector('.wb-session-meta')?.textContent).toBe('MacBook · codey');
  });

  it('never show a raw session ID for a name', () => {
    const store = createStore({ sessionsByKey: byKey([session('mac', '0b1c-raw', '/work/notes', { title: '' })]) });
    renderSidebar(store);
    expect(titles(section('最近会话'))).toEqual(['未命名会话']);
  });

  it('render again alone when their own session changes', () => {
    const { store } = renderSidebar(createStore({ sidebarCollapsedSections: ONLY_PROJECTS }));
    const other = row(section('Codey'), '另一台机器');
    const before = other.innerHTML;
    act(() => {
      store.setState(({ sessionsByKey }) => ({
        sessionsByKey: { ...sessionsByKey, 'gpu/a1': { ...sessionsByKey['gpu/a1'], title: '改了名字' } },
      }));
    });
    expect(titles(section('Codey'))).toEqual(['改了名字', '侧栏测试', '另一台机器']);
    expect(row(section('Codey'), '另一台机器') === other).toBe(true);
    expect(other.innerHTML).toBe(before);
  });

  it('open the session, fold those under it, and open the same menu from ⋯ and a right-click', async () => {
    const { actions } = renderSidebar(createStore({ sidebarCollapsedSections: ONLY_PROJECTS }));
    const project = section('Codey');
    fireEvent.click(within(project).getByText('另一台机器'));
    expect(actions.openSession).toHaveBeenCalledWith('mac', 'b1');

    fireEvent.click(within(project).getByRole('button', { name: '重写侧栏：折叠子会话' }));
    expect(actions.toggleCollapsed).toHaveBeenCalledWith('children:gpu/a1');
    expect(titles(project)).toEqual(['重写侧栏', '另一台机器']);
    expect(within(project).getByRole('button', { name: '重写侧栏：展开 1 个子会话' }).textContent).toBe('+1');

    await act(async () => fireEvent.click(within(project).getByRole('button', { name: '重写侧栏：会话操作' })));
    expect(screen.getByRole('menu', { name: '重写侧栏' }).textContent).toContain('重命名');
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await act(async () => fireEvent.contextMenu(row(project, '另一台机器'), { clientX: 40, clientY: 50 }));
    expect(screen.getByRole('menu', { name: '另一台机器' }).style.left).toBe('40px');
  });

  it('mark the session on screen', () => {
    const { store } = renderSidebar(createStore({ sidebarCollapsedSections: ONLY_PROJECTS }));
    act(() => { store.setState({ activeRoute: { kind: 'session', nodeId: 'mac', sessionId: 'b1' } }); });
    expect(row(section('Codey'), '另一台机器').classList.contains('is-active')).toBe(true);
    expect(row(section('Codey'), '重写侧栏').classList.contains('is-active')).toBe(false);
  });
});

describe('projects view', () => {
  it('shows recent sessions, projects and what is in none', () => {
    renderSidebar();
    expect(titles(section('最近会话'))).toEqual(['重写侧栏', '侧栏测试', '另一台机器', '散落的会话']);
    expect(titles(section('Codey'))).toEqual(['重写侧栏', '侧栏测试', '另一台机器']);
    expect(section('空项目').textContent).toContain('还没有会话。把会话或目录拖到这里，或在 ⋯ 里编辑项目、添加目录。');
    const ungrouped = section('未归类');
    expect(titles(ungrouped)).toEqual(['散落的会话']);
    // The machine whose sessions are all in projects is not repeated there.
    expect(within(ungrouped).queryAllByRole('region', { name: 'GPU 机器' }).length).toBe(0);
  });

  it('counts what waits for the user in a project, else what is unread, else its sessions', () => {
    const entry = (key: string, values: Partial<WorkbenchSessionActivity>) => activity(key, { projectId: 'codey', ...values });
    const unread = entry('gpu/a1', { turnEndedAt: NOW - MINUTE });
    const store = createStore({ overview: { entries: [unread, entry('mac/b1', { state: 'waiting' })], unwatched: [] } });
    renderSidebar(store);
    const toggle = () => within(section('Codey')).getByRole('button', { name: /^Codey/, expanded: true });
    expect(within(toggle()).getByTitle('等你 1').textContent).toBe('1');
    act(() => { store.setState({ overview: { entries: [unread], unwatched: [] } }); });
    expect(within(toggle()).getByRole('img', { name: '1 个待看会话' }).className).toBe('wb-sb-unread');
    expect(toggle().querySelector('.wb-sb-total')?.textContent).toBe('3');
  });

  it('starts sessions, opens the page and the menu, and folds from a project\'s row', async () => {
    const { actions, store } = renderSidebar();
    const project = section('Codey');
    fireEvent.click(within(project).getByRole('button', { name: '在 Codey 新建会话' }));
    expect(actions.startNewSession).toHaveBeenCalledWith({ projectId: 'codey' });
    fireEvent.click(within(project).getByRole('button', { name: 'Codey 的项目页' }));
    expect(actions.openProject).toHaveBeenCalledWith('codey', undefined);
    act(() => { store.setState({ activeRoute: { kind: 'project', projectId: 'codey', tab: 'prs' } }); });
    const page = within(project).getByRole('button', { name: 'Codey 的项目页', pressed: true });
    fireEvent.click(page);
    // Back on a page already open, it stays at its tab.
    expect(actions.openProject).toHaveBeenLastCalledWith('codey', 'prs');
    await act(async () => fireEvent.click(within(project).getByRole('button', { name: 'Codey：更多操作' })));
    expect(screen.getByRole('menu').textContent).toContain('选择会话');
    fireEvent.click(within(project).getByRole('button', { name: /^Codey/, expanded: true, description: /GPU 机器 · \/work\/codey/ }));
    expect(titles(project)).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: '新建项目' }));
    expect(actions.openDialog).toHaveBeenLastCalledWith({ kind: 'project', projectId: null });
  });

  it('says which directories cannot be read, and what failed', () => {
    const store = createStore({
      projectsError: '超时',
      projectsById: {
        codey: {
          id: 'codey',
          name: 'Codey',
          directories: [{ nodeId: 'gpu', path: '/a' }, { nodeId: 'mac', path: '/b' }, { nodeId: 'gone', path: '/c' }],
        },
      },
      projectIds: ['codey'],
      nodesById: { gpu: machine('gpu', 'GPU 机器', { listing: 'error', error: '连不上' }), mac: machine('mac', 'MacBook', { listing: 'loading' }) },
    });
    renderSidebar(store);
    const text = section('项目').textContent ?? '';
    for (const notice of ['项目读取失败：超时', 'GPU 机器 不可用', '正在读取 MacBook…', '机器 gone 已不在账号中']) expect(text).toContain(notice);
    const machines = section('未归类');
    expect(within(machines).getByRole('region', { name: 'GPU 机器' }).textContent).toContain('读取失败：连不上');
    expect(within(machines).getByRole('region', { name: 'MacBook' }).textContent).toContain('读取中');
  });

  it('shows ten sessions of a project, then more, and reads the next page once they run out', () => {
    const many = Array.from({ length: 12 }, (_, index) =>
      session('gpu', `n${index}`, '/work/codey', { projectId: 'codey', time: NOW - index * MINUTE }));
    const entry = { ...REPOSITORIES[0].entries[0], hasMore: true };
    const store = createStore({
      sidebarCollapsedSections: ONLY_PROJECTS,
      sessionsByKey: byKey(many),
      repositories: [repository('gpu', '/work/codey', many, { entries: [entry] })],
    });
    const { actions } = renderSidebar(store);
    expect(titles(section('Codey')).length).toBe(10);
    fireEvent.click(within(section('Codey')).getByRole('button', { name: '更多会话' }));
    expect(titles(section('Codey')).length).toBe(12);
    expect(actions.loadMore).toHaveBeenCalledWith([expect.objectContaining({ nodeId: 'gpu', nodeProjectId: 'dir:/work/codey' })]);
    act(() => {
      store.setState({ repositories: [repository('gpu', '/work/codey', many, { entries: [{ ...entry, loadingMore: true, moreError: '断开了' }] })] });
    });
    expect(within(section('Codey')).getByRole('button', { name: '正在读取…' }).hasAttribute('disabled')).toBe(true);
    expect(section('Codey').textContent).toContain('读取失败：断开了');
  });

  it('keeps a list\'s order as the user dragged it', () => {
    renderSidebar(createStore({ sidebarCollapsedSections: ONLY_PROJECTS, orders: { 'wp:codey': ['mac/b1', 'gpu/a1', 'gpu/a2'] } }));
    expect(titles(section('Codey'))).toEqual(['另一台机器', '重写侧栏', '侧栏测试']);
  });

  it('says why there is nothing to show', () => {
    const { store } = renderSidebar(createStore({ nodesLoaded: false }));
    const tree = screen.getByRole('navigation', { name: '项目和会话' });
    expect(tree.textContent).toBe('正在读取机器列表…');
    act(() => { store.setState({ nodesLoaded: true, nodesError: '超时' }); });
    expect(tree.textContent).toBe('机器列表读取失败：超时');
    act(() => { store.setState({ nodesError: '', nodeIds: [] }); });
    expect(tree.textContent).toBe('当前账号还没有可用的 Workspace 机器。');
  });
});

describe('pinned sessions', () => {
  const old = session('gpu', 'old', '/work/codey', { projectId: 'codey', title: '很早的会话', outsideListing: true, time: NOW - 40 * 24 * 60 * MINUTE });

  it('stand first in the user\'s order, each with those under it, and not among the recent ones', () => {
    renderSidebar(createStore({
      sessionsByKey: byKey([...SESSIONS, old]),
      pinnedKeys: ['gpu/old', 'mac/c1', 'gpu/a1', 'gpu/a2'],
    }));
    const pinned = section('置顶');
    expect(titles(pinned)).toEqual(['很早的会话', '散落的会话', '重写侧栏', '侧栏测试']);
    expect(row(pinned, '很早的会话').querySelector('.wb-session-time')?.textContent).toBe('Codey');
    expect(row(pinned, '重写侧栏').querySelector('.wb-session-meta')?.textContent).toBe('GPU 机器 · codey · 6m');
    expect(titles(section('最近会话'))).toEqual(['另一台机器']);
    // A session read on its own shows in 置顶 only.
    expect(titles(section('Codey'))).toEqual(['重写侧栏', '侧栏测试', '另一台机器']);
  });

  it('keep a row to unpin one that is gone, and a note for one whose machine is being read', async () => {
    const { actions } = renderSidebar(createStore({
      pinnedKeys: ['gone/x', 'mac/y'],
      pinStates: { 'gone/x': { missing: '这台机器已不在账号中' }, 'mac/y': { note: '正在读取 MacBook…' } },
    }));
    const pinned = section('置顶');
    expect(row(pinned, '这台机器已不在账号中').querySelector('.wb-session-meta')?.textContent).toBe('gone · x');
    expect(pinned.textContent).toContain('正在读取 MacBook…');
    await act(async () => fireEvent.click(within(pinned).getByRole('button', { name: '这台机器已不在账号中：会话操作' })));
    await act(async () => fireEvent.click(screen.getByRole('menuitem', { name: '取消置顶' })));
    expect(actions.unpinSessions).toHaveBeenCalledWith(['gone/x']);
  });

  it('are left out when there is nothing to show of them', () => {
    renderSidebar(createStore({ pinnedKeys: ['mac/archived'] }));
    expect(hasSection('置顶')).toBe(false);
  });
});

describe('shared sessions', () => {
  const grant = { id: 'g1', session: { address: 'codey://far/s9', provider: 'codex', title: '别人的会话' }, owner: 'alice', mode: 'confirm' as const, access: 'chat' as const, expiresAt: null };
  const mine = { id: 'g2', session: { address: 'codey://gpu/a1', provider: 'claude', title: '旧名字' }, user: 'bob', mode: 'auto' as const, expiresAt: null };

  it('open the shared page, and the dialog that manages the user\'s own', () => {
    const { actions } = renderSidebar(createStore({ sharedWithMe: [grant], sharedByMe: [mine, { ...mine, id: 'g3', user: 'carol' }] }));
    const others = section('他人共享');
    expect(others.querySelector('.wb-session-meta')?.textContent).toBe('alice · 可看历史 · 对方确认后交给 agent · 不过期');
    fireEvent.click(others.querySelector('.wb-session')!);
    expect(actions.openShared).toHaveBeenCalledWith(grant);
    const own = section('我共享的');
    // One row for the session, with its name of today.
    expect(titles(own)).toEqual(['重写侧栏']);
    expect(own.querySelector('.wb-session-meta')?.textContent).toBe('共享给 bob、carol');
    fireEvent.click(within(own).getByRole('button', { name: '重写侧栏：管理共享' }));
    expect(actions.openDialog).toHaveBeenCalledWith({ kind: 'share', nodeId: 'gpu', sessionId: 'a1', title: '重写侧栏' });
  });
});

describe('the menu of a session another user shared', () => {
  const session = { address: `codey://n-${'a'.repeat(24)}/s9`, provider: 'codex', title: '别人的会话' };
  const grant = { id: 'g1', session, owner: 'alice', mode: 'confirm' as const, access: 'chat' as const, expiresAt: null };
  const items = () => screen.getAllByRole('menuitem').map((item) => item.querySelector('.wb-menu-label, span')?.textContent ?? item.textContent);

  it('opens it and copies its Codey ID, from ⋯ or a right-click', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { writeText } }));
    const { actions } = renderSidebar(createStore({ sharedWithMe: [grant] }));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '别人的会话：会话操作' })));
    expect(items()).toEqual(['打开', '新标签页打开', '复制 Codey 会话 ID']);
    await act(async () => fireEvent.click(screen.getByRole('menuitem', { name: /复制 Codey 会话 ID/ })));
    expect(writeText).toHaveBeenCalledWith(session.address);
    expect(screen.getByRole('menuitem', { name: /已复制 Codey 会话 ID/ }).textContent).toContain(session.address);
    vi.unstubAllGlobals();

    await act(async () => fireEvent.contextMenu(section('他人共享').querySelector('.wb-session')!));
    await act(async () => fireEvent.click(screen.getByRole('menuitem', { name: '打开' })));
    expect(actions.openShared).toHaveBeenCalledWith(grant);
  });

  it('of one that only takes messages, writes to it', async () => {
    renderSidebar(createStore({ sharedWithMe: [{ ...grant, access: 'message' as const }] }));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '别人的会话：会话操作' })));
    expect(items()).toEqual(['发消息…', '复制 Codey 会话 ID']);
  });
});

describe('search', () => {
  it('finds sessions by title, ID, machine and repository, with everything unfolded', () => {
    renderSidebar(createStore({
      pinnedKeys: ['mac/c1'],
      sidebarCollapsedSections: { 'wp:codey': true, 'children:gpu/a1': true, pinned: true },
    }));
    search('侧栏测试');
    expect(hasSection('最近会话')).toBe(false);
    // The parent of a match stays, so the match keeps its place.
    expect(titles(section('Codey'))).toEqual(['重写侧栏', '侧栏测试']);
    expect(hasSection('空项目')).toBe(false);
    expect(hasSection('置顶')).toBe(false);
    search('NOTES');
    expect(titles(section('置顶'))).toEqual(['散落的会话']);
    expect(titles(section('未归类'))).toEqual(['散落的会话']);
    search('b1');
    expect(titles(section('Codey'))).toEqual(['另一台机器']);
    search('codey');
    expect(titles(section('Codey'))).toEqual(['重写侧栏', '侧栏测试', '另一台机器']);
  });

  it('says when nothing matches, and is cleared with Escape or its button', () => {
    const { store } = renderSidebar();
    search('没有这个');
    expect(screen.getByText('没有匹配的项目、机器、目录或会话。试试更短的关键词，或清除搜索。').textContent).not.toBe('');
    const drawer = vi.fn();
    document.addEventListener('keydown', drawer);
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });
    document.removeEventListener('keydown', drawer);
    expect(store.getState().sidebarSearch).toBe('');
    // The drawer around it stays open.
    expect(drawer).not.toHaveBeenCalled();
    search('codey');
    fireEvent.click(screen.getByRole('button', { name: '清除搜索' }));
    expect(store.getState().sidebarSearch).toBe('');
  });

  it('offers the command palette while it is empty', () => {
    const onOpenCommandPalette = vi.fn();
    renderSidebar(createStore(), {}, { onOpenCommandPalette });
    const hint = screen.getByRole('button', { name: '打开命令面板' });
    expect(hint.textContent).toBe('Ctrl K');
    fireEvent.click(hint);
    expect(onOpenCommandPalette).toHaveBeenCalledTimes(1);
  });
});

describe('machines view', () => {
  it('lists every machine\'s repositories with their projects, and is remembered', () => {
    const store = createStore({
      repositories: [
        REPOSITORIES[0],
        { ...REPOSITORIES[1], isStarred: true, entries: [...REPOSITORIES[1].entries, { ...REPOSITORIES[1].entries[0], nodeProjectId: 'w', worktree: 'fix' }] },
        REPOSITORIES[2],
      ],
    });
    const { actions, unmount } = renderSidebar(store);
    fireEvent.click(screen.getByRole('button', { name: /^机器/ }));
    expect(window.localStorage.getItem('codey.workbench.view.v1')).toBe('machines');
    expect(hasSection('项目')).toBe(false);
    const mac = section('MacBook');
    expect(within(mac).getAllByRole('region').map((item) => item.getAttribute('aria-label'))).toEqual(['★ codey', 'notes']);
    expect(within(mac).getByTitle('1 个 worktree').textContent).toBe('1');
    expect(row(mac, '另一台机器').querySelector('.wb-chip')?.textContent).toBe('Codey');

    fireEvent.click(within(mac).getByRole('button', { name: 'MacBook 的 Workspace 和它自带的侧栏' }));
    expect(actions.openMachine).toHaveBeenCalledWith('mac');
    fireEvent.click(within(mac).getByRole('button', { name: '重新扫描 MacBook' }));
    expect(actions.rescan).toHaveBeenCalledWith('mac');
    fireEvent.click(within(section('notes')).getByRole('button', { name: '新建会话' }));
    expect(actions.startNewSession).toHaveBeenCalledWith({ repositoryKey: 'g:mac:/work/notes' });

    // The phone's drawer takes the sidebar away and brings it back as it was.
    unmount();
    renderSidebar(store);
    expect(hasSection('MacBook')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '← 项目' }));
    expect(hasSection('项目')).toBe(true);
  });

  it('is all there is on a Portal without projects', () => {
    renderSidebar(createStore({ projectsSupported: false, projectIds: [], projectsById: {} }));
    expect(hasSection('项目')).toBe(false);
    expect(hasSection('GPU 机器')).toBe(true);
    expect(screen.queryAllByText('按机器浏览').length).toBe(0);
  });
});

describe('ticking sessions', () => {
  const start = (values: Partial<WorkbenchActions> = {}) => {
    const view = renderSidebar(createStore({ sidebarCollapsedSections: ONLY_PROJECTS }), values);
    fireEvent.click(within(section('Codey')).getByRole('button', { name: '选择会话' }));
    return view;
  };
  const checks = () => within(section('Codey')).queryAllByRole('checkbox').map((box) => box.getAttribute('aria-checked'));
  const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

  it('ticks rows, all of them, and none', () => {
    const { store } = start();
    expect(checks()).toEqual(['false', 'false', 'false']);
    expect(screen.getByRole('button', { name: '归档' }).hasAttribute('disabled')).toBe(true);
    fireEvent.click(within(section('Codey')).getAllByRole('checkbox')[2]);
    expect(checks()).toEqual(['false', 'false', 'true']);
    expect(screen.getByText('已选 1 个').textContent).not.toBe('');
    press('全选');
    expect(checks()).toEqual(['true', 'true', 'true']);
    press('清除选择');
    expect(checks()).toEqual(['false', 'false', 'false']);
    // A folded row cannot be ticked.
    act(() => { store.setState({ sidebarCollapsedSections: { ...ONLY_PROJECTS, 'children:gpu/a1': true } }); });
    press('全选');
    expect(screen.getByText('已选 2 个').textContent).not.toBe('');
    press('取消');
    expect(checks()).toEqual([]);
  });

  it('archives, and ticks again what was not archived', async () => {
    const archiveSessions = vi.fn(async () => ['mac/b1']);
    start({ archiveSessions });
    press('全选');
    await act(async () => press('归档'));
    expect(archiveSessions).toHaveBeenCalledWith(['gpu/a1', 'gpu/a2', 'mac/b1'], undefined);
    expect(checks()).toEqual(['false', 'false', 'true']);
    await act(async () => press('归档但不记忆'));
    expect(archiveSessions).toHaveBeenLastCalledWith(['mac/b1'], { withoutMemory: true });
  });

  it('pins, moves and deletes', async () => {
    const { actions, store } = start();
    press('全选');
    await act(async () => press('置顶'));
    expect(actions.pinSessions).toHaveBeenCalledWith(['gpu/a1', 'gpu/a2', 'mac/b1']);
    expect(checks()).toEqual([]);

    fireEvent.click(within(section('Codey')).getByRole('button', { name: '选择会话' }));
    press('全选');
    press('移到项目…');
    const move = store.getState().dialog;
    expect(move?.kind === 'move' && move.keys.length).toBe(3);
    // Still ticked until they are moved, for the dialog may be cancelled.
    expect(checks().length).toBe(3);
    act(() => { if (move?.kind === 'move') move.onMoved?.(); });
    expect(checks()).toEqual([]);

    act(() => { store.setState({ dialog: null }); });
    fireEvent.click(within(section('Codey')).getByRole('button', { name: '选择会话' }));
    press('全选');
    press('永久删除…');
    const remove = store.getState().dialog;
    act(() => { if (remove?.kind === 'delete') remove.onDone?.(['gpu/a1']); });
    expect(checks()).toEqual(['true', 'false', 'false']);
  });

  it('is left with Escape, except for a dialog\'s', () => {
    const { store } = start();
    act(() => { store.setState({ dialog: { kind: 'inbox' } }); });
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(checks().length).toBe(3);
    act(() => { store.setState({ dialog: null }); });
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(checks()).toEqual([]);
  });

  it('is offered for 置顶, one list at a time', () => {
    renderSidebar(createStore({ pinnedKeys: ['mac/c1'], sidebarCollapsedSections: ONLY_PROJECTS }));
    fireEvent.click(within(section('Codey')).getByRole('button', { name: '选择会话' }));
    fireEvent.click(screen.getByRole('button', { name: '选择置顶的会话' }));
    expect(checks()).toEqual([]);
    expect(within(section('置顶')).getAllByRole('checkbox').length).toBe(1);
    expect(within(section('置顶')).getByRole('button', { name: '取消置顶' }).hasAttribute('disabled')).toBe(true);
  });

  it('starts from a project\'s menu, unfolding its list', async () => {
    renderSidebar(createStore({ sidebarCollapsedSections: { ...ONLY_PROJECTS, 'wp:codey': true } }));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Codey：更多操作' })));
    await act(async () => fireEvent.click(screen.getByRole('menuitem', { name: /选择会话/ })));
    expect(checks().length).toBe(3);
  });
});

describe('dragging', () => {
  /** A row's own box, so a drop can be told above or below its middle. */
  const drop = (from: HTMLElement, onto: HTMLElement, clientY = 0) => {
    const dataTransfer = { setData: vi.fn(), effectAllowed: '', dropEffect: '' };
    vi.spyOn(onto, 'getBoundingClientRect').mockReturnValue({ top: 100, height: 40, bottom: 140, left: 0, right: 200 } as DOMRect);
    fireEvent.dragStart(from, { dataTransfer });
    expect(from.classList.contains('is-dragging')).toBe(true);
    const over = new MouseEvent('dragover', { bubbles: true, cancelable: true, clientY });
    Object.assign(over, { dataTransfer });
    fireEvent(onto, over);
    const marked = [...document.querySelectorAll('.is-drop-before, .is-drop-after, .is-drop-into')]
      .map((element) => element.className.match(/is-drop-\w+/)?.[0]);
    const dropped = new MouseEvent('drop', { bubbles: true, cancelable: true, clientY });
    Object.assign(dropped, { dataTransfer });
    fireEvent(onto, dropped);
    fireEvent.dragEnd(from);
    expect(document.querySelectorAll('.is-dragging, .is-drop-before, .is-drop-after, .is-drop-into').length).toBe(0);
    return { marked };
  };
  const line = (name: string) => section(name).querySelector<HTMLElement>('.wb-sb-line')!;

  beforeEach(() => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('pointer: fine'), addEventListener: () => {}, removeEventListener: () => {} }));
  });

  it('reorders a project\'s sessions, its repositories and the projects', () => {
    const { actions } = renderSidebar(createStore({
      sidebarCollapsedSections: { recent: true },
      repositories: [REPOSITORIES[0], REPOSITORIES[2], repository('mac', '/work/zoo', [])],
    }));
    const project = section('Codey');
    expect(drop(row(project, '另一台机器'), row(project, '重写侧栏'), 105).marked).toEqual(['is-drop-before']);
    expect(actions.saveOrder).toHaveBeenLastCalledWith('wp:codey', ['gpu/a2', 'mac/b1', 'gpu/a1']);
    drop(line('Codey'), line('空项目'), 135);
    expect(actions.saveOrder).toHaveBeenLastCalledWith('projects', ['empty', 'codey']);
    drop(line('zoo'), line('notes'), 105);
    expect(actions.saveOrder).toHaveBeenLastCalledWith('n:mac', ['/work/zoo', '/work/notes']);
  });

  it('moves a session into a project and out of all of them', () => {
    const { actions } = renderSidebar();
    expect(drop(row(section('最近会话'), '重写侧栏'), line('空项目')).marked).toEqual(['is-drop-into']);
    expect(actions.moveSessions).toHaveBeenLastCalledWith(['gpu/a1'], 'empty');
    const ungrouped = section('未归类').querySelector<HTMLElement>('.wb-sb-section-line')!;
    drop(row(section('Codey'), '重写侧栏'), ungrouped);
    expect(actions.moveSessions).toHaveBeenLastCalledWith(['gpu/a1'], null);
    // Where it already is, nothing happens.
    expect(drop(row(section('最近会话'), '重写侧栏'), line('Codey')).marked).toEqual([]);
    expect(actions.moveSessions).toHaveBeenCalledTimes(2);
  });

  it('pins by dropping, first or beside another pin', () => {
    const { actions } = renderSidebar(createStore({ pinnedKeys: ['mac/c1'] }));
    drop(row(section('Codey'), '重写侧栏'), section('置顶').querySelector<HTMLElement>('.wb-sb-section-line')!);
    expect(actions.dropPin).toHaveBeenLastCalledWith('gpu/a1', {});
    drop(row(section('Codey'), '另一台机器'), row(section('置顶'), '散落的会话'), 135);
    expect(actions.dropPin).toHaveBeenLastCalledWith('mac/b1', { after: 'mac/c1' });
  });

  it('adds a repository\'s directory to a project, and says when that fails', async () => {
    const addProjectDirectory = vi.fn(async () => { throw new Error('目录太多'); });
    const { actions } = renderSidebar(createStore(), { addProjectDirectory });
    await act(async () => { drop(line('notes'), line('空项目')); });
    expect(addProjectDirectory).toHaveBeenCalledWith('empty', { nodeId: 'mac', path: '/work/notes' }, { name: 'notes' });
    expect(actions.notify).toHaveBeenCalledWith('没有完成：目录太多', 'error');
  });

  it('keeps the rows as they were until the drag ends', () => {
    const { store } = renderSidebar(createStore({ sidebarCollapsedSections: ONLY_PROJECTS }));
    const dragged = row(section('Codey'), '另一台机器');
    fireEvent.dragStart(dragged, { dataTransfer: { setData: vi.fn() } });
    act(() => {
      store.setState(({ sessionsByKey }) => ({
        sessionsByKey: { ...sessionsByKey, 'mac/b1': { ...sessionsByKey['mac/b1'], projectId: null } },
      }));
    });
    expect(titles(section('Codey')).length).toBe(3);
    fireEvent.dragEnd(dragged);
    expect(titles(section('Codey'))).toEqual(['重写侧栏', '侧栏测试']);
  });

  it('does not start from a row\'s own button, nor on a touch screen', () => {
    const { unmount } = renderSidebar();
    const button = within(section('Codey')).getByRole('button', { name: '另一台机器：会话操作' });
    fireEvent.pointerDown(button);
    const event = new Event('dragstart', { bubbles: true, cancelable: true });
    fireEvent(row(section('Codey'), '另一台机器'), event);
    expect(event.defaultPrevented).toBe(true);
    unmount();
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }));
    renderSidebar();
    expect(row(section('Codey'), '另一台机器').getAttribute('draggable')).toBe('false');
  });

  it('scrolls faster the nearer the pointer is to the tree\'s edge', () => {
    const box = { left: 0, right: 200, top: 100, bottom: 500, height: 400 };
    expect(dragScrollStep(box, { x: 100, y: 300 })).toBe(0);
    expect(dragScrollStep(box, { x: 300, y: 100 })).toBe(0);
    expect(dragScrollStep(box, { x: 100, y: 147 })).toBe(-1);
    expect(dragScrollStep(box, { x: 100, y: 60 })).toBe(-14);
    expect(dragScrollStep(box, { x: 100, y: 500 })).toBe(14);
  });
});

describe('header', () => {
  it('says how the machines are and rescans them', () => {
    const store = createStore({
      nodeIds: ['gpu', 'mac', 'old'],
      nodesById: { gpu: machine('gpu', 'GPU 机器'), mac: machine('mac', 'MacBook'), old: machine('old', '旧机器', { listing: 'error' }) },
    });
    const { actions } = renderSidebar(store);
    expect(document.querySelector('.wb-sb-status')?.textContent).toBe('2/3 台机器在线 · 1 台不可用');
    fireEvent.click(screen.getByRole('button', { name: '重新扫描全部机器' }));
    expect(actions.rescan).toHaveBeenCalledWith();
    act(() => { store.setState(({ nodesById }) => ({ nodesById: { ...nodesById, gpu: machine('gpu', 'GPU 机器', { syncing: true }) } })); });
    expect(document.querySelector('.wb-sb-status')?.textContent).toContain('正在扫描新会话…');
    expect(screen.getByRole('button', { name: '重新扫描全部机器' }).hasAttribute('disabled')).toBe(true);
  });

  it('counts what needs the user, and leads to other users\' messages', () => {
    const store = createStore({
      overview: { entries: [activity('gpu/a1', { state: 'waiting' })], unwatched: [activity('mac/b1', { state: 'waiting' })] },
      inbox: [{ id: 'm1' }],
    });
    const { actions } = renderSidebar(store);
    const overview = screen.getByRole('button', { name: /待处理/ });
    expect(within(overview).getByTitle('2 项等你处理').textContent).toBe('2');
    expect(overview.getAttribute('aria-current')).toBe('page');
    fireEvent.click(overview);
    expect(actions.openOverview).toHaveBeenCalledWith();
    expect(screen.getByText('1 条其他用户的消息等待你确认').textContent).not.toBe('');
    fireEvent.click(screen.getByRole('button', { name: '查看' }));
    expect(actions.openDialog).toHaveBeenCalledWith({ kind: 'inbox' });
    act(() => { store.setState({ inbox: [], overview: { entries: [activity('gpu/a1', { turnEndedAt: NOW })], unwatched: [] } }); });
    expect(within(overview).getByTitle('1 个待看会话').textContent).toBe('1');
  });
});

describe('footer', () => {
  it('opens settings, reloads the page and names the account', () => {
    const { actions } = renderSidebar(createStore(), {}, { principal: { username: 'zheng' } });
    expect(document.querySelector('.wb-account')?.getAttribute('data-initial')).toBe('Z');
    expect(screen.getByText('zheng').textContent).toBe('zheng');
    expect(screen.getByRole('button', { name: /^机器/ }).textContent).toBe('机器2/2');
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    expect(actions.openOverview).toHaveBeenCalledWith('settings');
    fireEvent.click(screen.getByRole('button', { name: '刷新页面' }));
    expect(actions.reloadPage).toHaveBeenCalledTimes(1);
  });

  it('hides settings and what needs the user on a Portal without session activity', () => {
    renderSidebar(createStore({ activitySupported: false }));
    expect(screen.queryAllByRole('button', { name: '设置' }).length).toBe(0);
    expect(screen.queryAllByRole('button', { name: /待处理/ }).length).toBe(0);
    expect(screen.queryAllByRole('button', { name: 'Codey 的项目页' }).length).toBe(0);
  });

  it('says when signing out failed', async () => {
    const logout = vi.fn(async () => { throw new Error('网络错误'); });
    renderSidebar(createStore(), { logout });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '退出' })));
    expect(screen.getByRole('button', { name: '退出失败，请重试' }).hasAttribute('disabled')).toBe(false);
  });

  it('goes back to the classic page at what is on screen when it is pressed', () => {
    let page = '/workbench?legacy=1';
    renderSidebar(createStore(), {}, { legacyUrl: () => page });
    const toggle = screen.getByRole('switch', { name: /新版界面/ });
    page = '/workbench?legacy=1&node=gpu&session=a1';
    toggle.addEventListener('click', (event) => event.preventDefault());
    fireEvent.click(toggle);
    expect(toggle.getAttribute('href')).toBe(page);
    expect(document.cookie).toContain('codey_workbench_shell=legacy');
  });
});

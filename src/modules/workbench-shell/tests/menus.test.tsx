import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WorkbenchActionsContext } from '@/modules/workbench-shell/actions';
import type { WorkbenchActions } from '@/modules/workbench-shell/actions';
import { WorkbenchMenuProvider, useWorkbenchMenus } from '@/modules/workbench-shell/menus';
import type { MenuAt, WorkbenchMenus } from '@/modules/workbench-shell/menus';
import { WorkbenchStoreContext, createWorkbenchStore } from '@/modules/workbench-shell/store';
import type { WorkbenchSessionSummary, WorkbenchStore, WorkbenchStoreState } from '@/modules/workbench-shell/store';

const NODE = 'n-0123456789abcdef01234567';
const KEY = `${NODE}/s-1`;

function session(id: string, values: Partial<WorkbenchSessionSummary> = {}): WorkbenchSessionSummary {
  return { key: `${NODE}/${id}`, nodeId: NODE, sessionId: id, title: `会话标题 ${id}`, provider: 'claude', projectId: 'p-1', ...values };
}

function createStore(values: Partial<WorkbenchStoreState> = {}): WorkbenchStore {
  return createWorkbenchStore({
    nodeIds: [NODE],
    nodesById: { [NODE]: { id: NODE, name: '开发机', online: true, listing: 'ready' } },
    projectIds: ['p-1', 'p-2'],
    projectsById: {
      'p-1': { id: 'p-1', name: 'Codey', directories: [{ nodeId: NODE, path: '/work/codey' }] },
      'p-2': { id: 'p-2', name: '空项目', directories: [] },
    },
    repositories: [{
      key: `g:${NODE}:/work/codey`,
      nodeId: NODE,
      groupKey: '/work/codey',
      name: 'codey',
      path: '/work/codey',
      isStarred: false,
      entries: [],
      mainEntry: 0,
      sessionKeys: [KEY],
      total: 1,
      time: 0,
      covered: true,
    }],
    sessionsByKey: { [KEY]: session('s-1') },
    projectsSupported: true,
    activitySupported: true,
    ...values,
  });
}

/** Every action as a mock; the ones that answer say "nothing". */
function createActions(values: Partial<WorkbenchActions> = {}): WorkbenchActions {
  const known: Record<string, unknown> = {
    pinnedBy: vi.fn(() => null),
    unwatchedAbove: vi.fn(() => []),
    descendantsOf: vi.fn(() => []),
    readProviderSessionId: vi.fn(async () => ({ id: 'claude-uuid' })),
    ...values,
  };
  return new Proxy(known, {
    get: (target, name: string) => (target[name] ??= vi.fn(async () => undefined)),
  }) as unknown as WorkbenchActions;
}

let menus: WorkbenchMenus;

function MenuUser() {
  const opened = useWorkbenchMenus();
  useEffect(() => { menus = opened; }, [opened]);
  return <button type="button">更多</button>;
}

function renderMenus(store = createStore(), actions = createActions()) {
  render(
    <WorkbenchStoreContext.Provider value={store}>
      <WorkbenchActionsContext.Provider value={actions}>
        <WorkbenchMenuProvider>
          <MenuUser />
          <div data-testid="elsewhere" />
        </WorkbenchMenuProvider>
      </WorkbenchActionsContext.Provider>
    </WorkbenchStoreContext.Provider>,
  );
  return { store, actions, anchor: screen.getByRole('button', { name: '更多' }) };
}

async function open(read: (at: MenuAt) => void, at: MenuAt = {}): Promise<void> {
  await act(async () => read(at));
}

function labels(): string[] {
  return screen.queryAllByRole('menuitem').map((item) => item.querySelector('.wb-menu-label')?.textContent ?? '');
}

const writeText = vi.fn(async () => {});

beforeEach(() => {
  writeText.mockClear();
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
});

afterEach(() => {
  Reflect.deleteProperty(navigator, 'clipboard');
});

describe('session menu', () => {
  it('offers what the classic menu does, in its order', async () => {
    renderMenus();
    await open((at) => menus.openSessionMenu(KEY, at));
    const menu = screen.getByRole('menu', { name: '会话标题 s-1' });
    expect(menu.querySelector('.wb-menu-detail')?.textContent).toBe('开发机 · Claude 会话');
    expect(labels()).toEqual([
      '打开', '新标签页打开', '重命名', '复制 Claude 会话 ID', '复制 Codey 会话 ID', '共享给其他用户…', 'Fork 会话',
      '置顶', '取消关注', '移到其他项目…', '移出「Codey」', '归档', '归档但不记忆', '永久删除…',
    ]);
  });

  it('follows what the session is: detaching, no fork, no project, another machine kind', async () => {
    const key = 'plain/s-9';
    const store = createStore({
      nodesById: { plain: { id: 'plain', name: '旧机器', online: true } },
      sessionsByKey: {
        [key]: { ...session('s-9'), key, nodeId: 'plain', provider: 'cursor', projectId: null, desktopOwned: true, parentSessionId: 's-1' },
      },
    });
    renderMenus(store, createActions({ descendantsOf: vi.fn(() => ['plain/s-10']) }));
    await open((at) => menus.openSessionMenu(key, at));
    expect(labels()).toEqual([
      '打开', '新标签页打开', '重命名', '复制 Cursor 会话 ID', '脱离桌面端', '脱离父会话',
      '置顶', '取消关注', '加入项目…', '归档', '归档但不记忆', '永久删除…',
    ]);
    expect(screen.getByText('连同子会话放到左栏最上面的「置顶」里').textContent).not.toBe('');
  });

  it('forks a Copilot session only on a machine that runs Copilot itself', async () => {
    const sessionsByKey = { [KEY]: session('s-1', { provider: 'copilot' }) };
    const store = createStore({ sessionsByKey });
    renderMenus(store);
    await open((at) => menus.openSessionMenu(KEY, at));
    expect(screen.getByRole('menu', { name: '会话标题 s-1' }).querySelector('.wb-menu-detail')?.textContent).toBe('开发机 · GitHub Copilot 会话');
    expect(labels()).not.toContain('Fork 会话');

    act(() => store.setState({ nodesById: { [NODE]: { id: NODE, name: '开发机', online: true, listing: 'ready', copilotIsNative: true } } }));
    await open((at) => menus.openSessionMenu(KEY, at));
    expect(labels()).toContain('Fork 会话');
  });

  it('says which pin holds a session, and undoes pinning and unwatching', async () => {
    const parent = session('s-0', { title: '父会话' });
    const store = createStore({ sessionsByKey: { [KEY]: session('s-1'), [parent.key]: parent } });
    const actions = createActions({ pinnedBy: vi.fn(() => parent.key), unwatchedAbove: vi.fn(() => [parent.key]) });
    renderMenus(store, actions);
    await open((at) => menus.openSessionMenu(KEY, at));
    expect(screen.getByRole('menuitem', { name: /取消置顶/ }).textContent).toContain('随「父会话」置顶，会一起取消');
    expect(screen.getByRole('menuitem', { name: /恢复关注/ }).textContent).toContain('它的父会话取消了关注，会一起恢复');
    await act(async () => fireEvent.click(screen.getByRole('menuitem', { name: /取消置顶/ })));
    expect(actions.unpinSessions).toHaveBeenCalledWith([KEY]);
    expect(labels()).toEqual([]);
  });

  it('leaves out what needs projects on a Portal without them', async () => {
    renderMenus(createStore({ projectsSupported: false }));
    await open((at) => menus.openSessionMenu(KEY, at));
    expect(labels().filter((label) => /置顶|关注|项目|移出/.test(label))).toEqual([]);
  });

  it('runs an item with the dialog or action it names', async () => {
    const { actions } = renderMenus();
    const run = async (name: RegExp) => {
      await open((at) => menus.openSessionMenu(KEY, at));
      await act(async () => fireEvent.click(screen.getByRole('menuitem', { name })));
    };
    await run(/^打开/);
    expect(actions.openSession).toHaveBeenCalledWith(NODE, 's-1');
    await run(/重命名/);
    expect(actions.openDialog).toHaveBeenLastCalledWith({ kind: 'rename', key: KEY });
    await run(/共享给/);
    expect(actions.openDialog).toHaveBeenLastCalledWith({ kind: 'share', nodeId: NODE, sessionId: 's-1', title: '会话标题 s-1' });
    await run(/移到其他项目/);
    expect(actions.openDialog).toHaveBeenLastCalledWith({ kind: 'move', keys: [KEY] });
    await run(/永久删除/);
    expect(actions.openDialog).toHaveBeenLastCalledWith({ kind: 'delete', keys: [KEY] });
    await run(/移出「/);
    expect(actions.moveSessions).toHaveBeenCalledWith([KEY], null);
    await run(/归档但不记忆/);
    expect(actions.archiveSessions).toHaveBeenCalledWith([KEY], { withoutMemory: true });
  });

  it('reads the provider ID as the menu opens, and copies it without closing', async () => {
    renderMenus();
    await open((at) => menus.openSessionMenu(KEY, at));
    const item = screen.getByRole('menuitem', { name: /复制 Claude 会话 ID/ });
    expect(item.textContent).toContain('claude-uuid');
    await act(async () => fireEvent.click(item));
    expect(writeText).toHaveBeenCalledWith('claude-uuid');
    expect(item.textContent).toContain('已复制 Claude 会话 ID');
    const codey = screen.getByRole('menuitem', { name: /复制 Codey 会话 ID/ });
    await act(async () => fireEvent.click(codey));
    expect(writeText).toHaveBeenLastCalledWith(`codey://${NODE}/s-1`);
    expect(codey.textContent).toContain('已复制 Codey 会话 ID');
  });

  it('reads the provider ID again after a failure', async () => {
    const readProviderSessionId = vi.fn<WorkbenchActions['readProviderSessionId']>()
      .mockResolvedValueOnce({ error: '机器没有响应' })
      .mockResolvedValueOnce({ id: 'later' });
    renderMenus(createStore(), createActions({ readProviderSessionId }));
    await open((at) => menus.openSessionMenu(KEY, at));
    const item = screen.getByRole('menuitem', { name: /读取 Claude 会话 ID 失败/ });
    expect(item.textContent).toContain('机器没有响应，点此重试');
    await act(async () => fireEvent.click(item));
    expect(item.textContent).toBe('复制 Claude 会话 IDlater');
    expect(writeText).not.toHaveBeenCalled();
  });

  it('reads a session only its activity knows, then shows its menu', async () => {
    const key = `${NODE}/s-old`;
    const store = createStore({ activityByKey: { [key]: { key, nodeId: NODE, sessionId: 's-old', state: 'idle' } } });
    let finish: (loaded: boolean) => void = () => {};
    const loadSession = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve; }));
    renderMenus(store, createActions({ loadSession }));
    await open((at) => menus.openSessionMenu(key, at));
    expect(labels()).toEqual(['正在读取会话…']);
    store.setState((state) => ({ sessionsByKey: { ...state.sessionsByKey, [key]: session('s-old') } }));
    await act(async () => finish(true));
    expect(labels()).toContain('重命名');
  });

  it('offers the session ID and another try when it cannot be read, but not once closed', async () => {
    const key = `${NODE}/s-old`;
    const store = createStore({ activityByKey: { [key]: { key, nodeId: NODE, sessionId: 's-old', state: 'idle' } } });
    const loadSession = vi.fn(async () => false);
    renderMenus(store, createActions({ loadSession }));
    await open((at) => menus.openSessionMenu(key, at));
    expect(labels()).toEqual(['复制 Codey 会话 ID', '读取会话失败，重试']);
    await act(async () => fireEvent.click(screen.getByRole('menuitem', { name: /重试/ })));
    expect(loadSession).toHaveBeenCalledTimes(2);

    let finish: (loaded: boolean) => void = () => {};
    loadSession.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await open((at) => menus.openSessionMenu(key, at));
    act(() => menus.closeMenu());
    await act(async () => finish(false));
    expect(labels()).toEqual([]);
  });

  it('lets a pinned or unwatched session that cannot be shown leave its list', async () => {
    const key = `${NODE}/gone`;
    const { actions } = renderMenus(createStore({ pinnedKeys: [key], unwatchedKeys: [key] }));
    await open((at) => menus.openSessionMenu(key, at));
    expect(screen.getByRole('menu').querySelector('.wb-menu-title')?.textContent).toBe('置顶的会话');
    expect(labels()).toEqual(['取消置顶', '恢复关注']);
    await act(async () => fireEvent.click(screen.getByRole('menuitem', { name: /恢复关注/ })));
    expect(actions.rewatchSession).toHaveBeenCalledWith(key);
  });
});

describe('project and repository menus', () => {
  it('starts sessions, ticks them, opens the page and edits a project', async () => {
    const { actions } = renderMenus();
    const onSelect = vi.fn();
    await open((at) => menus.openProjectMenu('p-1', at, { onSelect }));
    expect(labels()).toEqual(['新建会话', '选择会话', '项目页', '编辑项目…']);
    await act(async () => fireEvent.click(screen.getByRole('menuitem', { name: /选择会话/ })));
    expect(onSelect).toHaveBeenCalledTimes(1);
    await open((at) => menus.openProjectMenu('p-2', at, { onSelect }));
    expect(labels()).toEqual(['项目页', '编辑项目…']);
    await act(async () => fireEvent.click(screen.getByRole('menuitem', { name: /编辑项目/ })));
    expect(actions.openDialog).toHaveBeenCalledWith({ kind: 'project', projectId: 'p-2' });
  });

  it('files a repository\'s directory into projects and takes it out', async () => {
    const { actions } = renderMenus();
    const repositoryKey = `g:${NODE}:/work/codey`;
    await open((at) => menus.openRepositoryMenu(repositoryKey, at));
    expect(labels()).toEqual(['新建会话', '把目录加入项目…', '从「Codey」移除这个目录']);
    await act(async () => fireEvent.click(screen.getByRole('menuitem', { name: /移除这个目录/ })));
    expect(actions.removeProjectDirectory).toHaveBeenCalledWith('p-1', { nodeId: NODE, path: '/work/codey' });
    await open((at) => menus.openRepositoryMenu(repositoryKey, at));
    await act(async () => fireEvent.click(screen.getByRole('menuitem', { name: /新建会话/ })));
    expect(actions.startNewSession).toHaveBeenCalledWith({ repositoryKey });
  });
});

describe('menu popover', () => {
  it('moves with the arrow keys and gives the focus back on Escape', async () => {
    const { anchor } = renderMenus();
    const below = vi.fn();
    document.addEventListener('keydown', below);
    await open((at) => menus.openMenu({ title: '标题' }, [
      { label: '一' }, { label: '不可用', disabled: true }, 'separator', { label: '二' },
    ], at), { anchor });
    const [first, , second] = screen.getAllByRole('menuitem');
    expect(document.activeElement === first).toBe(true);
    expect(anchor.getAttribute('aria-expanded')).toBe('true');
    fireEvent.keyDown(first, { key: 'ArrowDown' });
    expect(document.activeElement === second).toBe(true);
    fireEvent.keyDown(second, { key: 'ArrowDown' });
    expect(document.activeElement === first).toBe(true);
    fireEvent.keyDown(first, { key: 'ArrowUp' });
    expect(document.activeElement === second).toBe(true);
    fireEvent.keyDown(second, { key: 'Escape' });
    expect(labels()).toEqual([]);
    expect(document.activeElement === anchor).toBe(true);
    expect(anchor.getAttribute('aria-expanded')).toBe('false');
    expect(below).not.toHaveBeenCalled();
    document.removeEventListener('keydown', below);
  });

  it('closes from its own button, from outside, and when the page moves under it', async () => {
    const { anchor } = renderMenus();
    const show = () => open((at) => menus.openMenu(null, [{ label: '一' }], at), { anchor });
    const isOpen = () => labels().length > 0;
    await show();
    await show();
    expect(isOpen()).toBe(false);
    await show();
    fireEvent.pointerDown(screen.getByRole('menuitem'));
    expect(isOpen()).toBe(true);
    fireEvent.pointerDown(screen.getByTestId('elsewhere'));
    expect(isOpen()).toBe(false);
    await show();
    // Another part of the page scrolls by itself, as a running chat does.
    fireEvent.scroll(screen.getByTestId('elsewhere'));
    expect(isOpen()).toBe(true);
    vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue({ top: -40, bottom: -10, right: 0 } as DOMRect);
    fireEvent.scroll(document);
    expect(isOpen()).toBe(false);
    await show();
    fireEvent(window, new Event('blur'));
    expect(isOpen()).toBe(false);
    await show();
    fireEvent(window, new Event('resize'));
    expect(isOpen()).toBe(false);
  });

  it('stays inside the window', async () => {
    renderMenus();
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 240, height: 300 } as DOMRect);
    await open((at) => menus.openMenu(null, [{ label: '一' }], at), { point: { x: window.innerWidth - 10, y: window.innerHeight - 10 } });
    const { style } = screen.getByRole('menu');
    expect(style.left).toBe(`${window.innerWidth - 248}px`);
    expect(style.top).toBe(`${window.innerHeight - 308}px`);
  });

  it('separates the parts of a menu', async () => {
    renderMenus();
    await open((at) => menus.openSessionMenu(KEY, at));
    expect(within(screen.getByRole('menu')).getAllByRole('separator').length).toBe(3);
  });
});

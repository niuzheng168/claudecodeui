import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WorkbenchActionsContext } from '@/modules/workbench-shell/actions';
import type { WorkbenchActions } from '@/modules/workbench-shell/actions';
import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import { WorkbenchDialogHost } from '@/modules/workbench-shell/dialogs';
import { WorkbenchStoreContext, createWorkbenchStore } from '@/modules/workbench-shell/store';
import type {
  WorkbenchDialog,
  WorkbenchProject,
  WorkbenchRepository,
  WorkbenchStoreState,
} from '@/modules/workbench-shell/store';
import { NodeTransportRegistryProvider } from '@/shared/transport';
import type { NodeTransportRegistry } from '@/shared/transport';

function repository(nodeId: string, name: string, overrides: Partial<WorkbenchRepository> = {}): WorkbenchRepository {
  const path = `/work/${name}`;
  return {
    key: `g:${nodeId}:${name}`, nodeId, groupKey: name, name, path, isStarred: false, mainEntry: 0, sessionKeys: [], total: 0, time: 0,
    covered: false,
    entries: [
      { nodeProjectId: name, path, name, worktree: '', hasMore: false, loadingMore: false, moreError: '' },
      { nodeProjectId: `${name}-w`, path: `${path}-w`, name, worktree: 'fix', hasMore: false, loadingMore: false, moreError: '' },
    ],
    ...overrides,
  };
}

const CODEY: WorkbenchProject = {
  id: 'p-codey', name: 'codey', home: 'codey', directories: [{ nodeId: 'gpu', path: '/home/me/codey', worktrees: ['/home/me/codey-w'] }],
};

function setup(
  dialog: WorkbenchDialog,
  { state = {}, actions: overrides = {}, nodeFetch = vi.fn() }: {
    state?: Partial<WorkbenchStoreState>;
    actions?: Partial<WorkbenchActions>;
    nodeFetch?: (nodeId: string, url: string, init: RequestInit) => Promise<Response>;
  } = {},
) {
  const store = createWorkbenchStore({
    nodeIds: ['gpu', 'vm', 'mac'],
    nodesById: {
      gpu: { id: 'gpu', name: 'GPU Box', online: true, available: true },
      vm: { id: 'vm', name: 'Build VM', online: true, available: true },
      mac: { id: 'mac', name: 'Mac', online: false, available: false },
    },
    projectIds: ['p-codey', 'p-docs'],
    projectsById: { 'p-codey': CODEY, 'p-docs': { id: 'p-docs', name: '文档', directories: [{ nodeId: 'gpu', path: '/work/docs' }] } },
    repositories: [repository('gpu', 'docs'), repository('vm', 'tools')],
    dialog,
    ...state,
  });
  const actions = {
    closeDialog: vi.fn(() => { store.setState({ dialog: null }); }),
    notify: vi.fn(),
    openOverview: vi.fn(),
    openProject: vi.fn(),
    saveProject: vi.fn(async (id: string | null, changes: Record<string, unknown>) =>
      ({ id: id ?? 'p-new', directories: [], ...changes }) as unknown as WorkbenchProject),
    deleteProject: vi.fn(async () => {}),
    discoverDirectory: vi.fn(async (directory: { nodeId: string; path: string }) =>
      ({ directories: [{ ...directory, worktrees: [`${directory.path}-w`] }], warning: '' })),
    addProjectDirectory: vi.fn(async () => {}),
    ...overrides,
  };
  const registry = {
    getTransport: (nodeId: string) => ({ fetch: (url: string, init: RequestInit) => nodeFetch(nodeId, url, init) }),
  } as unknown as NodeTransportRegistry;
  render(
    <NodeTransportRegistryProvider registry={registry}>
      <WorkbenchStoreContext.Provider value={store}>
        <WorkbenchActionsContext.Provider value={actions as unknown as WorkbenchActions}>
          <WorkbenchDialogHost portalApi={{} as PortalApiClient} />
        </WorkbenchActionsContext.Provider>
      </WorkbenchStoreContext.Provider>
    </NodeTransportRegistryProvider>,
  );
  return { store, actions };
}

const press = async (name: string | RegExp) => {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
};
const isDialogOpen = () => screen.queryAllByRole('dialog').length > 0;
const alertText = () => screen.queryAllByRole('alert').map((node) => node.textContent).join();
const directoryRows = () => within(screen.getByRole('group', { name: '目录' })).queryAllByRole('listitem').map((row) => row.textContent);

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  vi.stubGlobal('confirm', vi.fn(() => true));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('新建项目', () => {
  it('creates a project from known and typed directories, with their worktrees', async () => {
    const { actions } = setup({ kind: 'project', projectId: null });
    expect(screen.getByRole('dialog').textContent).toContain('也在「文档」中');
    fireEvent.change(screen.getByLabelText('搜索已知目录或机器'), { target: { value: 'build' } });
    expect(screen.queryAllByRole('button', { name: /^docs/ }).length).toBe(0);
    await press(/^tools/);
    expect(actions.discoverDirectory).toHaveBeenCalledWith({ nodeId: 'vm', path: '/work/tools' });
    screen.getByText('已加入 1 个目录，worktree 在后台关联。');
    expect(screen.queryAllByRole('button', { name: /^tools/ }).length).toBe(0);

    fireEvent.change(screen.getByLabelText('路径'), { target: { value: 'repo' } });
    await press('添加');
    expect(alertText()).toBe('请输入机器上的绝对路径');
    fireEvent.change(screen.getByLabelText('路径'), { target: { value: 'C:\\work\\repo' } });
    await press('添加');
    expect(directoryRows()).toEqual(['Build VM · /work/tools移除', 'GPU Box · C:\\work\\repo移除']);

    await press('创建');
    expect(alertText()).toBe('请填写项目名称');
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: ' 工具 ' } });
    await press('创建');
    expect(actions.saveProject).toHaveBeenCalledWith(null, {
      name: '工具',
      directories: [
        { nodeId: 'vm', path: '/work/tools', worktrees: ['/work/tools-w'] },
        { nodeId: 'gpu', path: 'C:\\work\\repo', worktrees: ['C:\\work\\repo-w'] },
      ],
    });
    expect(isDialogOpen()).toBe(false);
    expect(actions.openProject).not.toHaveBeenCalled();
  });

  it('keeps everything but 取消 off while a machine looks for worktrees', async () => {
    let answer: (value: { directories: Array<{ nodeId: string; path: string }>; warning: string }) => void = () => {};
    const { actions } = setup({ kind: 'project', projectId: null }, {
      actions: { discoverDirectory: () => new Promise((resolve) => { answer = resolve; }) },
    });
    await press(/^tools/);
    screen.getByText('正在查找同一仓库的 worktree…');
    expect((screen.getByRole('button', { name: '创建' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: '取消' }) as HTMLButtonElement).disabled).toBe(false);
    await act(async () => { answer({ directories: [{ nodeId: 'vm', path: '/work/tools' }], warning: '未能自动发现 worktree（节点不可用）；仅添加所选目录。' }); });
    screen.getByText('未能自动发现 worktree（节点不可用）；仅添加所选目录。');
    expect((screen.getByRole('button', { name: '创建' }) as HTMLButtonElement).disabled).toBe(false);
    expect(actions.saveProject).not.toHaveBeenCalled();
  });

  it('prepares the main folder on the picked machines and adds it to the directories', async () => {
    const nodeFetch = vi.fn(async (nodeId: string) => (nodeId === 'gpu'
      ? json({ success: true, data: { path: '/home/me/voice-agent', repos: [] } })
      : new Response('<!doctype html>', { status: 200, headers: { 'Content-Type': 'text/html' } })));
    const { actions } = setup({ kind: 'project', projectId: null }, { nodeFetch });
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'Voice Agent' } });
    fireEvent.change(screen.getByLabelText('主目录'), { target: { value: '~/voice-agent/' } });
    fireEvent.change(screen.getByLabelText('仓库：每行一个 clone 地址，后面可加目录名'), { target: { value: 'https://github.com/me/app.git' } });
    expect((screen.getByRole('checkbox', { name: /^Mac/ }) as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: 'GPU Box' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Build VM' }));
    await press('创建');

    const repos = [{ name: 'app', url: 'https://github.com/me/app.git' }];
    expect(actions.saveProject).toHaveBeenNthCalledWith(1, null, { name: 'Voice Agent', directories: [], home: 'voice-agent', repos });
    expect(actions.openProject).toHaveBeenCalledWith('p-new', 'settings');
    await waitFor(() => expect(actions.saveProject).toHaveBeenCalledTimes(2));
    expect(nodeFetch.mock.calls.map((call) => call.slice(0, 2))).toEqual([['gpu', '/api/project-home/prepare'], ['vm', '/api/project-home/prepare']]);
    const [, , request] = nodeFetch.mock.calls[0] as unknown as [string, string, RequestInit];
    expect([request.method, JSON.parse(String(request.body))]).toEqual(['POST', { home: 'voice-agent', repos }]);
    expect(actions.notify).toHaveBeenCalledWith('Build VM：Workspace 版本太旧', 'error');
    expect(actions.saveProject).toHaveBeenNthCalledWith(2, 'p-new', { directories: [{ nodeId: 'gpu', path: '/home/me/voice-agent' }] });
  });

  it('says what is wrong with the main folder before creating anything', async () => {
    const { actions } = setup({ kind: 'project', projectId: null });
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'x' } });
    fireEvent.change(screen.getByLabelText('主目录'), { target: { value: '../secrets' } });
    await press('创建');
    expect(alertText()).toMatch(/^主目录需为 ~ 下的相对路径/);
    expect(actions.saveProject).not.toHaveBeenCalled();
  });
});

describe('编辑项目', () => {
  it('changes the name and directories only', async () => {
    const { actions } = setup({ kind: 'project', projectId: 'p-codey' });
    expect(directoryRows()).toEqual(['GPU Box · /home/me/codey主目录移除']);
    expect(screen.queryAllByText('多仓库项目：主目录和仓库（可选）').length).toBe(0);
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'Codey' } });
    await press('保存');
    expect(actions.saveProject).toHaveBeenLastCalledWith('p-codey', {
      name: 'Codey', directories: [{ nodeId: 'gpu', path: '/home/me/codey', worktrees: ['/home/me/codey-w'] }],
    });
  });

  it('deletes the project after asking, and leaves its page', async () => {
    vi.mocked(window.confirm).mockReturnValueOnce(false);
    const { actions } = setup({ kind: 'project', projectId: 'p-codey' }, {
      state: { activeRoute: { kind: 'project', projectId: 'p-codey', tab: 'settings' } },
    });
    await press('删除项目');
    expect(actions.deleteProject).not.toHaveBeenCalled();
    await press('删除项目');
    expect(vi.mocked(window.confirm).mock.calls[0][0]).toMatch(/^删除项目「codey」？项目的 Work Item/);
    expect(actions.deleteProject).toHaveBeenCalledWith('p-codey');
    expect(actions.openOverview).toHaveBeenCalledTimes(1);
    expect(isDialogOpen()).toBe(false);
  });
});

describe('把目录加入项目', () => {
  const DIALOG: WorkbenchDialog = { kind: 'add-directory', repositoryKey: 'g:gpu:docs' };

  it('offers the projects without the directory, the first one picked', async () => {
    const { actions } = setup(DIALOG);
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('把目录「docs」加入项目');
    expect(dialog.textContent).toContain('GPU Box · /work/docs（含 1 个 worktree）');
    expect((screen.getByRole('radio', { name: '文档（已有这个目录）' }) as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole('radio', { name: 'codey' }) as HTMLInputElement).checked).toBe(true);
    await press('加入');
    expect(actions.addProjectDirectory).toHaveBeenCalledWith(
      'p-codey', { nodeId: 'gpu', path: '/work/docs' }, { name: 'docs', isCurrent: expect.any(Function) },
    );
    expect(isDialogOpen()).toBe(false);
  });

  it('creates a project for it', async () => {
    const { actions } = setup(DIALOG, {
      actions: { discoverDirectory: async (directory) => ({ directories: [directory], warning: '未能自动发现 worktree（离线）；仅添加所选目录。' }) },
    });
    const name = screen.getByLabelText('新项目名称') as HTMLInputElement;
    expect(name.value).toBe('docs');
    fireEvent.focus(name);
    fireEvent.change(name, { target: { value: '' } });
    await press('加入');
    expect(alertText()).toBe('请填写项目名称');
    fireEvent.change(name, { target: { value: '手册' } });
    await press('加入');
    expect(actions.saveProject).toHaveBeenCalledWith(null, { name: '手册', directories: [{ nodeId: 'gpu', path: '/work/docs' }] });
    expect(actions.notify).toHaveBeenCalledWith('未能自动发现 worktree（离线）；仅添加所选目录。');
  });

  it('creates nothing once the dialog is closed', async () => {
    let answer: (value: { directories: Array<{ nodeId: string; path: string }>; warning: string }) => void = () => {};
    const { actions } = setup(DIALOG, {
      actions: { discoverDirectory: () => new Promise((resolve) => { answer = resolve; }) },
    });
    fireEvent.click(screen.getByRole('radio', { name: '新建项目：' }));
    await press('加入');
    await press('取消');
    await act(async () => { answer({ directories: [{ nodeId: 'gpu', path: '/work/docs' }], warning: '' }); });
    expect(actions.saveProject).not.toHaveBeenCalled();
    expect(actions.closeDialog).toHaveBeenCalledTimes(1);
  });
});

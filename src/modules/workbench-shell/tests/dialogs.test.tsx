import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WorkbenchActionsContext } from '@/modules/workbench-shell/actions';
import type { WorkbenchActions } from '@/modules/workbench-shell/actions';
import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import { WorkbenchDialogHost } from '@/modules/workbench-shell/dialogs';
import { WorkbenchStoreContext, createWorkbenchStore } from '@/modules/workbench-shell/store';
import type { WorkbenchDialog, WorkbenchSharedGrant, WorkbenchStoreState } from '@/modules/workbench-shell/store';

const HOUR = 3_600_000;

function setup(
  dialog: WorkbenchDialog,
  { state = {}, actions: overrides = {}, portalApi = {} }: {
    state?: Partial<WorkbenchStoreState>;
    actions?: Partial<WorkbenchActions>;
    portalApi?: Record<string, unknown>;
  } = {},
) {
  const store = createWorkbenchStore({
    nodeIds: ['gpu', 'vm'],
    nodesById: { gpu: { id: 'gpu', name: 'GPU Box', online: true }, vm: { id: 'vm', name: 'Build VM', online: true } },
    projectIds: ['p-codey', 'p-docs'],
    projectsById: {
      'p-codey': { id: 'p-codey', name: 'codey', directories: [] },
      'p-docs': { id: 'p-docs', name: '文档', directories: [] },
    },
    sessionsByKey: {
      'gpu/a': { key: 'gpu/a', nodeId: 'gpu', sessionId: 'a', title: '修登录', path: '/work/codey', projectId: 'p-codey' },
      'vm/b': { key: 'vm/b', nodeId: 'vm', sessionId: 'b', title: '写文档', path: '/work/docs', projectId: 'p-docs' },
    },
    dialog,
    ...state,
  });
  const actions = {
    closeDialog: vi.fn(() => { store.setState({ dialog: null }); }),
    notify: vi.fn(),
    openSession: vi.fn(),
    renameSession: vi.fn(async () => {}),
    moveSessions: vi.fn(async () => true),
    runningSessions: vi.fn(async () => new Set<string>()),
    deleteSessions: vi.fn(async () => []),
    respondToMessage: vi.fn(async () => ''),
    reloadShared: vi.fn(async () => {}),
    readSessionGrants: vi.fn(async (): Promise<WorkbenchSharedGrant[]> => []),
    shareSession: vi.fn(async () => {}),
    setGrantPreviews: vi.fn(async () => {}),
    revokeGrant: vi.fn(async () => {}),
    ...overrides,
  };
  render(
    <WorkbenchStoreContext.Provider value={store}>
      <WorkbenchActionsContext.Provider value={actions as unknown as WorkbenchActions}>
        <WorkbenchDialogHost portalApi={portalApi as unknown as PortalApiClient} />
      </WorkbenchActionsContext.Provider>
    </WorkbenchStoreContext.Provider>,
  );
  return { store, actions };
}

const press = async (name: string) => {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
};
const isDialogOpen = () => screen.queryAllByRole('dialog').length > 0;
const alertText = () => screen.queryAllByRole('alert').map((node) => node.textContent).join();

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.stubGlobal('confirm', vi.fn(() => true));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('WorkbenchDialogHost', () => {
  it('closes with Esc but not with a click beside the dialog', () => {
    const { actions } = setup({ kind: 'rename', key: 'gpu/a' });
    fireEvent.click(document.querySelector('[role="dialog"]')?.previousElementSibling as Element);
    expect(isDialogOpen()).toBe(true);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(actions.closeDialog).toHaveBeenCalledTimes(1);
    expect(isDialogOpen()).toBe(false);
  });
});

describe('重命名会话', () => {
  it('saves the new name, and says in place why it could not', async () => {
    const renameSession = vi.fn().mockRejectedValueOnce(new Error('机器不在线')).mockResolvedValueOnce(undefined);
    setup({ kind: 'rename', key: 'gpu/a' }, { actions: { renameSession } });
    screen.getByText('GPU Box · /work/codey');
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: ' 修好登录 ' } });
    await press('保存');
    expect(renameSession).toHaveBeenCalledWith('gpu/a', '修好登录');
    expect(alertText()).toBe('机器不在线');
    await press('保存');
    expect(isDialogOpen()).toBe(false);
  });

  it('wants a name, and leaves an unchanged one alone', async () => {
    const { actions } = setup({ kind: 'rename', key: 'gpu/a' });
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: '  ' } });
    await press('保存');
    expect(alertText()).toBe('请填写名称');
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: '修登录' } });
    await press('保存');
    expect(actions.renameSession).not.toHaveBeenCalled();
    expect(isDialogOpen()).toBe(false);
  });
});

describe('移到…', () => {
  it('starts on the session’s project and moves it', async () => {
    const onMoved = vi.fn();
    const { actions } = setup({ kind: 'move', keys: ['gpu/a'], onMoved });
    expect(screen.getByRole('dialog').textContent).toContain('把「修登录」移到');
    expect((screen.getByRole('radio', { name: 'codey（现在）' }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole('radio', { name: '不属于任何项目' }));
    await press('移动');
    expect(actions.moveSessions).toHaveBeenCalledWith(['gpu/a'], null);
    expect(onMoved).toHaveBeenCalledTimes(1);
    expect(isDialogOpen()).toBe(false);
  });

  it('chooses nothing for sessions of different projects', async () => {
    const onMoved = vi.fn();
    const { actions } = setup({ kind: 'move', keys: ['gpu/a', 'vm/b'], onMoved }, { actions: { moveSessions: vi.fn(async () => false) } });
    expect(screen.getByRole('dialog').textContent).toContain('把 2 个会话移到');
    expect(screen.getAllByRole('radio').some((radio) => (radio as HTMLInputElement).checked)).toBe(false);
    expect((screen.getByRole('button', { name: '移动' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('radio', { name: '文档' }));
    await press('移动');
    expect(actions.moveSessions).toHaveBeenCalledWith(['gpu/a', 'vm/b'], 'p-docs');
    expect(onMoved).not.toHaveBeenCalled();
  });
});

describe('永久删除', () => {
  it('waits for the machine to say the session is not running', async () => {
    const running = deferred<ReadonlySet<string>>();
    const onDone = vi.fn();
    const { actions } = setup({ kind: 'delete', keys: ['gpu/a'], onDone }, { actions: { runningSessions: () => running.promise } });
    const remove = () => screen.getByRole('button', { name: '永久删除' }) as HTMLButtonElement;
    expect(remove().disabled).toBe(true);
    await act(async () => { running.resolve(new Set()); });
    expect(remove().disabled).toBe(false);
    await press('永久删除');
    expect(actions.deleteSessions).toHaveBeenCalledWith(['gpu/a']);
    expect(onDone).toHaveBeenCalledWith([]);
    expect(isDialogOpen()).toBe(false);
  });

  it('keeps a running session', async () => {
    setup({ kind: 'delete', keys: ['gpu/a'] }, { actions: { runningSessions: async () => new Set(['gpu/a']) } });
    await screen.findByText('这个会话正在运行。等它停下来再删除。');
    expect((screen.getByRole('button', { name: '永久删除' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('says in place why one session could not be deleted', async () => {
    setup({ kind: 'delete', keys: ['gpu/a'] }, { actions: { deleteSessions: vi.fn().mockRejectedValue(new Error('HTTP 409')) } });
    await waitFor(() => expect((screen.getByRole('button', { name: '永久删除' }) as HTMLButtonElement).disabled).toBe(false));
    await press('永久删除');
    expect(alertText()).toBe('HTTP 409');
  });

  it('deletes the ticked ones that are not running and hands back the others', async () => {
    const onDone = vi.fn();
    const { actions } = setup({ kind: 'delete', keys: ['gpu/a', 'vm/b'], onDone }, {
      actions: { runningSessions: async () => new Set(['vm/b']), deleteSessions: vi.fn(async () => ['vm/b']) },
    });
    await screen.findByText('其中 1 个正在运行，不会删除。');
    await press('永久删除 1 个');
    expect(actions.deleteSessions).toHaveBeenCalledWith(['gpu/a', 'vm/b']);
    expect(onDone).toHaveBeenCalledWith(['vm/b']);
  });
});

describe('共享给其他用户', () => {
  const SHARE: WorkbenchDialog = { kind: 'share', nodeId: 'gpu', sessionId: 'a' };

  it('shares with the defaults', async () => {
    const { actions } = setup(SHARE);
    await screen.findByText('还没有允许其他用户');
    expect(actions.readSessionGrants).toHaveBeenCalledWith('codey://gpu/a');
    await press('允许');
    expect(alertText()).toBe('请填写对方的用户名');

    fireEvent.change(screen.getByLabelText('用户名'), { target: { value: ' Bob ' } });
    const before = Date.now();
    await press('允许');
    const [payload] = vi.mocked(actions.shareSession as WorkbenchActions['shareSession']).mock.calls[0];
    expect(payload).toMatchObject({
      session: 'codey://gpu/a', user: 'bob', mode: 'confirm', access: 'message', approvals: 'owner', previews: null,
    });
    expect(Math.round((Date.parse(payload.expiresAt ?? '') - before) / HOUR)).toBe(7 * 24);
    expect(window.confirm).not.toHaveBeenCalled();
    expect((screen.getByLabelText('用户名') as HTMLInputElement).value).toBe('');
    await waitFor(() => expect(actions.readSessionGrants).toHaveBeenCalledTimes(2));
  });

  it('warns about and confirms what lends the session out', async () => {
    const { actions } = setup(SHARE);
    vi.mocked(window.confirm).mockReturnValueOnce(true).mockReturnValueOnce(false).mockReturnValue(true);
    fireEvent.change(screen.getByLabelText('用户名'), { target: { value: 'bob' } });
    expect(screen.queryAllByLabelText('工具调用批准').length).toBe(0);
    fireEvent.change(screen.getByLabelText('对方可以'), { target: { value: 'chat' } });
    fireEvent.change(screen.getByLabelText('工具调用批准'), { target: { value: 'user' } });
    fireEvent.change(screen.getByLabelText('收到消息时'), { target: { value: 'auto' } });
    fireEvent.change(screen.getByLabelText('有效期'), { target: { value: '4' } });
    fireEvent.change(screen.getByLabelText('同时共享网页'), { target: { value: '5173 9445s' } });
    const text = screen.getByRole('dialog').textContent;
    for (const warning of ['对方能看到这个会话的全部历史', '相当于把这个会话的权限借给对方', '对方可以直接批准，不用等你', '并以你的身份使用它们']) {
      expect(text).toContain(warning);
    }

    await press('允许');
    expect(actions.shareSession).not.toHaveBeenCalled();
    expect(vi.mocked(window.confirm).mock.calls).toEqual([
      ['允许 bob 的消息不经确认直接交给这个会话的 agent？'],
      ['允许 bob 批准他发起的那一轮里的命令和文件修改？'],
    ]);
    await press('允许');
    const [payload] = vi.mocked(actions.shareSession as WorkbenchActions['shareSession']).mock.calls[0];
    expect(payload).toMatchObject({ mode: 'auto', access: 'chat', approvals: 'user', expiresAt: null, previews: { ports: ['5173', '9445s'] } });
    expect(Math.round((Date.parse(payload.previews?.expiresAt ?? '') - Date.now()) / HOUR)).toBe(8);
  });

  it('takes the approvals back with the history', async () => {
    const { actions } = setup(SHARE);
    fireEvent.change(screen.getByLabelText('用户名'), { target: { value: 'bob' } });
    fireEvent.change(screen.getByLabelText('对方可以'), { target: { value: 'chat' } });
    fireEvent.change(screen.getByLabelText('工具调用批准'), { target: { value: 'user' } });
    fireEvent.change(screen.getByLabelText('对方可以'), { target: { value: 'message' } });
    await press('允许');
    expect(actions.shareSession).toHaveBeenCalledWith(expect.objectContaining({ access: 'message', approvals: 'owner' }));
  });

  it('changes a grant’s web ports in its row, and revokes it', async () => {
    const grant: WorkbenchSharedGrant = {
      id: 'g-1', session: { address: 'codey://gpu/a' }, user: 'bob', mode: 'confirm', access: 'message', expiresAt: null,
      previews: { ports: ['5173'], expiresAt: null },
    };
    const { actions } = setup(SHARE, { actions: { readSessionGrants: vi.fn(async () => [grant]) } });
    await screen.findByText('bob · 只发消息 · 需要我确认 · 不过期 · 网页 5173');
    await press('网页端口…');
    const ports = screen.getByLabelText('共享给 bob 的网页端口') as HTMLInputElement;
    expect(ports.value).toBe('5173');
    fireEvent.change(ports, { target: { value: 'example.com' } });
    await press('保存');
    expect(alertText()).toBe('看不懂“example.com”，请写端口号，如 5173');
    expect(actions.setGrantPreviews).not.toHaveBeenCalled();

    fireEvent.change(ports, { target: { value: '' } });
    await act(async () => { fireEvent.keyDown(ports, { key: 'Enter' }); });
    expect(actions.setGrantPreviews).toHaveBeenCalledWith('g-1', null);
    expect(screen.queryAllByLabelText('共享给 bob 的网页端口').length).toBe(0);
    await press('撤销');
    expect(actions.revokeGrant).toHaveBeenCalledWith('g-1');
  });
});

describe('其他用户的消息', () => {
  const MESSAGE = {
    id: 'm-1',
    from: { user: 'bob' },
    to: { address: 'codey://gpu/a', title: '修登录', machine: 'GPU Box' },
    text: '请看一下\n第二行',
    createdAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    expiresAt: new Date(Date.now() + HOUR).toISOString(),
  };

  it('shows each message in full and says why one did not reach its agent', async () => {
    const respondToMessage = vi.fn(async () => '没有交给 agent：目标会话不可用');
    const { store } = setup({ kind: 'inbox' }, { state: { inbox: [MESSAGE] }, actions: { respondToMessage } });
    expect(screen.getByRole('dialog').textContent).toContain('发往「修登录」 · GPU Box · 5 分钟前');
    expect(document.querySelector('pre')?.textContent).toBe('请看一下\n第二行');
    await press('交给 agent');
    expect(respondToMessage).toHaveBeenCalledWith('m-1', true);
    expect(alertText()).toBe('没有交给 agent：目标会话不可用');
    act(() => { store.setState({ inbox: [] }); });
    screen.getByText('没有等待确认的消息');
  });

  it('links the files sent along on the machine they are on, to look at before passing them on', () => {
    setup({ kind: 'inbox' }, { state: { inbox: [{ ...MESSAGE, attachments: [
      { name: '截图.png', mimeType: 'image/png', size: 3, file: '1-2-__.png' }, { name: 'page.html', mimeType: 'text/html', size: 3, file: '1-3-page.html' },
    ] }] } });
    expect(screen.getAllByRole('link').map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
      ['截图.png', '/cloudcli/gpu/api/assets/images/1-2-__.png'], ['page.html', '/cloudcli/gpu/api/assets/files/1-3-page.html'],
    ]);
  });

  it('opens the session a message is for', async () => {
    const { actions } = setup({ kind: 'inbox' }, { state: { inbox: [MESSAGE] } });
    await press('打开会话');
    expect(actions.openSession).toHaveBeenCalledWith('gpu', 'a');
    expect(isDialogOpen()).toBe(false);
  });
});

describe('给「…」发消息', () => {
  const NODE = `n-${'a'.repeat(24)}`;
  const GRANT: WorkbenchSharedGrant = {
    id: 'g-1', session: { address: `codey://${NODE}/s-1`, title: 'Parser', provider: 'codex' }, owner: 'bob', mode: 'confirm',
    access: 'message', expiresAt: null, previews: { ports: ['5173', '9445s'], expiresAt: null },
  };
  const DIALOG: WorkbenchDialog = { kind: 'shared-message', grantId: 'g-1' };

  it('sends, and lists what was sent there', async () => {
    const list = vi.fn().mockResolvedValueOnce({ items: [] })
      .mockResolvedValue({ items: [{ id: 'm-1', text: '你好', status: 'awaiting_confirmation', createdAt: new Date().toISOString() }] });
    const send = vi.fn(async () => ({ id: 'm-1', status: 'awaiting_confirmation' }));
    setup(DIALOG, { state: { sharedWithMe: [GRANT] }, portalApi: { messages: { list, send } } });
    await screen.findByText('还没有发过消息');
    expect(list.mock.calls[0][0]).toEqual({ box: 'sent', session: `codey://${NODE}/s-1`, limit: 20 });
    screen.getByText('Codex · bob · 可开网页 · 对方确认后交给 agent · 不过期');
    expect(screen.getAllByRole('link').map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
      ['localhost:5173', `/preview/${NODE}/5173/`],
      ['localhost:9445（HTTPS）', `/preview/${NODE}/9445s/`],
    ]);

    await press('发送');
    expect(alertText()).toBe('请填写消息');
    fireEvent.change(screen.getByLabelText('消息'), { target: { value: ' 你好 ' } });
    await press('发送');
    expect(send).toHaveBeenCalledWith({ to: `codey://${NODE}/s-1`, text: '你好' });
    expect((screen.getByLabelText('消息') as HTMLTextAreaElement).value).toBe('');
    await screen.findByText('等对方确认');
  });

  it('says when the message did not arrive or the grant is gone', async () => {
    const send = vi.fn()
      .mockResolvedValueOnce({ status: 'failed', error: { message: '会话已归档' } })
      .mockRejectedValueOnce(Object.assign(new Error('Not found'), { status: 404 }));
    const { actions, store } = setup(DIALOG, {
      state: { sharedWithMe: [GRANT] }, portalApi: { messages: { list: vi.fn(async () => ({ items: [] })), send } },
    });
    fireEvent.change(screen.getByLabelText('消息'), { target: { value: '一' } });
    await press('发送');
    expect(alertText()).toBe('没有送达：会话已归档');
    fireEvent.change(screen.getByLabelText('消息'), { target: { value: '二' } });
    await press('发送');
    expect(alertText()).toBe('对方已撤销或授权已过期');
    expect(actions.reloadShared).toHaveBeenCalledTimes(1);
    // The list drops the grant; what was typed stays on screen.
    act(() => { store.setState({ sharedWithMe: [] }); });
    expect((screen.getByLabelText('消息') as HTMLTextAreaElement).value).toBe('二');
  });
});

describe('会话的摘要', () => {
  it('lists the earlier summaries with why each was written', async () => {
    const summaries = vi.fn(async () => ({ summaries: [{ text: '测试都过了', reason: 'settled', at: '2026-12-20T08:00:00.000Z' }] }));
    setup({ kind: 'summaries', nodeId: 'gpu', sessionId: 'a' }, { portalApi: { activity: { summaries } } });
    await screen.findByText('测试都过了');
    expect(screen.getByRole('dialog').textContent).toContain('「修登录」的摘要');
    expect(within(screen.getByRole('listitem')).getByText(/ · 停下来$/).textContent).toBeTruthy();
  });

  it('says when there are none or they could not be read', async () => {
    const summaries = vi.fn().mockResolvedValueOnce({ summaries: [] }).mockRejectedValueOnce(new Error('HTTP 500'));
    const { store } = setup({ kind: 'summaries', nodeId: 'gpu', sessionId: 'a' }, { portalApi: { activity: { summaries } } });
    await screen.findByText('还没有摘要');
    act(() => { store.setState({ dialog: { kind: 'summaries', nodeId: 'gpu', sessionId: 'gone' } }); });
    await waitFor(() => expect(alertText()).toBe('没有读到摘要：HTTP 500'));
    expect(screen.getByRole('dialog').textContent).toContain('会话的摘要');
  });
});

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createPortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import { SettingsPanel } from '@/modules/workbench-shell/panels/settings';

type Handler = (body: unknown) => Response | Promise<Response>;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const codey = (version: string) => ({ version, commit: 'abc12345def', nodeMajor: 22, releaseId: 'r1', source: 'workspace_health' });

const alpha = {
  id: 'alpha',
  name: 'Alpha',
  region: '东京',
  accent: '#2563eb',
  platform: 'linux-x64',
  networkMode: 'frp',
  workspaceAvailable: true,
  workspaceHealth: { reachable: true, version: '0.4.32', checkedAt: Date.now(), codey: codey('0.4.32') },
  components: { codey: codey('0.4.32') },
};

const machineSetup = {
  enabled: true,
  codey: '0.4.33',
  runtimePlatforms: ['linux-x64', 'windows-x64'],
  managedInstallPlatforms: ['linux-x64'],
  sharedSkillAvailable: true,
  sharedSkillBytes: 3 * 1024 * 1024,
  npmAvailable: true,
  npmFile: 'codey-0.4.33.tgz',
  npmSha256: 'a'.repeat(64),
};

/** Answers by `METHOD /path`; what no test expects is a 404, as the Portal's. */
function openSettings(handlers: Record<string, Handler>, props: Partial<Parameters<typeof SettingsPanel>[0]> = {}) {
  const requests: Array<{ key: string; body: unknown }> = [];
  const routes: Record<string, Handler> = {
    'GET /api/settings': () => json({ nodes: [alpha], machineSetup }),
    'GET /api/workbench/main-node': () => json({ nodeId: null, updatedAt: null }),
    ...handlers,
  };
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${String(input)}`;
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    requests.push({ key, body });
    return routes[key]?.(body) ?? json({ error: 'Not found' }, 404);
  });
  const portalApi = createPortalApiClient({ fetchFn: fetchFn as typeof fetch, onUnauthorized: vi.fn() });
  const onNotify = vi.fn();
  const onRefreshMachines = vi.fn();
  const view = () => (
    <SettingsPanel portalApi={portalApi} section="machines" onNotify={onNotify} onRefreshMachines={onRefreshMachines} {...props} />
  );
  return { ...render(view()), view, requests, onNotify, onRefreshMachines };
}

const menu = async (name: string, item: RegExp) => {
  fireEvent.click(await screen.findByRole('button', { name: `${name}：更多操作` }));
  fireEvent.click(screen.getByRole('menuitem', { name: item }));
};
const submit = () => fireEvent.click(screen.getByTestId('settings-dialog-submit'));

beforeEach(() => {
  window.history.replaceState(null, '', '/workbench?tab=settings');
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('machines in 设置', () => {
  it('keeps what is known about a machine when only its health is read again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { requests } = openSettings({
      'GET /api/settings/node-status': () => json({
        generatedAt: Date.now(),
        nodes: [{
          id: 'alpha',
          workspaceHealth: { reachable: true, version: '0.4.33', checkedAt: Date.now(), codey: codey('0.4.33') },
          components: { codey: codey('0.4.33') },
        }],
      }),
    });
    const card = await screen.findByTestId('machine-card-alpha');
    expect(card.textContent).toContain('Codey 0.4.32');
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(requests.some(({ key }) => key === 'GET /api/settings/node-status')).toBe(true);
    await waitFor(() => expect(card.textContent).toContain('Codey 0.4.33'));
    for (const known of ['Alpha', 'frp', '东京', 'linux-x64', 'Workspace 可达']) expect(card.textContent).toContain(known);
  });

  it('does not take CloudCLI\'s version for Codey\'s', async () => {
    openSettings({
      'GET /api/settings': () => json({
        nodes: [{ ...alpha, workspaceHealth: { reachable: true, version: '1.37.5', checkedAt: Date.now() }, components: { codey: null } }],
        machineSetup,
      }),
    });
    expect((await screen.findByTestId('machine-card-alpha')).textContent).toContain('Codey 版本未知');
  });

  it('never saves over a main node it could not read', async () => {
    openSettings({ 'GET /api/workbench/main-node': () => json({ error: '项目资料暂时不可用' }, 503) });
    expect((await screen.findByText('读取失败：项目资料暂时不可用'))).toBeTruthy();
    expect(screen.queryByTestId('main-node-edit-button')).toBeNull();
  });

  it('shows the main node the Portal names, also when it left the account, and why it cannot change', async () => {
    const { requests } = openSettings({
      'GET /api/workbench/main-node': () => json({ nodeId: 'gone', updatedAt: 1 }),
      'PUT /api/workbench/main-node': () => json({ error: '主节点上已有项目记忆，不能直接更换或取消主节点，以免丢失记忆' }, 409),
    });
    expect((await screen.findByTestId('main-node-current')).textContent).toContain('已不在你的机器里');
    fireEvent.click(screen.getByTestId('main-node-edit-button'));
    const dialog = screen.getByRole('dialog');
    expect((within(dialog).getByLabelText(/gone（现在）/) as HTMLInputElement).checked).toBe(true);
    await waitFor(() => expect(within(dialog).getByLabelText(/Alpha/)).toBeTruthy());
    fireEvent.click(within(dialog).getByLabelText(/Alpha/));
    submit();
    expect((await within(dialog).findByRole('alert')).textContent).toContain('已有项目记忆');
    expect(requests.at(-1)).toEqual({ key: 'PUT /api/workbench/main-node', body: { nodeId: 'alpha' } });
  });

  it('renames a machine and removes it after asking', async () => {
    const { requests, onNotify, onRefreshMachines } = openSettings({
      'PUT /api/settings/nodes/alpha': (body) => json({ node: { ...alpha, ...(body as object) } }),
      'DELETE /api/settings/nodes/alpha': () => json({ ok: true }),
    });
    await menu('Alpha', /名称、区域和颜色/);
    fireEvent.change(screen.getByTestId('machine-name-input'), { target: { value: ' 新名字 ' } });
    fireEvent.change(screen.getByTestId('machine-region-input'), { target: { value: '大阪' } });
    submit();
    await waitFor(() => expect(screen.getByTestId('machine-card-alpha').textContent).toContain('新名字'));
    expect(requests.at(-1)).toEqual({
      key: 'PUT /api/settings/nodes/alpha', body: { name: '新名字', region: '大阪', accent: '#2563eb' },
    });
    expect(screen.queryByRole('dialog')).toBeNull();

    await menu('新名字', /移除/);
    expect(screen.getByRole('dialog').textContent).toContain('不会删除机器上的文件或停止服务');
    submit();
    await waitFor(() => expect(screen.queryByTestId('machine-card-alpha')).toBeNull());
    expect(requests.some(({ key }) => key === 'DELETE /api/settings/nodes/alpha')).toBe(true);
    expect(onNotify).toHaveBeenCalledWith('已移除「新名字」', 'success');
    expect(onRefreshMachines).toHaveBeenCalledTimes(2);
  });

  it('follows an update across leaving the page, and through a restart longer than a minute and a half', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let state = 'unreachable';
    const { view, unmount, requests } = openSettings({
      'POST /api/settings/nodes/alpha/update': () => json({ ok: true, outcome: 'queued', state: 'queued', jobId: 'j1' }),
      'GET /api/settings/nodes/alpha/update': () => json({ ok: true, state, version: '0.4.33' }),
    });
    fireEvent.click(await screen.findByTestId('machine-update-alpha'));
    await waitFor(() => expect(screen.getByTestId('machine-update-status-alpha').textContent).toBe('已排队…'));
    unmount();
    await act(() => vi.advanceTimersByTimeAsync(120_000));
    render(view());
    await waitFor(() => expect(screen.getByTestId('machine-update-status-alpha').textContent).toBe('重启重连中…'));

    state = 'completed';
    const settingsReads = () => requests.filter(({ key }) => key === 'GET /api/settings').length;
    const before = settingsReads();
    await act(() => vi.advanceTimersByTimeAsync(4_000));
    await waitFor(() => expect(screen.getByTestId('machine-update-status-alpha').textContent).toBe('已更新到 0.4.33'));
    await waitFor(() => expect(settingsReads()).toBe(before + 1));
  });

  it('says why a machine was not updated, though the Portal answered 200', async () => {
    const { onNotify } = openSettings({
      'POST /api/settings/nodes/alpha/update': () => json({
        ok: false, outcome: 'unsupported', state: 'unsupported', error: '当前节点版本较旧，请先在本机执行一次更新',
      }),
    });
    fireEvent.click(await screen.findByTestId('machine-update-alpha'));
    const card = screen.getByTestId('machine-card-alpha');
    await waitFor(() => expect(card.textContent).toContain('旧版需手动更新'));
    expect(within(card).getByRole('alert').textContent).toContain('请先在本机执行一次更新');
    expect(onNotify).not.toHaveBeenCalled();
  });

  it('updates all outdated machines after asking', async () => {
    const { requests } = openSettings({
      'POST /api/settings/nodes/update-all': () => json({
        ok: true, targetVersion: '0.4.33', summary: { total: 1, queued: 1 }, results: [{ nodeId: 'alpha', ok: true, outcome: 'queued', state: 'queued' }],
      }),
    });
    fireEvent.click(await screen.findByTestId('machines-update-all-button'));
    expect(screen.getByRole('dialog').textContent).toContain('确定批量更新 1 台机器');
    submit();
    await waitFor(() => expect(screen.getByTestId('machines-batch-status').textContent)
      .toBe('批量更新已下发（目标 0.4.33）：1 台已开始更新。'));
    expect(requests.find(({ key }) => key.endsWith('/update-all'))?.body).toEqual({ nodeIds: ['alpha'] });
  });
});

describe('adding a machine', () => {
  const registration = {
    schema: 2,
    package: { platform: 'linux-x64' },
    machine: { networkMode: 'cloudflare' },
    credentials: { clientSigningKey: 'k' },
  };
  const choose = (content: unknown) => {
    const text = typeof content === 'string' ? content : JSON.stringify(content);
    // jsdom's files cannot be read as text.
    const file = Object.assign(new File([text], 'codey-machine-registration.json'), { text: async () => text });
    fireEvent.change(screen.getByTestId('add-machine-file'), { target: { files: [file] } });
  };
  const send = () => fireEvent.submit(screen.getByTestId('add-machine-dialog'));

  it('opens from #add-node, checks the registration file and sends it as it is', async () => {
    window.history.replaceState(null, '', '/workbench?tab=settings#add-node');
    const { requests, onNotify } = openSettings({
      'POST /api/settings/machines/activate': () => json({ node: { id: 'n-1', name: '新机器' }, verification: { usage: false } }, 201),
    });
    await screen.findByTestId('add-machine-dialog');
    expect(window.location.hash).toBe('');
    expect(screen.getByRole('dialog').textContent).toContain('Skill 约 3 MB');

    choose('{');
    send();
    await screen.findByText('注册文件不是有效 JSON');
    choose({ ...registration, machine: { networkMode: 'devtunnel' } });
    send();
    await screen.findByText('请选择结构完整的 schema 2 机器注册文件');
    expect(requests.some(({ key }) => key.startsWith('POST'))).toBe(false);

    choose(registration);
    send();
    await waitFor(() => expect(screen.queryByTestId('add-machine-dialog')).toBeNull());
    expect(requests.find(({ key }) => key.startsWith('POST'))).toEqual({
      key: 'POST /api/settings/machines/activate', body: registration,
    });
    expect(onNotify.mock.calls[0][0]).toContain('机器已验通并添加：新机器。Copilot 配额暂不可用');
    expect(onNotify.mock.calls[0][0]).toContain('请立即删除 codey-machine-registration.json');
  });

  it('saves only the file that is published', async () => {
    const createObjectURL = vi.fn(() => 'blob:x');
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() }));
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    let served = 'codey-0.4.34.zip';
    const fetchFn = vi.fn(async () => new Response('zip', {
      headers: { 'content-type': 'application/zip', 'content-length': '3', 'content-disposition': `attachment; filename="${served}"` },
    }));
    vi.stubGlobal('fetch', fetchFn);
    openSettings({});
    fireEvent.click(screen.getByTestId('machine-add-button'));
    fireEvent.click(await screen.findByTestId('add-machine-download'));
    await screen.findByText('下载失败：发行包已变化或文件名不匹配，请刷新后重试。请重试。');
    expect(createObjectURL).not.toHaveBeenCalled();

    served = 'codey-0.4.33.zip';
    fireEvent.click(screen.getByTestId('add-machine-download'));
    await screen.findByText(/已准备好 codey-0\.4\.33\.zip/);
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledWith('/api/settings/machines/shared-skill', expect.objectContaining({ method: 'POST' }));
  });
});

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createPortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import { SettingsPanel } from '@/modules/workbench-shell/panels/settings';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const ada = { id: 'u-ada', username: 'ada', enabled: true };
const bob = { id: 'u-bob', username: 'bob', enabled: true };

function machine(index: number, version: string, owner = bob, status = 'workspace_online') {
  const codey = { version, commit: 'abcdef0123', nodeMajor: 22, releaseId: 'r1', source: 'workspace_health' };
  return {
    id: `n-${index}`, name: `机器 ${String(index).padStart(2, '0')}`, region: '东京', owner, status,
    workspaceHealth: { reachable: status === 'workspace_online', version, checkedAt: Date.now() },
    components: { codey },
  };
}

function openAdmin({ role = 'admin' } = {}) {
  const requests: Array<{ key: string; body: unknown }> = [];
  const machines = [
    machine(0, '0.4.33', ada),
    machine(1, '0.4.32', ada, 'workspace_unreachable'),
    ...Array.from({ length: 21 }, (_, index) => machine(index + 2, '0.4.32')),
  ];
  const activity = {
    values: { batchMs: 30_000, idleDays: 14 },
    specs: {
      batchMs: { scope: 'node', default: 30_000, min: 1_000, max: 600_000 },
      idleDays: { scope: 'portal', default: 7, min: 1, max: 90 },
    },
  };
  const users = [
    { ...ada, role: 'admin', security: { passkeys: 2, totp: true, recoveryExpiresAt: null } },
    { ...bob, role: 'user', security: { passkeys: 0, totp: false, recoveryExpiresAt: null } },
    { id: 'u-old', username: 'old-admin', role: 'admin', enabled: false, security: {} },
  ];
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${String(input)}`;
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    requests.push({ key, body });
    switch (key) {
      case 'GET /api/admin/nodes':
        return json({
          generatedAt: Date.now(), latestRelease: { version: '0.4.33' },
          summary: { total: 23, owners: 2, online: 22, stale: 1, unknown: 0 }, nodes: machines,
        });
      case 'POST /api/admin/nodes/update-all':
        return json({ ok: true, targetVersion: '0.4.33', summary: { total: 21, queued: 21 },
          results: body.nodeIds.map((nodeId: string) => ({ nodeId, ok: true, outcome: 'queued', state: 'queued' })) });
      case 'POST /api/admin/nodes/n-2/update':
        return json({ ok: false, nodeId: 'n-2', outcome: 'unreachable', state: 'unreachable', error: '节点暂不可达，请确认机器在线后重试' });
      case 'GET /api/admin/users': return json({ users });
      case 'POST /api/admin/users': return json({ error: '用户名已存在' }, 409);
      case 'PATCH /api/admin/users/u-bob': return json({ user: { ...bob, enabled: false } });
      case 'POST /api/admin/users/u-bob/security/reset':
        return json({ user: bob, link: 'https://codey.example.com/portal-auth/recover#secret', expiresAt: Date.now() + 86_400_000 });
      case 'GET /api/workbench/activity-settings': return json({ version: 1, ...activity });
      case 'PUT /api/workbench/activity-settings':
        return json({ version: 2, ...activity, values: { ...activity.values, batchMs: body.values.batchMs ?? 30_000 } });
      default: return json({ error: 'Not found' }, 404);
    }
  });
  const portalApi = createPortalApiClient({ fetchFn: fetchFn as typeof fetch, onUnauthorized: vi.fn() });
  const onNotify = vi.fn();
  render(<SettingsPanel portalApi={portalApi} section="admin" principal={{ id: 'u-ada', username: 'ada', role }} onNotify={onNotify} />);
  const sent = (prefix: string) => requests.filter(({ key }) => key.startsWith(prefix));
  return { requests, sent, onNotify };
}

const submit = () => fireEvent.click(screen.getByTestId('settings-dialog-submit'));
const userMenu = (name: string) => {
  fireEvent.click(screen.getByRole('button', { name: `${name}：更多操作` }));
  return screen.getAllByRole('menuitem').map((item) => item.firstElementChild?.nextElementSibling?.firstElementChild?.textContent);
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('管理', () => {
  it('is for administrators', async () => {
    const { requests } = openAdmin({ role: 'user' });
    await screen.findByTestId('settings-machines-section');
    expect(screen.queryByTestId('settings-section-pill-admin')).toBeNull();
    expect(screen.queryByTestId('admin-panel')).toBeNull();
    expect(requests.some(({ key }) => key.includes('/api/admin/'))).toBe(false);
  });

  it('lists every account\'s machines by page, filters them, and updates only what is shown', async () => {
    const { sent } = openAdmin();
    await screen.findByTestId('admin-node-n-0');
    expect(screen.getByTestId('admin-nodes-summary').textContent).toContain('23 台机器');
    expect(screen.queryByTestId('admin-node-n-20')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    expect(screen.getByTestId('admin-node-n-20')).toBeTruthy();
    expect(screen.getByTestId('admin-nodes').textContent).toContain('显示第 21–23 台，共 23 台（第 2 / 2 页）');

    fireEvent.change(screen.getByTestId('admin-node-owner'), { target: { value: 'u-ada' } });
    expect(screen.getAllByTestId(/^admin-node-n-/).map((row) => row.dataset.testid)).toEqual(['admin-node-n-0', 'admin-node-n-1']);
    fireEvent.click(screen.getByRole('button', { name: '暂未连通' }));
    expect(screen.getAllByTestId(/^admin-node-n-/)).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: '全部' }));
    fireEvent.change(screen.getByTestId('admin-node-owner'), { target: { value: '' } });
    fireEvent.change(screen.getByTestId('admin-node-search'), { target: { value: 'BOB' } });
    fireEvent.click(screen.getByTestId('admin-nodes-update-all'));
    expect(screen.getByRole('dialog').textContent).toContain('确定批量更新 21 台机器（所有筛选出的在线过期机器）到 Codey 0.4.33');
    submit();
    await waitFor(() => expect(screen.getByTestId('admin-nodes').textContent).toContain('21 台已开始更新'));
    const { nodeIds } = sent('POST /api/admin/nodes/update-all')[0].body as { nodeIds: string[] };
    expect(nodeIds).toHaveLength(21);
    expect(nodeIds).not.toContain('n-1');
  });

  it('says why one machine was not updated and offers to try again', async () => {
    openAdmin();
    fireEvent.click(await screen.findByTestId('admin-node-update-n-2'));
    const row = screen.getByTestId('admin-node-n-2');
    await waitFor(() => expect(row.textContent).toContain('暂不可达'));
    expect(row.textContent).toContain('请确认机器在线后重试');
    expect(screen.getByTestId('admin-node-update-n-2').textContent).toBe('重试');
  });

  it('offers for each account only what the Portal allows', async () => {
    openAdmin();
    const self = await screen.findByTestId('admin-user-ada');
    expect(self.textContent).toContain('通行密钥 2 · 验证器');
    expect(within(self).queryByRole('button')).toBeNull();
    expect(within(screen.getByTestId('admin-user-old-admin')).queryByRole('button')).toBeNull();
    expect(userMenu('bob')).toEqual(['重置安全验证…', '停用…']);
  });

  it('disables an account after asking, and shows the one-time link of a reset', async () => {
    const { sent, onNotify } = openAdmin();
    await screen.findByTestId('admin-user-bob');
    userMenu('bob');
    fireEvent.click(screen.getByRole('menuitem', { name: /停用/ }));
    expect(screen.getByRole('dialog').textContent).toContain('停用账号 bob？这个账号的旧登录会话会失效。');
    submit();
    await waitFor(() => expect(onNotify).toHaveBeenCalledWith('已停用账号 bob', 'success'));
    expect(sent('PATCH')[0]).toEqual({ key: 'PATCH /api/admin/users/u-bob', body: { enabled: false } });
    await waitFor(() => expect(sent('GET /api/admin/nodes')).toHaveLength(2));

    userMenu('bob');
    fireEvent.click(screen.getByRole('menuitem', { name: /重置安全验证/ }));
    submit();
    const link = (await screen.findByTestId('admin-recovery-link')) as HTMLInputElement;
    expect(link.value).toBe('https://codey.example.com/portal-auth/recover#secret');
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keeps what was typed when the Portal refuses a new user', async () => {
    const { sent } = openAdmin();
    fireEvent.click(await screen.findByTestId('admin-user-new'));
    fireEvent.change(screen.getByTestId('admin-user-name'), { target: { value: 'bob' } });
    fireEvent.change(screen.getByTestId('admin-user-password'), { target: { value: 'long enough pw' } });
    submit();
    expect((await screen.findByText('用户名已存在')).getAttribute('role')).toBe('alert');
    expect((screen.getByTestId('admin-user-name') as HTMLInputElement).value).toBe('bob');
    expect(sent('POST /api/admin/users')[0].body).toEqual({ username: 'bob', password: 'long enough pw' });
  });

  it('edits milliseconds as seconds, and goes back to a default with null', async () => {
    const { sent } = openAdmin();
    const row = await screen.findByTestId('admin-activity-batchMs');
    fireEvent.click(within(row).getByRole('button'));
    expect(screen.getByRole('dialog').textContent).toContain('可以是 1 秒 到 10 分钟，默认 30 秒。');
    expect((screen.getByRole('button', { name: '恢复默认' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByTestId('admin-activity-input'), { target: { value: '1.5' } });
    submit();
    await waitFor(() => expect(row.textContent).toContain('1500 毫秒'));

    fireEvent.click(within(screen.getByTestId('admin-activity-idleDays')).getByRole('button'));
    fireEvent.click(screen.getByRole('button', { name: '恢复默认' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(sent('PUT').map(({ body }) => body)).toEqual([{ values: { batchMs: 1_500 } }, { values: { idleDays: null } }]);
  });
});

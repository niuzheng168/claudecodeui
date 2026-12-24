import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ProjectAdoTab } from '@/modules/workbench-shell/panels/project/ProjectAdoTab';
import {
  MACHINES,
  NODE_A,
  NODE_B,
  PROJECT,
  PortalError,
  mockPortal,
  resetTabs,
} from '@/modules/workbench-shell/tests/projectTabFixtures';

const SETTINGS = {
  autoDiagnose: true, maxDiagnoses: 2, provider: 'codex', model: 'gpt-6.3-astra', effort: 'xhigh', permission: 'bypassPermissions',
  autoExecute: false, crossCheck: null,
};
const SESSION = {
  nodeId: NODE_A, sessionId: 'diag-1', provider: 'codex', path: '/home/alex/checkout/tasks/codey-ado-1', branch: 'codey/wi-1',
  directory: '/home/alex/checkout', model: 'gpt-6.3-astra', effort: 'xhigh',
};
const START_OPTIONS = {
  machine: 'west2',
  startable: true,
  tasks: true,
  agents: {
    claude: {
      models: [{ value: 'claude-opus-5.6', label: 'Opus', efforts: ['high', 'xhigh'], defaultEffort: 'high' }],
      defaultModel: 'claude-opus-5.6',
      permissionModes: ['default', 'bypassPermissions'],
      defaultPermissionMode: 'default',
    },
    codex: {
      models: [{ value: 'gpt-6.3-astra', label: 'Astra', efforts: ['xhigh'], defaultEffort: 'high' }],
      defaultModel: 'gpt-6.3-astra',
      permissionModes: ['default', 'bypassPermissions'],
      defaultPermissionMode: 'default',
    },
  },
};
const item = (id: number, fields: Record<string, unknown>) => ({
  id, title: `工单 ${id}`, url: `https://dev.azure.com/acme/shop/_workitems/edit/${id}`, status: 'proposed', receivedBy: 'manual', ...fields,
});

function renderTab(routes: Record<string, unknown>) {
  const portal = mockPortal({
    'GET /ado/links': { links: [] },
    'GET /ado/intake/start-options': START_OPTIONS,
    ...routes,
  });
  const onNotify = vi.fn();
  const onOpenSession = vi.fn();
  const onCountChange = vi.fn();
  render(
    <ProjectAdoTab
      project={PROJECT}
      projects={[PROJECT, { id: 'p-other', name: 'Other', directories: [] }]}
      machines={MACHINES}
      portalApi={portal.portalApi}
      onOpenSession={onOpenSession}
      onNotify={onNotify}
      onCountChange={onCountChange}
    />,
  );
  return { ...portal, onNotify, onOpenSession, onCountChange };
}

const card = async (id: number) => within(await screen.findByTestId(`ado-item-${id}`));
const submit = (name: string) => fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name }));

beforeEach(resetTabs);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('ProjectAdoTab', () => {
  it('executes in the diagnosis session through a dialog that skips approvals by default', async () => {
    const diagnosed = item(1, { status: 'diagnosed', diagnosisSession: SESSION, diagnosis: { verdict: 'fix', summary: '改一行' } });
    const { sent } = renderTab({
      'GET /ado/intake/items': { items: [diagnosed], settings: SETTINGS },
      'POST /ado/intake/items/1/execute': { item: { ...diagnosed, status: 'starting', startKind: 'execute' } },
    });
    fireEvent.click((await card(1)).getByRole('button', { name: '在原会话执行…' }));
    expect(sent('POST', '/ado/intake/items/1/execute')).toHaveLength(0);
    const permission = (await screen.findByLabelText('权限')) as HTMLSelectElement;
    expect(permission.value).toBe('bypassPermissions');
    submit('执行');
    await waitFor(() => expect(sent('POST', '/ado/intake/items/1/execute')[0]?.body).toEqual({ permissionMode: 'bypassPermissions' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('starts with every choice of the machine, sending goal and acceptance even when cleared', async () => {
    const proposed = item(2, {
      triage: { verdict: 'actionable', directory: { nodeId: NODE_B, path: '/root/tools' }, worktree: true, goal: '修好', acceptance: ['有测试'] },
    });
    const { sent, onNotify } = renderTab({
      'GET /ado/intake/items': { items: [proposed], settings: SETTINGS },
      'POST /ado/intake/items/2/start': {
        item: { ...proposed, status: 'started', session: { nodeId: NODE_B, sessionId: 's-2', path: '/root/tools' } },
      },
    });
    fireEvent.click((await card(2)).getByRole('button', { name: '直接开工…' }));
    expect((screen.getByLabelText('工作区') as HTMLSelectElement).value).toBe(`worktree\n${NODE_B}\n/root/tools`);
    expect(((await screen.findByLabelText('Effort')) as HTMLSelectElement).value).toBe('xhigh');
    fireEvent.change(screen.getByLabelText('目标'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('验收标准'), { target: { value: '' } });
    submit('开工');
    await waitFor(() =>
      expect(sent('POST', '/ado/intake/items/2/start')[0]?.body).toEqual({
        nodeId: NODE_B, path: '/root/tools', provider: 'claude', worktree: true, effort: 'xhigh', goal: '', acceptance: [],
      }));
    await waitFor(() => expect(onNotify).toHaveBeenCalledWith('#2 已开工', 'success', expect.objectContaining({ label: '打开会话' })));
  });

  it('offers GitHub Copilot on a machine that runs it itself, and starts with it', async () => {
    const copilot = (permissionModes: string[]) => ({
      models: [{ value: 'gpt-6.2', label: 'GPT-6.2', efforts: ['high', 'xhigh'], defaultEffort: 'medium' }],
      defaultModel: 'gpt-6.2', permissionModes, defaultPermissionMode: 'bypassPermissions',
    });
    // The checkout's machine is from before the native harness: it has Copilot through the generic bridge only.
    const { sent } = renderTab({
      'GET /ado/intake/items': {
        items: [item(6, { triage: { verdict: 'actionable', directory: { nodeId: NODE_B, path: '/root/tools' }, worktree: true } })], settings: SETTINGS,
      },
      'GET /ado/intake/start-options': ({ url }: { url: string }) => (url.includes(NODE_B)
        ? { ...START_OPTIONS, agents: { ...START_OPTIONS.agents, copilot: copilot(['default', 'auto', 'bypassPermissions', 'plan']) } }
        : { ...START_OPTIONS, machine: 'devbox', agents: { ...START_OPTIONS.agents, copilot: copilot(['default', 'bypassPermissions', 'plan']) } }),
      'POST /ado/intake/items/6/start': { item: item(6, { status: 'started', session: { nodeId: NODE_B, sessionId: 's-6', path: '/root/tools' } }) },
    });
    fireEvent.click((await card(6)).getByRole('button', { name: '直接开工…' }));
    const agents = () => [...(screen.getByLabelText('Agent') as HTMLSelectElement).options].map((option) => option.textContent);
    await waitFor(() => expect(agents()).toEqual(['Claude', 'Codex', 'Google Antigravity', 'GitHub Copilot']));
    fireEvent.change(screen.getByLabelText('Agent'), { target: { value: 'copilot' } });
    expect((screen.getByLabelText('Effort') as HTMLSelectElement).value).toBe('xhigh');

    const places = [...(screen.getByLabelText('工作区') as HTMLSelectElement).options].map((option) => option.value);
    fireEvent.change(screen.getByLabelText('工作区'), { target: { value: places.find((value) => value.includes(NODE_A)) } });
    await screen.findByText(/^devbox 的 Codey 版本还不支持 GitHub Copilot/);
    submit('开工');
    await waitFor(() => expect(screen.getAllByText(/^devbox 的 Codey 版本还不支持 GitHub Copilot/)).toHaveLength(2));
    expect(sent('POST', '/ado/intake/items/6/start')).toHaveLength(0);

    fireEvent.change(screen.getByLabelText('工作区'), { target: { value: `worktree\n${NODE_B}\n/root/tools` } });
    await waitFor(() => expect((screen.getByLabelText('Effort') as HTMLSelectElement).value).toBe('xhigh'));
    submit('开工');
    await waitFor(() => expect(sent('POST', '/ado/intake/items/6/start')[0]?.body).toMatchObject({ nodeId: NODE_B, provider: 'copilot', effort: 'xhigh' }));
  });

  it('does not start on a machine that cannot, and says why', async () => {
    const { sent } = renderTab({
      'GET /ado/intake/items': { items: [item(3, {})], settings: SETTINGS },
      'GET /ado/intake/start-options': { machine: 'west2', startable: false, error: 'west2 的 Codey 版本太旧', agents: null },
    });
    fireEvent.click((await card(3)).getByRole('button', { name: '直接开工…' }));
    await screen.findByText('west2 的 Codey 版本太旧');
    submit('开工');
    await waitFor(() => expect(screen.getAllByText('west2 的 Codey 版本太旧')).toHaveLength(2));
    expect(sent('POST', '/ado/intake/items/3/start')).toHaveLength(0);
  });

  it('diagnoses at once where the triage chose, and asks where when it chose nothing', async () => {
    const chosen = item(4, { triage: { verdict: 'actionable', directory: { nodeId: NODE_B, path: '/root/tools' } } });
    const { sent } = renderTab({
      'GET /ado/intake/items': { items: [chosen, item(5, { triage: { verdict: 'needs_info' } })], settings: SETTINGS },
      'POST /ado/intake/items/4/diagnose': { item: { ...chosen, status: 'diagnose_queued' } },
      'POST /ado/intake/items/5/diagnose': { item: item(5, { status: 'diagnose_queued' }) },
    });
    fireEvent.click((await card(4)).getByRole('button', { name: '诊断' }));
    await waitFor(() => expect(sent('POST', '/ado/intake/items/4/diagnose')[0]?.body).toEqual({}));

    fireEvent.click((await card(5)).getByRole('button', { name: '诊断…' }));
    fireEvent.change(screen.getByLabelText('在哪里诊断'), { target: { value: `${NODE_B}\n/root/tools` } });
    await waitFor(() => expect((screen.getByLabelText('模型') as HTMLSelectElement).value).toBe('gpt-6.3-astra'));
    submit('诊断');
    await waitFor(() =>
      expect(sent('POST', '/ado/intake/items/5/diagnose')[0]?.body).toEqual({
        nodeId: NODE_B, path: '/root/tools', provider: 'codex', model: 'gpt-6.3-astra', effort: 'xhigh', permissionMode: 'bypassPermissions',
      }));
  });

  it('writes a rejection only with a reason, naming whom it goes to', async () => {
    const wrong = item(6, { triage: { verdict: 'not_ours', reason: '这是别的团队的' }, diagnosisSession: SESSION });
    const { sent } = renderTab({
      'GET /ado/intake/items': { items: [wrong], settings: SETTINGS },
      'POST /ado/intake/items/6/reject': { item: { ...wrong, status: 'rejected' } },
    });
    fireEvent.click((await card(6)).getByRole('button', { name: '退回…' }));
    const reason = screen.getByLabelText('理由') as HTMLTextAreaElement;
    expect(reason.value).toBe('这是别的团队的');
    screen.getByText('诊断会话会归档；之后再诊断时自动恢复。');
    fireEvent.change(reason, { target: { value: ' ' } });
    submit('退回');
    await screen.findByText('请填写退回的理由');
    fireEvent.change(reason, { target: { value: '不归我们' } });
    fireEvent.change(screen.getByLabelText('指派'), { target: { value: 'email' } });
    submit('退回');
    await screen.findByText('请填写退回时指派给谁');
    fireEvent.change(screen.getByLabelText('指派给谁'), { target: { value: 'a@example.com' } });
    submit('退回');
    await waitFor(() =>
      expect(sent('POST', '/ado/intake/items/6/reject')[0]?.body).toEqual({ text: '不归我们', assignTo: 'a@example.com', close: 'completed' }));
  });

  it('never fills in a rejection from a diagnosis that says the item is ours', async () => {
    renderTab({
      'GET /ado/intake/items': {
        items: [item(7, { status: 'diagnosed', diagnosisSession: SESSION, diagnosis: { verdict: 'needs_info', summary: '看不出根因' } })],
        settings: SETTINGS,
      },
    });
    fireEvent.click((await card(7)).getByRole('button', { name: '退回…' }));
    expect((screen.getByLabelText('理由') as HTMLTextAreaElement).value).toBe('');
  });

  it('shows a refused action and reads the list again', async () => {
    const { sent, onNotify } = renderTab({
      'GET /ado/intake/items': { items: [item(8, { status: 'ignored' })], settings: SETTINGS },
      'POST /ado/intake/items/8/triage': new PortalError(409, '工单状态已变化，请刷新'),
    });
    fireEvent.click((await card(8)).getByRole('button', { name: '重新分诊' }));
    await waitFor(() => expect(onNotify).toHaveBeenCalledWith('工单状态已变化，请刷新', 'error'));
    await waitFor(() => expect(sent('GET', '/ado/intake/items')).toHaveLength(2));
  });

  it('removes a record only after asking', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    const { sent } = renderTab({
      'GET /ado/intake/items': { items: [item(9, { status: 'done' })], settings: SETTINGS },
      'POST /ado/intake/items/9/remove': { item: null },
    });
    const remove = (await card(9)).getByRole('button', { name: '移除' });
    fireEvent.click(remove);
    expect(sent('POST', '/ado/intake/items/9/remove')).toHaveLength(0);
    fireEvent.click(remove);
    await waitFor(() => expect(sent('POST', '/ado/intake/items/9/remove')).toHaveLength(1));
    expect(confirm.mock.calls[0][0]).toContain('只删除 Codey 里的记录');
  });

  it('looks again while an item is under way', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { sent } = renderTab({ 'GET /ado/intake/items': { items: [item(10, { status: 'triaging' })], settings: SETTINGS } });
    await card(10);
    expect(sent('GET', '/ado/intake/items')).toHaveLength(1);
    await act(() => vi.advanceTimersByTimeAsync(10_500));
    expect(sent('GET', '/ado/intake/items').length).toBeGreaterThan(1);
  });

  it('shows a diagnosis without a conclusion, the cross-check and how the item came', async () => {
    renderTab({
      'GET /ado/links': { links: [{ id: 'l-1', name: '活跃 Bug', url: 'https://dev.azure.com/acme/shop/_queries/query/1', auto: {} }] },
      'GET /ado/intake/items': {
        items: [
          item(11, { status: 'diagnosed', diagnosisSession: SESSION, diagnosis: { text: '只有一段话', latest: '后来又说了什么' }, receivedBy: 'auto', sourceLinkId: 'l-1' }),
          item(12, {
            status: 'diagnosed', diagnosisSession: SESSION, diagnosis: { verdict: 'fix', confidence: 'high' },
            crossCheck: { provider: 'claude', nodeId: NODE_A, sessionId: 'check-1', result: { verdict: 'fix', confidence: 'medium', summary: '同意', agrees: true, rootCause: '空指针' } },
          }),
        ],
        settings: SETTINGS,
      },
    });
    const first = await card(11);
    first.getByText('诊断回复（没有诊断块）');
    first.getByText('后来又说了什么');
    await waitFor(() => first.getByText(/由 Query「活跃 Bug」自动接收/));
    first.getByText(/诊断会话在 west2/);
    const second = await card(12);
    second.getByText(/结论一致但置信度非高，由你决定/);
    second.getByText('根因：空指针');
  });
});

describe('Work Items filters', () => {
  it('narrows the items by status and by words', async () => {
    renderTab({
      'GET /ado/intake/items': {
        items: [item(31, { title: 'Safari 登录循环' }), item(32, { status: 'started', title: '换签名' }), item(33, { status: 'done', title: '归档旧任务' })],
        settings: SETTINGS,
      },
    });
    await card(31);
    const shown = () => screen.queryAllByTestId(/^ado-item-/).map((node) => node.dataset.testid);
    expect(shown()).toEqual(['ado-item-31', 'ado-item-32', 'ado-item-33']);
    const filters = within(screen.getByRole('group', { name: '工单状态筛选' }));
    fireEvent.click(filters.getByRole('button', { name: /进行中/ }));
    expect(shown()).toEqual(['ado-item-32']);
    fireEvent.click(filters.getByRole('button', { name: /全部工单/ }));
    fireEvent.change(screen.getByRole('searchbox', { name: '筛选 Work Items' }), { target: { value: 'safari' } });
    expect(shown()).toEqual(['ado-item-31']);
  });
});

describe('ADO queries', () => {
  const LINKS = [
    { id: 'l-1', name: '第一个', url: 'https://dev.azure.com/acme/shop/_queries/query/1', auto: null },
    { id: 'l-2', name: '第二个', url: 'https://dev.azure.com/acme/shop/_queries/query/2', auto: null },
  ];
  const result = (id: number) => ({ title: `结果 ${id}`, queryType: 'flat', items: [{ id, title: `查到 ${id}`, url: `https://dev.azure.com/acme/shop/_workitems/edit/${id}` }] });

  it('never receives one query’s items in the name of another', async () => {
    const { sent } = renderTab({
      'GET /ado/links': { links: LINKS },
      'GET /ado/intake/items': { items: [], settings: SETTINGS },
      'POST /ado/links/l-1/run': result(21),
      'POST /ado/links/l-2/run': new PortalError(502, 'Azure 登录已过期'),
      'POST /ado/intake/receive': { items: [], skipped: [{ id: 21, reason: '已关闭' }] },
    });
    const run = async (index: number) => {
      await waitFor(() => expect((screen.getAllByRole('button', { name: '执行' })[index] as HTMLButtonElement).disabled).toBe(false));
      fireEvent.click(screen.getAllByRole('button', { name: '执行' })[index]);
    };
    await screen.findByText('第一个');
    await run(0);
    await screen.findByText('查到 21');
    fireEvent.click(screen.getByRole('button', { name: '接收' }));
    await screen.findByText('1 个没有接收：#21 已关闭');
    expect(sent('POST', '/ado/intake/receive')[0].body).toEqual({ linkId: 'l-1', ids: [21] });

    await run(1);
    await screen.findByText('Azure 登录已过期');
    expect(screen.queryByText('查到 21')).toBeNull();
  });

  it('runs the automatic queries once one is made automatic, and shows what went wrong', async () => {
    const { sent, onNotify } = renderTab({
      'GET /ado/links': { links: LINKS.slice(0, 1) },
      'GET /ado/intake/items': { items: [], settings: SETTINGS },
      'PATCH /ado/links/l-1': { link: { ...LINKS[0], auto: { polledAt: null, error: null } } },
      'POST /ado/intake/refresh': { items: [], settings: SETTINGS, error: '「第一个」执行失败' },
    });
    fireEvent.click(await screen.findByRole('button', { name: '开启自动接收' }));
    await waitFor(() => expect(sent('POST', '/ado/intake/refresh')).toHaveLength(1));
    await screen.findByText('「第一个」执行失败');
    expect(onNotify).not.toHaveBeenCalledWith('已检查 ADO 工单', 'success');
    expect(sent('PATCH', '/ado/links/l-1')[0].body).toEqual({ auto: true });
  });
});

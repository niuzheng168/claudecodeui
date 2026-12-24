import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/modules/i18n';
import { WorkbenchActionsContext } from '@/modules/workbench-shell/actions';
import { WorkbenchMenuProvider } from '@/modules/workbench-shell/menus';
import { ProjectHubPanel } from '@/modules/workbench-shell/panels/project';
import { WorkbenchStoreContext, useWorkbenchKey } from '@/modules/workbench-shell/store';
import type { WorkbenchMachineSummary } from '@/modules/workbench-shell/store';
import {
  NODE_A,
  NODE_B,
  Refusal,
  createEngineFixture,
  listedProject,
} from '@/modules/workbench-shell/tests/engineFixture';

type Fixture = ReturnType<typeof createEngineFixture>;

const status = (overrides: Record<string, unknown> = {}) => ({
  state: 'open', isDraft: false, hasConflicts: false, ciPending: 0, ciFailed: 0, ciPassed: 3, unresolvedComments: 0, approvalSatisfied: false, autoMergeEnabled: false, ...overrides,
});
const tracking = {
  status: 'tracking', checks: 2, nextCheckAt: '2026-12-22T13:00:00Z', stages: [{ name: 'TIP', state: 'deployed' }, { name: 'Prod', state: 'pending' }],
};
const pull = (number: number, sessionId: string, overrides: Record<string, unknown> = {}) => ({
  url: `https://github.com/acme/app/pull/${number}`, platform: 'github', repository: 'acme/app', number, title: `PR ${number}`,
  status: status(), sessions: [{ nodeId: NODE_A, sessionId, role: 'created' }], drives: [], ...overrides,
});
const merged = pull(7, 's-1', {
  status: status({ state: 'merged' }),
  drives: [{ nodeId: NODE_A, sessionId: 's-1', status: 'merged', workerSessionId: 'w', progress: { wakeups: 1, maxWakeups: 5, deploy: tracking } }],
});
const failing = pull(8, 's-2', { status: status({ ciFailed: 2 }) });

const item = (id: number, overrides: Record<string, unknown> = {}) => ({
  id, title: `Item ${id}`, url: `https://dev.azure.com/contoso/P/_workitems/edit/${id}`, status: 'active', type: 'Task', state: 'Active',
  assignedTo: '', group: false, after: [], pullRequests: [], ...overrides,
});
const PLAN = {
  organization: 'contoso', truncated: false, counts: { total: 2, done: 1, ready: 0 }, root: item(1, { title: '迁移接口' }), outside: [],
  nodes: [item(2, { title: '先做协议', status: 'done' }), item(3, { title: '再做服务', after: [2], pullRequests: [merged.url] })],
  layout: {
    width: 560, height: 94, edges: [{ from: 2, to: 3, path: 'M248 47H312', open: false }],
    boxes: [{ id: 2, x: 12, y: 12, width: 236, height: 70 }, { id: 3, x: 312, y: 12, width: 236, height: 70 }],
  },
};

function Hub({ fixture }: { fixture: Fixture }) {
  const route = useWorkbenchKey('activeRoute');
  const project = useWorkbenchKey('projectsById')[projectId];
  const nodesById = useWorkbenchKey('nodesById');
  const sessionsByKey = useWorkbenchKey('sessionsByKey');
  if (!project) return null;
  return (
    <ProjectHubPanel
      project={project}
      projects={[project]}
      machines={Object.values(nodesById) as WorkbenchMachineSummary[]}
      sessions={Object.values(sessionsByKey)}
      portalApi={fixture.portalApi}
      registry={fixture.registry}
      activeTab={route.kind === 'project' ? route.tab : 'delivery'}
      onTabChange={(tab) => fixture.navigate({ kind: 'project', projectId, tab })}
    />
  );
}

let fixture: Fixture;
// A project of its own per test: the page keeps what it last read of each.
let projectId = '';
let opened = 0;
const open = async ({ portal = {}, machine = {} }: { portal?: Record<string, unknown>; machine?: Record<string, unknown> } = {}) => {
  opened += 1;
  projectId = `p-${opened}`;
  const path = `/api/workbench/projects/${projectId}`;
  fixture = createEngineFixture({
    route: { kind: 'project', projectId, tab: 'delivery' },
    portal: {
      'GET /api/workbench/projects': {
        projects: [{ id: projectId, name: 'Voice', description: '语音', home: 'voice', directories: [{ nodeId: NODE_A, path: '/x' }, { nodeId: NODE_B, path: '/y' }], repos: [] }],
        sessions: ['s-1', 's-2', 's-3'].map((sessionId) => ({ nodeId: NODE_A, sessionId, projectId })),
        unwatched: [{ nodeId: NODE_A, sessionId: 's-3' }],
      },
      'PUT /api/workbench/unwatched': ({ body }: { body: { sessions: unknown[]; unwatched: boolean } }) =>
        ({ unwatched: body.unwatched ? [{ nodeId: NODE_A, sessionId: 's-3' }, ...body.sessions] : [] }),
      [`GET ${path}/pull-requests`]: { pullRequests: [merged, failing], unknown: 0, nodes: [{ nodeId: NODE_A, ok: true }], generatedAt: '2026-12-22T12:00:00.000Z' },
      [`GET ${path}/plans`]: { plans: [PLAN], pullRequests: [merged], others: [], organizations: [{ name: 'contoso' }] },
      [`GET ${path}/memory`]: { memory: [], total: 12, proposals: [{ id: 'n-1' }] },
      ...Object.fromEntries(Object.entries(portal).map(([route, answer]) => [route.replace('PROJECT', path), answer])),
    },
    machines: {
      [NODE_A]: {
        'GET /api/projects': [listedProject('dir', '/x', [
          { id: 's-1', summary: '服务迁移' }, { id: 's-2', summary: '修 CI' }, { id: 's-3', summary: '先放着' },
        ])],
        ...machine,
      },
      [NODE_B]: { 'GET /api/projects': [] },
    },
  });
  await fixture.start();
  render(
    <WorkbenchStoreContext.Provider value={fixture.store}>
      <WorkbenchActionsContext.Provider value={fixture.actions}>
        <WorkbenchMenuProvider><Hub fixture={fixture} /></WorkbenchMenuProvider>
      </WorkbenchActionsContext.Provider>
    </WorkbenchStoreContext.Provider>,
  );
  return fixture;
};
const settle = () => act(async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  fixture.engine.flush();
});

beforeAll(async () => { await i18n.changeLanguage('zh-CN'); });
beforeEach(() => window.localStorage.clear());
afterEach(() => fixture.stop());

describe('a project\'s page', () => {
  it('starts with 全面贯彻 and has no tab for sessions or a pipeline', async () => {
    await open();
    expect(screen.getAllByRole('tab').map((tab) => tab.getAttribute('data-testid'))).toEqual(
      ['delivery', 'prs', 'ado', 'memory', 'automations', 'settings'].map((tab) => `project-tab-${tab}`),
    );
    expect(screen.getByRole('tab', { selected: true }).textContent).toContain('全面贯彻');
    expect(screen.getByText('2 机器 · 2 目录')).toBeTruthy();
    // What a session proposed for the memory waits for the user, on whichever tab they are.
    expect((await screen.findByTestId('project-tab-dot-memory')).getAttribute('title')).toBe('1 条会话提交的记录等你确认');
    expect((await screen.findByTestId('project-tab-dot-delivery')).getAttribute('title')).toBe('1 个 PR 需要你');
  });

  it('draws the plans as a graph, opens an item\'s PR below it, and lists the PRs no graph has', async () => {
    const { callsTo } = await open();
    const plan = await screen.findByRole('region', { name: '迁移接口' });
    expect(within(plan).getByText('1/2 项完成')).toBeTruthy();
    expect(callsTo(`/api/workbench/projects/${projectId}/plans`)[0].path).toContain('drawn=1');
    expect(callsTo(`/api/workbench/projects/${projectId}/pull-requests`)[0].path).toContain('active=1');

    expect(within(plan).queryByText('PR 7')).toBeNull();
    fireEvent.click(within(plan).getByText('再做服务'));
    expect(within(plan).getByText('PR 7')).toBeTruthy();
    expect(within(plan).getByRole('button', { name: '服务迁移 · machine-1' })).toBeTruthy();

    const loose = screen.getByRole('article', { name: '#8 PR 8' });
    fireEvent.click(within(loose).getByRole('button', { name: '修 CI · machine-1' }));
    expect(fixture.navigate).toHaveBeenLastCalledWith({ kind: 'session', nodeId: NODE_A, sessionId: 's-2' }, expect.anything());
  });

  it('marks a rollout done on its session\'s machine and offers the way back', async () => {
    const drivePath = '/api/providers/sessions/s-1/pull-requests/auto-drive';
    const { calls, toasts } = await open({
      machine: {
        [`POST ${drivePath}/rollout-done`]: ({ body }: { body: { prUrl: string } }) => ({
          data: {
            drive: {
              id: 'd', sessionId: 's-1', prUrl: body.prUrl, platform: 'github', prNumber: 7, status: 'merged', config: {}, wakeups: 1, maxWakeups: 5,
              deploy: { status: 'succeeded', checks: 2, report: { state: 'done', stages: [], reportedAt: '' } },
            },
          },
        }),
      },
    });
    const plan = await screen.findByRole('region', { name: '迁移接口' });
    fireEvent.click(within(plan).getByText('再做服务'));
    fireEvent.click(within(plan).getByRole('button', { name: /标记完成/ }));
    await waitFor(() => expect(toasts().at(-1)?.message).toBe('已标记完成：PR 7'));
    expect(calls.filter((call) => call.where === NODE_A && call.method === 'POST' && call.path.includes('s-1')).map((call) => call.body)).toEqual([{ prUrl: merged.url }]);
    expect(toasts().at(-1)?.action?.label).toBeTruthy();
  });

  it('says which machine is too old to mark a rollout done', async () => {
    await open();
    const plan = await screen.findByRole('region', { name: '迁移接口' });
    fireEvent.click(within(plan).getByText('再做服务'));
    fireEvent.click(within(plan).getByRole('button', { name: /标记完成/ }));
    expect((await within(plan).findByRole('alert')).textContent).toBe('没有成功：这台机器的 Codey 版本较旧，更新后才能标记完成');
  });

  it('puts what the user does not watch last, whether it has a PR or not', async () => {
    const { callsTo } = await open();
    const loose = await screen.findByRole('article', { name: '#8 PR 8' });
    expect(screen.getByRole('region', { name: '已取消关注（1）' }).textContent).toContain('先放着');

    fireEvent.click(within(loose).getByRole('button', { name: '取消关注' }));
    await settle();
    const unwatched = await screen.findByRole('region', { name: '已取消关注（2）' });
    expect(within(unwatched).getByRole('article', { name: '#8 PR 8' })).toBeTruthy();
    expect(callsTo('/api/workbench/unwatched', 'PUT')[0].body).toEqual({ sessions: [{ nodeId: NODE_A, sessionId: 's-2' }], unwatched: true });
    // It no longer asks for the user.
    expect(screen.queryByTestId('project-tab-dot-delivery')).toBeNull();
    expect(screen.getByTestId('project-tab-count-delivery').textContent).toBe('1');
  });

  it('keeps the other half when one of the two lists fails', async () => {
    await open({ portal: { 'GET PROJECT/plans': new Refusal(502, { error: 'Azure DevOps 没有响应' }) } });
    expect((await screen.findByText('工单 读取失败：Azure DevOps 没有响应'))).toBeTruthy();
    expect(screen.getByRole('article', { name: '#7 PR 7' })).toBeTruthy();
    expect(screen.getByRole('article', { name: '#8 PR 8' })).toBeTruthy();
  });

  it('carries a plan out: the dialog offers its items and where to do them, and what was chosen is sent', async () => {
    const machine = {
      machine: 'machine-1', startable: true, tasks: true,
      agents: { claude: { available: true, models: [{ value: 'opus', label: 'Opus', efforts: ['high', 'xhigh'], defaultEffort: 'high' }], defaultModel: 'opus', permissionModes: ['default', 'bypassPermissions'], defaultPermissionMode: 'default' } },
    };
    const { callsTo, toasts } = await open({ portal: {
      'GET PROJECT/plan-runs/options': {
        items: [
          { id: 2, title: '先做协议', step: 'done', pullRequests: 0, selectable: false, checked: false },
          { id: 3, title: '再做服务', step: 'pr', pullRequests: 1, selectable: true, checked: true },
          { id: 4, title: '文档', step: 'waiting', waitsFor: [3], open: true, pullRequests: 0, selectable: true, checked: true },
          { id: 5, title: '别人的', step: 'queued', note: 'other_person', assignedTo: '小王', open: true, pullRequests: 0, selectable: true, checked: false },
        ],
        places: [{ nodeId: NODE_A, path: '/x', task: true }, { nodeId: NODE_B, path: '/y', task: false }], run: null,
        choice: { how: {}, until: {}, session: null, goal: 'rollout', advance: 'merge', maxParallel: 2, updateItems: true, nodeId: NODE_A, path: '/x', provider: 'claude', model: '', effort: 'xhigh', permission: 'bypassPermissions', note: '' },
        addedHows: [{ id: 'cloud', label: { zh: '改代码 · 云端', en: 'Code · Cloud' }, hint: { zh: '云端：云端的 agent 写代码。', en: 'Cloud: an agent in the cloud writes the code.' }, away: true }],
      },
      'GET PROJECT/ado/intake/start-options': machine,
      'PUT PROJECT/plan-runs': { run: { id: 'r-1', status: 'running' } },
    } });
    const plan = await screen.findByRole('region', { name: '迁移接口' });
    fireEvent.click(within(plan).getByRole('button', { name: '一键全面贯彻…' }));
    const dialog = within(await screen.findByRole('dialog', { name: '全面贯彻：迁移接口' }));
    await dialog.findByText('做哪些（已选 2 项）');
    expect(callsTo(`/api/workbench/projects/${projectId}/plan-runs/options`)[0].path).toContain('organization=contoso&root=1');
    expect(dialog.getByText('指派给 小王')).toBeTruthy();
    expect(dialog.getByText('等 #3')).toBeTruthy();
    expect((dialog.getByRole('checkbox', { name: /先做协议/ }) as HTMLInputElement).disabled).toBe(true);
    // Nobody is asked how far a PR goes; without a session that knows the plan, the rest is the user's.
    expect(dialog.queryByLabelText('每个 PR 做到哪一步')).toBeNull();
    expect((dialog.getByLabelText('补充说明') as HTMLTextAreaElement).value).toBe('');
    fireEvent.change(dialog.getByLabelText('#4 怎么做'), { target: { value: 'cloud' } });
    expect(dialog.queryByLabelText(/同时做几个会话/)).toBeNull();
    fireEvent.change(dialog.getByLabelText('#4 怎么做'), { target: { value: 'operate' } });
    dialog.getByLabelText('同时做几个会话');
    expect((dialog.getByLabelText('在哪里做') as HTMLSelectElement).options.length).toBe(2);
    await dialog.findByText(/完全访问/);
    fireEvent.click(dialog.getByRole('button', { name: '开始全面贯彻' }));
    await waitFor(() => expect(toasts().at(-1)?.message).toContain('全面贯彻开始了'));
    expect(callsTo(`/api/workbench/projects/${projectId}/plan-runs`, 'PUT')[0].body).toEqual({
      organization: 'contoso', root: 1, items: [3, 4], how: { 3: 'local', 4: 'operate' }, until: {}, session: null, maxParallel: 2, updateItems: true,
      nodeId: NODE_A, path: '/x', provider: 'claude', note: '', model: '', effort: 'xhigh', permission: 'bypassPermissions',
    });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('carries a plan out with GitHub Copilot only where the machine runs it itself', async () => {
    const copilot = (permissionModes: string[]) => ({
      available: true, models: [{ value: 'gpt-6.2', label: 'GPT-6.2', efforts: ['high', 'xhigh'], defaultEffort: 'medium' }],
      defaultModel: 'gpt-6.2', permissionModes, defaultPermissionMode: 'bypassPermissions',
    });
    // Begun in a Copilot session; the project's other machine is from before the native harness.
    const { callsTo } = await open({ portal: {
      'GET PROJECT/plan-runs/options': {
        items: [{ id: 3, title: '再做服务', step: 'queued', open: true, pullRequests: 0, selectable: true, checked: true }],
        places: [{ nodeId: NODE_A, path: '/x', task: true }, { nodeId: NODE_B, path: '/y', task: false }], run: null,
        choice: { how: {}, until: {}, session: null, maxParallel: 2, updateItems: true, nodeId: NODE_A, path: '/x', provider: 'copilot', model: '', effort: '', permission: '', note: '' },
        addedHows: [],
      },
      'GET PROJECT/ado/intake/start-options': ({ url }: { url: URL }) => (url.searchParams.get('nodeId') === NODE_A
        ? { machine: 'machine-1', startable: true, tasks: true, agents: { copilot: copilot(['default', 'auto', 'bypassPermissions']) } }
        : { machine: 'machine-2', startable: true, tasks: true, agents: { copilot: copilot(['default', 'bypassPermissions']) } }),
      'PUT PROJECT/plan-runs': { run: { id: 'r-1', status: 'running' } },
    } });
    fireEvent.click(within(await screen.findByRole('region', { name: '迁移接口' })).getByRole('button', { name: '一键全面贯彻…' }));
    const dialog = within(await screen.findByRole('dialog', { name: '全面贯彻：迁移接口' }));
    await dialog.findByText(/GitHub Copilot · GPT-6\.2 · xhigh/);

    const place = dialog.getByLabelText('在哪里做');
    fireEvent.change(place, { target: { value: `${NODE_B}\n/y` } });
    await dialog.findByText('machine-2 的 Codey 版本还不支持 GitHub Copilot，请先更新这台机器，或选别的 Agent。');
    fireEvent.click(dialog.getByRole('button', { name: '开始全面贯彻' }));
    await waitFor(() => expect(dialog.getAllByText(/^machine-2 的 Codey 版本还不支持/)).toHaveLength(2));
    expect(callsTo(`/api/workbench/projects/${projectId}/plan-runs`, 'PUT')).toHaveLength(0);

    fireEvent.change(place, { target: { value: `${NODE_A}\n/x` } });
    await dialog.findByText(/GitHub Copilot · GPT-6\.2 · xhigh/);
    fireEvent.click(dialog.getByRole('button', { name: '开始全面贯彻' }));
    await waitFor(() => expect(callsTo(`/api/workbench/projects/${projectId}/plan-runs`, 'PUT')[0]?.body).toMatchObject({ provider: 'copilot', effort: 'xhigh' }));
  });

  it('shows how far a plan is, takes the user\'s answer for an item, and stops it', async () => {
    const run = {
      id: 'r-1', status: 'running', counts: { total: 2, done: 1, working: 0, needsUser: 1 },
      steps: [{ id: 2, step: 'reached' }, { id: 3, step: 'needs_user', needsUser: true, detail: '用哪个库？', session: { nodeId: NODE_A, sessionId: 's-1' }, actions: ['retry', 'confirm'] }],
    };
    const { callsTo, toasts } = await open({ portal: {
      'GET PROJECT/plans': { plans: [{ ...PLAN, run }], pullRequests: [merged], others: [], organizations: [{ name: 'contoso' }] },
      'POST PROJECT/plan-runs/r-1/items/3': { ok: true },
      'POST PROJECT/plan-runs/r-1/stop': { run: { id: 'r-1', status: 'stopped', problems: [{ item: 3, error: '会话没有停下：机器没有回应' }] } },
    } });
    const plan = await screen.findByRole('region', { name: '迁移接口' });
    expect(within(plan).getByText('1/2 项做完')).toBeTruthy();
    fireEvent.click(within(plan).getByRole('button', { name: '#3 再做服务, 进行中, 需要你 · 会话等你处理' }));
    expect(within(plan).getByText('用哪个库？')).toBeTruthy();
    fireEvent.click(within(plan).getByRole('button', { name: '打开会话' }));
    expect(fixture.navigate).toHaveBeenLastCalledWith({ kind: 'session', nodeId: NODE_A, sessionId: 's-1' }, expect.anything());
    fireEvent.click(within(plan).getByRole('button', { name: '确认做完了' }));
    await waitFor(() => expect(callsTo(`/api/workbench/projects/${projectId}/plans`).at(-1)?.path).toContain('refresh=1'));
    expect(callsTo(`/api/workbench/projects/${projectId}/plan-runs/r-1/items/3`, 'POST')[0].body).toEqual({ action: 'confirm' });

    fireEvent.click(within(plan).getByRole('button', { name: '停止…' }));
    const dialog = within(await screen.findByRole('dialog', { name: '停止全面贯彻：迁移接口' }));
    fireEvent.click(dialog.getByRole('button', { name: '停止' }));
    await waitFor(() => expect(toasts().at(-1)?.message).toBe('已停止，但有 1 处没有停下：#3 会话没有停下：机器没有回应'));
    expect(callsTo(`/api/workbench/projects/${projectId}/plan-runs/r-1/stop`, 'POST')[0].body).toEqual({ work: true });
  });

  it('moves between tabs with the keyboard and starts a session in the project', async () => {
    const start = vi.spyOn((await open()).actions, 'startNewSession').mockResolvedValue();
    fireEvent.keyDown(screen.getByTestId('project-tab-delivery'), { key: 'ArrowLeft' });
    expect(fixture.navigate).toHaveBeenLastCalledWith({ kind: 'project', projectId, tab: 'settings' });
    fireEvent.click(screen.getByTestId('project-hub-new-session-btn'));
    expect(start).toHaveBeenCalledWith({ projectId });
  });
});

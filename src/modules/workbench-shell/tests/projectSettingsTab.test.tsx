import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WorkbenchActionsContext } from '@/modules/workbench-shell/actions';
import type { WorkbenchActions } from '@/modules/workbench-shell/actions';
import { toAutomationProjectSummary } from '@/modules/workbench-shell/panels/project/automationsAdapter';
import { ProjectSettingsTab } from '@/modules/workbench-shell/panels/project/ProjectSettingsTab';
import { WorkbenchStoreContext, createWorkbenchStore } from '@/modules/workbench-shell/store';
import type { WorkbenchProject, WorkbenchRepository } from '@/modules/workbench-shell/store';
import {
  MACHINES,
  NODE_A,
  NODE_B,
  PROJECT,
  mockPortal,
  mockRegistry,
  resetTabs,
} from '@/modules/workbench-shell/tests/projectTabFixtures';

const SETTINGS = {
  autoDiagnose: true, maxDiagnoses: 2, provider: 'codex', model: 'gpt-6.3-astra', effort: 'xhigh', permission: 'bypassPermissions',
  autoExecute: false, crossCheck: null,
};
const HOME_STATUS = { path: '/home/zhn/voice-agent', exists: true, repos: [{ name: 'web', state: 'ready' }, { name: 'service', state: 'ready' }], tasks: true };

const repository = (nodeId: string, name: string): WorkbenchRepository => ({
  key: `g:${nodeId}:${name}`, nodeId, groupKey: name, name, path: `/root/${name}`, isStarred: false, mainEntry: 0, sessionKeys: [],
  total: 0, time: 0, covered: false, entries: [],
});

function renderTab({
  project = PROJECT,
  routes = {},
  machine = () => undefined,
}: {
  project?: WorkbenchProject;
  routes?: Record<string, unknown>;
  machine?: (nodeId: string, path: string, body: unknown) => unknown;
} = {}) {
  const portal = mockPortal({ 'GET /ado/intake/settings': { settings: SETTINGS }, 'PATCH ': { project, released: 0 }, ...routes });
  const onProjectUpdated = vi.fn();
  const onProjectDeleted = vi.fn();
  const onNotify = vi.fn();
  const store = createWorkbenchStore({
    nodeIds: MACHINES.map(({ id }) => id),
    nodesById: Object.fromEntries(MACHINES.map((entry) => [entry.id, entry])),
    projectsById: { [project.id]: project },
    repositories: [repository(NODE_B, 'tools'), repository(NODE_B, 'codey')],
  });
  const actions = {
    addProjectDirectory: vi.fn(async () => {
      throw new Error('这台机器太旧');
    }),
    removeProjectDirectory: vi.fn(async () => {}),
  };
  render(
    <WorkbenchStoreContext.Provider value={store}>
      <WorkbenchActionsContext.Provider value={actions as unknown as WorkbenchActions}>
        <ProjectSettingsTab
          project={project}
          machines={MACHINES}
          portalApi={portal.portalApi}
          transportRegistry={mockRegistry((nodeId, path, body) =>
            machine(nodeId, path, body) ?? (path === '/api/project-home/status' ? { data: HOME_STATUS } : undefined))}
          onProjectUpdated={onProjectUpdated}
          onProjectDeleted={onProjectDeleted}
          onNotify={onNotify}
        />
      </WorkbenchActionsContext.Provider>
    </WorkbenchStoreContext.Provider>,
  );
  return { ...portal, onProjectUpdated, onProjectDeleted, onNotify, actions };
}

beforeEach(resetTabs);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('ProjectSettingsTab', () => {
  it('turns 自动推进 on through the project itself', async () => {
    const { sent, onProjectUpdated } = renderTab({ routes: { 'PATCH ': { project: { ...PROJECT, autoDrive: true }, released: 0 } } });
    const section = within(screen.getByTestId('project-autodrive-settings'));
    section.getByText('关：在会话的「全面贯彻」里手动点「持续攻坚」');
    fireEvent.click(section.getByRole('button', { name: '修改…' }));
    fireEvent.click(screen.getByLabelText('打开：项目会话新建的 PR 自动持续攻坚'));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(sent('PATCH', '')[0]?.body).toEqual({ autoDrive: true }));
    await waitFor(() => expect(onProjectUpdated).toHaveBeenCalledWith(expect.objectContaining({ autoDrive: true })));
  });

  it('allows what the Portal allows, and offers no archiving, which it does not know', () => {
    renderTab();
    expect((screen.getByLabelText('项目名称') as HTMLInputElement).maxLength).toBe(80);
    expect((screen.getByLabelText('说明') as HTMLTextAreaElement).maxLength).toBe(2000);
    expect(screen.queryByText(/归档项目/)).toBeNull();
  });

  it('changes how work items are diagnosed, with a cross-check by the other agent', async () => {
    const agents = {
      claude: { models: [{ value: 'opus', label: 'Opus', efforts: ['xhigh'] }], defaultModel: 'opus', permissionModes: [] },
      codex: { models: [{ value: 'gpt-6.3-astra', label: 'Astra', efforts: ['xhigh'] }], defaultModel: 'gpt-6.3-astra', permissionModes: [] },
    };
    const { sent } = renderTab({
      routes: {
        'GET /ado/intake/start-options': { machine: 'usw2', startable: true, agents },
        'PUT /ado/intake/settings': { settings: { ...SETTINGS, maxDiagnoses: 3 } },
      },
    });
    const section = within(screen.getByTestId('project-ado-settings'));
    await section.findByText('2 个，多的排队');
    fireEvent.click(section.getByRole('button', { name: '修改…' }));
    await screen.findByText(/模型和 effort 按 usw2 列出/);
    fireEvent.change(screen.getByLabelText('自动执行'), { target: { value: 'checked' } });
    expect((screen.getByLabelText('交叉验证 Agent') as HTMLSelectElement).value).toBe('claude');
    fireEvent.change(screen.getByLabelText('同时诊断上限'), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() =>
      expect(sent('PUT', '/ado/intake/settings')[0]?.body).toEqual({
        ...SETTINGS, maxDiagnoses: 3, autoExecute: true, crossCheck: { provider: 'claude', model: '', effort: 'xhigh' },
      }));
    await section.findByText('3 个，多的排队');
  });

  it('adds and removes directories through the shared actions, which link worktrees and offer to undo', async () => {
    const { actions } = renderTab();
    const section = within(screen.getByTestId('project-directories-settings'));
    expect(section.queryByRole('button', { name: /^tools/ })).toBeNull();
    fireEvent.click(section.getByRole('button', { name: /^codey/ }));
    await waitFor(() => expect(actions.addProjectDirectory).toHaveBeenCalledWith(PROJECT.id, { nodeId: NODE_B, path: '/root/codey' }));
    await section.findByText('这台机器太旧');

    fireEvent.click(section.getByRole('button', { name: '移除目录 /root/tools' }));
    await waitFor(() => expect(actions.removeProjectDirectory).toHaveBeenCalledWith(PROJECT.id, { nodeId: NODE_B, path: '/root/tools' }));
  });

  it('saves the name and description, and deletes the project after asking', async () => {
    const { sent, onProjectUpdated, onProjectDeleted } = renderTab({ routes: { 'DELETE ': { deleted: true } } });
    fireEvent.change(screen.getByLabelText('项目名称'), { target: { value: ' Voice Agent 2 ' } });
    fireEvent.click(screen.getByTestId('project-settings-save-btn'));
    await waitFor(() => expect(sent('PATCH', '')[0]?.body).toEqual({ name: 'Voice Agent 2', description: '' }));
    await waitFor(() => expect(onProjectUpdated).toHaveBeenCalled());

    fireEvent.click(screen.getByTestId('project-delete-btn'));
    expect(sent('DELETE', '')).toHaveLength(0);
    fireEvent.click(screen.getByTestId('project-confirm-delete-btn'));
    await waitFor(() => expect(onProjectDeleted).toHaveBeenCalledWith(PROJECT.id));
  });

  it('follows a clone until it is done', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let reads = 0;
    renderTab({
      machine: (nodeId, path) => {
        if (nodeId !== NODE_A || path !== '/api/project-home/status') return undefined;
        reads += 1;
        const state = reads < 4 ? 'cloning' : 'ready';
        return { data: { ...HOME_STATUS, repos: [{ name: 'web', state }, { name: 'service', state: 'ready' }] } };
      },
    });
    await waitFor(() => expect(reads).toBe(1));
    for (let round = 0; round < 6; round += 1) await act(() => vi.advanceTimersByTimeAsync(3_100));
    expect(reads).toBe(4);
  });
});

describe('toAutomationProjectSummary', () => {
  it('offers the repositories of a main folder instead of the folder, starting from its machine', () => {
    const summary = toAutomationProjectSummary({ ...PROJECT, directories: [...PROJECT.directories].reverse() });
    expect(summary.directories.map(({ path }) => path)).toEqual(['/root/tools', '/home/zhn/voice-agent/web', '/home/zhn/voice-agent/service']);
    expect(summary.homeNodeId).toBe(NODE_A);
  });
});

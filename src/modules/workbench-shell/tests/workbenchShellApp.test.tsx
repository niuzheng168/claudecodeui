import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/modules/i18n';
import type { EmbeddedWorkspaceProps } from '@/modules/project-workspace';
import { WorkbenchShellApp } from '@/modules/workbench-shell/WorkbenchShellApp';
import {
  NODE_A,
  NODE_B,
  createFakeNetwork,
  listedProject,
} from '@/modules/workbench-shell/tests/engineFixture';

const RUNTIME = {
  principal: { id: 'u-1', username: 'alice', role: 'admin' },
  features: { automations: true, legacyFallbackUrl: '/workbench?legacy=1' },
};
const PROJECT = '/api/workbench/projects/p-codey';

function createNetwork(portal: Record<string, unknown> = {}) {
  return createFakeNetwork({
    portal: {
      'GET /api/workbench/projects': {
        projects: [{
          id: 'p-codey', name: 'Codey Core', repos: [],
          directories: [{ nodeId: NODE_A, path: '/srv/codey' }, { nodeId: NODE_B, path: '/srv/mirror' }],
        }],
        sessions: [{ nodeId: NODE_A, sessionId: 's-1', projectId: 'p-codey' }, { nodeId: NODE_B, sessionId: 's-2', projectId: 'p-codey' }],
      },
      'GET /api/workbench/activity': {
        nodes: [NODE_A, NODE_B].map((nodeId) => ({ nodeId, online: true })),
        sessions: [{ nodeId: NODE_A, sessionId: 's-1', state: 'waiting', since: Date.now() - 60_000 }],
      },
      [`GET ${PROJECT}/pull-requests`]: { pullRequests: [], nodes: [], unknown: 0 },
      [`GET ${PROJECT}/plans`]: { plans: [], pullRequests: [], others: [], organizations: [] },
      [`GET ${PROJECT}/memory`]: { memory: [], total: 0, proposals: [] },
      [`GET ${PROJECT}/automations`]: { automations: [] },
      'GET /api/settings': { nodes: [] },
      ...portal,
    },
    machines: {
      [NODE_A]: { 'GET /api/projects': [listedProject('dir-a', '/srv/codey', [{ id: 's-1', summary: '重构侧边栏' }])] },
      [NODE_B]: { 'GET /api/projects': [listedProject('dir-b', '/srv/mirror', [{ id: 's-2', summary: '验证部署' }])] },
    },
  });
}

const open = async (search = '', network = createNetwork(), onRender?: (props: EmbeddedWorkspaceProps) => void) => {
  window.history.replaceState(null, '', `/workbench${search}`);
  render(
    <WorkbenchShellApp
      runtime={RUNTIME}
      portalApi={network.portalApi}
      registry={network.registry}
      renderWorkspace={(props) => {
        onRender?.(props);
        return <div data-testid={`workspace-${props.nodeId}`} data-session={props.activeSessionId ?? ''} />;
      }}
    />,
  );
  await waitFor(() => expect(network.callsTo('/api/projects')).toHaveLength(2));
  return network;
};
const sidebar = () => within(screen.getByRole('complementary', { name: '工作台侧栏' }));
const address = () => `${window.location.pathname}${window.location.search}`;

beforeAll(async () => { await i18n.changeLanguage('zh-CN'); });
beforeEach(() => window.localStorage.clear());
afterEach(() => {
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
});

describe('the Workbench in React', () => {
  it('names every session, and keeps the page\'s own buttons', async () => {
    await open();
    expect((await sidebar().findAllByText('重构侧边栏')).length).toBeGreaterThan(0);
    expect(sidebar().getAllByText('验证部署').length).toBeGreaterThan(0);
    expect(sidebar().queryByText(/^s-\d$/)).toBeNull();
    for (const name of ['刷新页面', '退出', '重新扫描全部机器', '新建项目']) {
      expect(sidebar().getByRole('button', { name })).toBeTruthy();
    }
    expect(sidebar().getByRole('switch', { name: /新版界面/ }).getAttribute('href')).toBe('/workbench?legacy=1');
    // The overview lists what waits for the user.
    expect(within(screen.getByRole('main')).getByText('重构侧边栏')).toBeTruthy();
    expect(document.title).toBe('待处理 · Codey Workbench');
  });

  it('opens a project at 全面贯彻', async () => {
    await open('?overview=p-codey');
    expect((await screen.findAllByRole('tab')).map((tab) => tab.id.replace('wb-project-tab-', ''))).toEqual(
      ['delivery', 'prs', 'ado', 'memory', 'automations', 'settings'],
    );
    expect(await screen.findByText(/没有正在进行的 PR/)).toBeTruthy();
    fireEvent.click(screen.getByTestId('project-tab-memory'));
    expect(address()).toBe('/workbench?overview=p-codey&tab=memory');
  });

  it('keeps the workspaces of the machines visited, in this page and not in frames', async () => {
    await open(`?node=${NODE_A}&session=s-1`);
    expect((await screen.findByTestId(`workspace-${NODE_A}`)).dataset.session).toBe('s-1');
    expect(document.title).toBe('重构侧边栏 · Codey Workbench');

    fireEvent.click((await sidebar().findAllByText('验证部署'))[0]);
    expect((await screen.findByTestId(`workspace-${NODE_B}`)).dataset.session).toBe('s-2');
    expect(address()).toBe(`/workbench?node=${NODE_B}&session=s-2`);
    expect(screen.getByTestId(`workspace-${NODE_A}`).dataset.session).toBe('s-1');
    expect(screen.getByTestId(`retained-slot-${NODE_A}`).dataset.retainedSlotActive).toBe('false');

    fireEvent.click(sidebar().getByRole('button', { name: '设置' }));
    expect(screen.getByTestId('workbench-workspace-layer').className).toBe('hidden');
    expect(screen.getByTestId(`workspace-${NODE_B}`)).toBeTruthy();
    expect(document.querySelectorAll('iframe')).toHaveLength(0);

    act(() => window.history.back());
    await waitFor(() => expect(screen.getByTestId('workbench-workspace-layer').className).not.toBe('hidden'));
  });

  it('follows a workspace to another directory\'s new session page, and shows a shared session in a frame', async () => {
    let page: EmbeddedWorkspaceProps | null = null;
    await open(`?node=${NODE_A}&session=s-1`, createNetwork({
      'GET /api/v1/grants': { items: [{ id: 'g-1', access: 'chat', owner: { username: 'bob' }, session: { address: 'codey://n-x/s', title: '帮忙看看' } }] },
    }), (props) => { page = props; });
    await screen.findByTestId(`workspace-${NODE_A}`);
    act(() => page?.onSessionNavigate?.(NODE_A, null, { replace: false, draft: { projectId: 'dir-w', path: '/srv/codey-w', name: 'codey-w' } }));
    expect(address()).toBe(`/workbench?node=${NODE_A}&newSession=dir-w&directory=%2Fsrv%2Fcodey-w`);

    fireEvent.click((await sidebar().findAllByText('帮忙看看'))[0]);
    const frame = screen.getByTestId('shared-session-frame');
    expect(frame.getAttribute('src')).toBe('/shared-sessions/g-1/');
    // A message half written there stays.
    fireEvent.click(sidebar().getByRole('button', { name: '设置' }));
    expect(screen.getByTestId('shared-session-frame')).toBe(frame);
    expect(frame.hidden).toBe(true);
  });

  it('finds a page with Ctrl+K', async () => {
    await open();
    await sidebar().findAllByText('重构侧边栏');
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    fireEvent.change(await screen.findByRole('combobox'), { target: { value: 'Codey Core 自动化' } });
    fireEvent.click(await screen.findByRole('option', { name: /打开项目自动化/ }));
    await waitFor(() => expect(address()).toBe('/workbench?overview=p-codey&tab=automations'));
  });

  it('creates a project', async () => {
    const created = { id: 'p-new', name: '新实验', directories: [], repos: [] };
    const network = createNetwork({ 'POST /api/workbench/projects': { project: created } });
    await open('', network);
    fireEvent.click(await sidebar().findByRole('button', { name: '新建项目' }));
    const dialog = within(await screen.findByRole('dialog', { name: '新建项目' }));
    network.answers.portal['GET /api/workbench/projects'] = { projects: [created], sessions: [] };
    fireEvent.change(dialog.getByRole('textbox', { name: /名称/ }), { target: { value: '新实验' } });
    fireEvent.click(dialog.getByRole('button', { name: /创建/ }));
    await waitFor(() => expect(network.callsTo('/api/workbench/projects', 'POST')[0]?.body).toMatchObject({ name: '新实验' }));
    expect(await sidebar().findByText('新实验')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('shows the sessions first on a phone, unless the address names a page', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('max-width: 767px'), media: query, addEventListener: () => {}, removeEventListener: () => {},
    }));
    await open();
    expect(screen.getByRole('dialog').contains(screen.getByRole('complementary', { name: '工作台侧栏' }))).toBe(true);
    fireEvent.click((await sidebar().findAllByText('验证部署'))[0]);
    await waitFor(() => expect(screen.queryByRole('complementary', { name: '工作台侧栏' })).toBeNull());
  });
});

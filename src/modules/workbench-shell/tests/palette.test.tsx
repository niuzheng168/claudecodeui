import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { publishWorkspacePalette } from '@/modules/command-palette';
import { i18n } from '@/modules/i18n';
import { WorkbenchActionsContext } from '@/modules/workbench-shell/actions';
import type { WorkbenchActions } from '@/modules/workbench-shell/actions';
import { UnifiedCommandPalette } from '@/modules/workbench-shell/palette';
import {
  WorkbenchStoreContext,
  createWorkbenchStore,
} from '@/modules/workbench-shell/store';
import type { WorkbenchStore } from '@/modules/workbench-shell/store';
import { onOpenNodeSettings } from '@/modules/workbench-shell/workspace/nodeSettings';
import { createNodeTransport } from '@/shared/transport';

function createPaletteStore(): WorkbenchStore {
  return createWorkbenchStore({
    mainNodeId: 'gpu-box',
    nodeIds: ['gpu-box', 'mac-offline'],
    nodesById: {
      'gpu-box': { id: 'gpu-box', name: 'GPU Workstation', online: true },
      'mac-offline': { id: 'mac-offline', name: 'Office Mac', online: false, reachable: false },
    },
    projectIds: ['proj-shell', 'proj-auto'],
    projectsById: {
      'proj-shell': {
        id: 'proj-shell',
        name: 'Unified Shell',
        description: 'Track 1 shell migration',
        directories: [{ nodeId: 'gpu-box', path: '/repos/codey' }],
      },
      'proj-auto': {
        id: 'proj-auto',
        name: 'Nightly Pipelines',
        description: 'Scheduled checks',
        directories: [{ nodeId: 'gpu-box', path: '/repos/pipelines' }],
      },
    },
    sessionKeys: ['gpu-box/s-101', 'gpu-box/s-102'],
    sessionsByKey: {
      'gpu-box/s-101': {
        key: 'gpu-box/s-101',
        nodeId: 'gpu-box',
        sessionId: 's-101',
        projectId: 'proj-shell',
        title: 'Debug WebSocket pooling',
        provider: 'claude',
        time: Date.UTC(2026, 11, 18, 12, 0, 0),
      },
      'gpu-box/s-102': {
        key: 'gpu-box/s-102',
        nodeId: 'gpu-box',
        sessionId: 's-102',
        projectId: 'proj-auto',
        title: 'Inspect cron webhook secret',
        provider: 'codex',
        time: Date.UTC(2026, 11, 18, 11, 0, 0),
      },
    },
    activityByKey: {
      'gpu-box/s-101': {
        key: 'gpu-box/s-101',
        nodeId: 'gpu-box',
        sessionId: 's-101',
        state: 'running',
      },
    },
  });
}

const actions = {
  navigate: vi.fn(),
  openSession: vi.fn(),
  openProject: vi.fn(),
  openOverview: vi.fn(),
  openShared: vi.fn(),
  startNewSession: vi.fn(async () => undefined),
} satisfies Partial<WorkbenchActions>;

const renderPalette = (store: WorkbenchStore, palette: ReactElement) => render(
  <WorkbenchStoreContext.Provider value={store}>
    <WorkbenchActionsContext.Provider value={actions as unknown as WorkbenchActions}>
      {palette}
    </WorkbenchActionsContext.Provider>
  </WorkbenchStoreContext.Provider>,
);

const SEARCH = { name: '搜索机器、项目、会话或操作' };

/** Opens the palette, types and picks the option. */
const pick = (query: string, option: RegExp, group?: string) => {
  fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
  fireEvent.change(screen.getByRole('combobox', SEARCH), { target: { value: query } });
  const root = group
    ? screen.getByRole('dialog').querySelector<HTMLElement>(`[data-group="${group}"]`)
    : screen.getByRole('dialog');
  expect(root).not.toBeNull();
  fireEvent.click(within(root!).getByRole('option', { name: option }));
  expect(screen.queryByTestId('unified-command-palette')).toBeNull();
};

afterEach(() => {
  Object.values(actions).forEach((action) => action.mockClear());
});

describe('UnifiedCommandPalette', () => {
  it('opens via Cmd/Ctrl+K, focuses the search input, and closes on Escape and backdrop click', () => {
    renderPalette(createPaletteStore(), <UnifiedCommandPalette />);
    expect(screen.queryByTestId('unified-command-palette')).toBeNull();

    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    const input = screen.getByRole('combobox', SEARCH);
    expect(document.activeElement).toBe(input);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('unified-command-palette')).toBeNull();

    fireEvent.keyDown(document, { key: 'k', metaKey: true });
    fireEvent.click(screen.getByTestId('palette-backdrop'));
    expect(screen.queryByTestId('unified-command-palette')).toBeNull();

    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    expect(screen.queryByTestId('unified-command-palette')).toBeNull();
  });

  it('finds sessions, projects, machines, pages and actions, and carries them out through the actions', () => {
    renderPalette(createPaletteStore(), <UnifiedCommandPalette />);

    fireEvent.keyDown(document, { key: 'k', metaKey: true });
    const views = screen.getByRole('dialog').querySelector<HTMLElement>('[data-group="views"]');
    expect(within(views!).getByText('总览')).toBeTruthy();
    expect(within(views!).queryByText('管理')).toBeNull();
    // No workspace is on screen, so there is nothing to offer in one.
    expect(screen.getByRole('dialog').querySelector('[data-group="workspace"]')).toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });

    pick('WebSocket pooling', /Debug WebSocket pooling/);
    expect(actions.openSession).toHaveBeenCalledWith('gpu-box', 's-101');

    pick('automations', /打开项目自动化/);
    expect(actions.openProject).toHaveBeenLastCalledWith('proj-shell', 'automations');
    pick('Nightly Pipelines automations', /打开「Nightly Pipelines」自动化/);
    expect(actions.openProject).toHaveBeenLastCalledWith('proj-auto', 'automations');

    // A project's page opens where openProject says: 全面贯彻, its first tab.
    pick('Nightly Pipelines', /Nightly Pipelines/, 'projects');
    expect(actions.openProject).toHaveBeenLastCalledWith('proj-auto');

    pick('GPU Workstation', /打开它的完整 Workspace/, 'machines');
    expect(actions.navigate).toHaveBeenCalledWith({ kind: 'machine', nodeId: 'gpu-box' });
    pick('Office Mac', /机器离线/, 'machines');
    expect(actions.openOverview).toHaveBeenCalledWith('settings');

    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    fireEvent.change(screen.getByRole('combobox', SEARCH), { target: { value: 'zz-nonexistent-query-999' } });
    expect(screen.getByTestId('palette-empty')).toBeTruthy();
  });

  it('starts new sessions only through the action, in the place on screen first', () => {
    const store = createPaletteStore();
    renderPalette(store, <UnifiedCommandPalette />);

    pick('新建会话', /^新建会话/);
    expect(actions.startNewSession).toHaveBeenLastCalledWith({ projectId: 'proj-shell' });
    pick('Nightly 新建会话', /在「Nightly Pipelines」新建会话/);
    expect(actions.startNewSession).toHaveBeenLastCalledWith({ projectId: 'proj-auto' });

    act(() => store.setState({ activeRoute: { kind: 'session', nodeId: 'gpu-box', sessionId: 's-102' } }));
    pick('新建会话', /^新建会话/);
    expect(actions.startNewSession).toHaveBeenLastCalledWith({ projectId: 'proj-auto' });
    expect(actions.navigate).not.toHaveBeenCalled();
  });

  it("opens a machine's settings dialog", () => {
    const opened: string[][] = [];
    const stop = onOpenNodeSettings((nodeId, tab) => opened.push([nodeId, tab]));
    renderPalette(createPaletteStore(), <UnifiedCommandPalette />);
    pick('GPU 设置', /GPU Workstation 的设置/);
    stop();
    expect(opened).toEqual([['gpu-box', 'agents']]);
  });

  it('navigates items with ArrowDown / ArrowUp and executes highlighted item on Enter', () => {
    renderPalette(createPaletteStore(), <UnifiedCommandPalette open isAdmin />);

    const input = screen.getByRole('combobox', SEARCH);
    const options = screen.getAllByRole('option');
    expect(options.length).toBeGreaterThan(4);
    expect(options[0].getAttribute('aria-selected')).toBe('true');

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(options[1].getAttribute('aria-selected')).toBe('true');
    expect(input.getAttribute('aria-activedescendant')).toBe(options[1].id);

    fireEvent.keyDown(input, { key: 'ArrowUp' });
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(options[options.length - 1].getAttribute('aria-selected')).toBe('true');

    fireEvent.change(input, { target: { value: 'usage' } });
    expect(screen.getByRole('option', { name: /用量/ }).getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(actions.openOverview).toHaveBeenCalledWith('usage');
  });
});

describe('UnifiedCommandPalette in a workspace', () => {
  it("searches the workspace on screen through its own machine's transport", async () => {
    await i18n.changeLanguage('zh-CN');
    const requests: string[] = [];
    const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requests.push(url);
      if (url.includes('/files')) return json([{ type: 'file', name: 'palette.ts', path: 'src/palette.ts' }]);
      if (url.includes('/commits')) return json({ commits: [{ hash: 'abcdef123456', message: 'Add palette', author: 'alex' }] });
      if (url.includes('/branches')) return json({ localBranches: ['feature/palette'] });
      return json({});
    });
    vi.stubGlobal('fetch', fetchFn);
    const transport = createNodeTransport({ nodeId: 'gpu-box', gatewayPrefix: '/cloudcli' });
    const palette = {
      transport,
      project: { projectId: 'dir-1', displayName: 'codey', fullPath: '/repos/codey' },
      showTab: vi.fn(),
      openFile: vi.fn(),
      openSettings: vi.fn(),
    };
    const withdraw = publishWorkspacePalette(palette);
    // A second machine stays mounted behind it and is never asked.
    const other = createNodeTransport({ nodeId: 'mac-offline', gatewayPrefix: '/cloudcli' });
    const withdrawOther = publishWorkspacePalette({ ...palette, transport: other });

    const store = createPaletteStore();
    store.setState({ activeRoute: { kind: 'session', nodeId: 'gpu-box', sessionId: 's-101' } });
    renderPalette(store, <UnifiedCommandPalette />);

    pick('终端', /前往终端/);
    expect(palette.showTab).toHaveBeenLastCalledWith('shell');

    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    fireEvent.change(screen.getByRole('combobox', SEARCH), { target: { value: 'palette' } });
    fireEvent.click(await screen.findByRole('option', { name: /src\/palette\.ts/ }));
    expect(palette.openFile).toHaveBeenCalledWith('src/palette.ts');

    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    fireEvent.change(screen.getByRole('combobox', SEARCH), { target: { value: 'palette' } });
    await screen.findByRole('option', { name: /Add palette/ });
    fireEvent.click(await screen.findByRole('option', { name: /feature\/palette/ }));
    expect(requests.some((url) => url.includes('/api/git/checkout'))).toBe(true);
    expect(palette.showTab).toHaveBeenLastCalledWith('git');

    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    pick('localhost:5173/docs', /localhost:5173\/docs/);
    expect(open).toHaveBeenCalledWith('/preview/gpu-box/5173/docs', '_blank', 'noopener');

    pick('浏览器', /浏览器/, 'machine-settings');
    expect(palette.openSettings).toHaveBeenCalledWith('browser');

    expect(requests.length).toBeGreaterThan(0);
    expect(requests.every((url) => url.startsWith('/cloudcli/gpu-box/'))).toBe(true);

    withdraw();
    withdrawOther();
    transport.dispose();
    other.dispose();
    vi.unstubAllGlobals();
  });
});

import { fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MOBILE_BREAKPOINT_QUERY, WorkbenchLayout } from '@/modules/workbench-shell/layout';
import { WorkbenchSidebar } from '@/modules/workbench-shell/sidebar';
import {
  WorkbenchStoreContext,
  createWorkbenchStore,
} from '@/modules/workbench-shell/store';
import type { WorkbenchStore } from '@/modules/workbench-shell/store';

const FIXED_NOW = Date.UTC(2026, 11, 18, 12, 0, 0);

function createSeededSidebarStore(): WorkbenchStore {
  return createWorkbenchStore({
    nodeIds: ['node-gpu', 'node-mac'],
    nodesById: {
      'node-gpu': { id: 'node-gpu', name: 'Linux GPU', online: true },
      'node-mac': { id: 'node-mac', name: 'MacBook Air', online: false },
    },
    mainNodeId: 'node-gpu',
    projectIds: ['proj-core', 'proj-docs'],
    projectsById: {
      'proj-core': {
        id: 'proj-core',
        name: 'Core Engine',
        directories: [{ nodeId: 'node-gpu', path: '/work/core' }],
      },
      'proj-docs': {
        id: 'proj-docs',
        name: 'Docs Site',
        directories: [{ nodeId: 'node-mac', path: '/work/docs' }],
      },
    },
    sessionKeys: ['node-gpu/s-1', 'node-gpu/s-child', 'node-mac/s-2', 'node-gpu/s-3'],
    sessionsByKey: {
      'node-gpu/s-1': {
        key: 'node-gpu/s-1',
        nodeId: 'node-gpu',
        sessionId: 's-1',
        projectId: 'proj-core',
        title: 'Refactor transport pool',
        provider: 'claude',
        updatedAt: FIXED_NOW - 5 * 60_000,
      },
      'node-gpu/s-child': {
        key: 'node-gpu/s-child',
        nodeId: 'node-gpu',
        sessionId: 's-child',
        projectId: 'proj-core',
        parentSessionId: 's-1',
        title: 'Run transport unit tests',
        provider: 'claude',
        updatedAt: FIXED_NOW - 2 * 60_000,
      },
      'node-mac/s-2': {
        key: 'node-mac/s-2',
        nodeId: 'node-mac',
        sessionId: 's-2',
        projectId: 'proj-docs',
        title: 'Write onboarding guide',
        provider: 'codex',
        updatedAt: FIXED_NOW - 30 * 60_000,
      },
      'node-gpu/s-3': {
        key: 'node-gpu/s-3',
        nodeId: 'node-gpu',
        sessionId: 's-3',
        projectId: null,
        title: 'Adhoc scratch check',
        provider: 'claude',
        updatedAt: FIXED_NOW - 60 * 60_000,
      },
    },
    activityByKey: {
      'node-gpu/s-1': {
        key: 'node-gpu/s-1',
        nodeId: 'node-gpu',
        sessionId: 's-1',
        status: 'waiting',
        waitingForUser: true,
        waitingKind: 'permission',
        lastActivityAt: FIXED_NOW - 60_000,
      },
    },
    pinsByScope: {
      global: ['node-gpu/s-1'],
    },
    sharedGrantsById: {
      'grant-1': {
        id: 'grant-1',
        title: 'Shared incident review',
        ownerName: 'Alice',
      },
    },
  });
}

function stubMatchMedia(isMobile: boolean): () => void {
  const original = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: query === MOBILE_BREAKPOINT_QUERY ? isMobile : false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
  return () => {
    window.matchMedia = original;
  };
}

describe('WorkbenchSidebar', () => {
  let restoreMatchMedia: (() => void) | null = null;

  afterEach(() => {
    restoreMatchMedia?.();
    restoreMatchMedia = null;
  });

  it('groups sessions by machine, shows online/offline/main badges, and collapses machine groups', () => {
    const store = createSeededSidebarStore();
    const onStartNewSession = vi.fn();

    render(
      <WorkbenchStoreContext.Provider value={store}>
        <WorkbenchSidebar
          defaultViewMode="machines"
          onStartNewSession={onStartNewSession}
          now={FIXED_NOW}
        />
      </WorkbenchStoreContext.Provider>,
    );

    const gpuGroup = document.querySelector<HTMLElement>('[data-node-id="node-gpu"]');
    const macGroup = document.querySelector<HTMLElement>('[data-node-id="node-mac"]');
    expect(gpuGroup).not.toBeNull();
    expect(macGroup).not.toBeNull();

    // Online main node shows main badge and quick-new button; offline node shows offline badge and no quick-new button.
    expect(within(gpuGroup!).getByText('Linux GPU')).toBeTruthy();
    expect(within(gpuGroup!).getByText('主')).toBeTruthy();
    expect(within(gpuGroup!).getByText('Adhoc scratch check')).toBeTruthy();
    expect(within(macGroup!).getByText('MacBook Air')).toBeTruthy();
    expect(within(macGroup!).getByText('离线')).toBeTruthy();
    expect(within(macGroup!).getByText('Write onboarding guide')).toBeTruthy();

    fireEvent.click(within(gpuGroup!).getByRole('button', { name: '在 Linux GPU 新建会话' }));
    expect(onStartNewSession).toHaveBeenCalledWith({ nodeId: 'node-gpu' });

    // Collapsing a machine group hides its session list.
    const macToggle = within(macGroup!).getByRole('button', { name: /MacBook Air/ });
    fireEvent.click(macToggle);
    expect(within(macGroup!).queryByText('Write onboarding guide')).toBeNull();
    expect(macToggle.getAttribute('aria-expanded')).toBe('false');
  });

  it('filters projects, sessions, and shared grants via search input and clears cleanly', () => {
    const store = createSeededSidebarStore();

    render(
      <WorkbenchStoreContext.Provider value={store}>
        <WorkbenchSidebar now={FIXED_NOW} />
      </WorkbenchStoreContext.Provider>,
    );

    // Pinned section holds s-1 and its nested child s-child.
    expect(screen.getByText('Refactor transport pool')).toBeTruthy();
    expect(screen.getByText('Run transport unit tests')).toBeTruthy();
    expect(screen.getByText('Write onboarding guide')).toBeTruthy();
    expect(screen.getByText('Shared incident review')).toBeTruthy();

    const searchInput = screen.getByRole('searchbox', { name: '搜索侧栏' });
    fireEvent.change(searchInput, { target: { value: 'onboarding' } });

    expect(screen.getByText('Write onboarding guide')).toBeTruthy();
    expect(screen.queryByText('Refactor transport pool')).toBeNull();
    expect(screen.queryByText('Shared incident review')).toBeNull();

    // Non-matching query displays empty message.
    fireEvent.change(searchInput, { target: { value: 'no-such-session-xyz' } });
    expect(screen.getByText('没有匹配的项目或会话')).toBeTruthy();

    // Clearing search restores items.
    fireEvent.click(screen.getByRole('button', { name: '清除搜索' }));
    expect(screen.getByText('Refactor transport pool')).toBeTruthy();
    expect(screen.getByText('Write onboarding guide')).toBeTruthy();
  });

  it('fires selection, navigation, command palette, and multi-select batch callbacks', () => {
    const store = createSeededSidebarStore();
    const onNavigate = vi.fn();
    const onOpenCommandPalette = vi.fn();
    const onBatchSessionAction = vi.fn();
    const onMobileItemSelect = vi.fn();

    render(
      <WorkbenchStoreContext.Provider value={store}>
        <WorkbenchSidebar
          onNavigate={onNavigate}
          onOpenCommandPalette={onOpenCommandPalette}
          onBatchSessionAction={onBatchSessionAction}
          onMobileItemSelect={onMobileItemSelect}
          principal={{ username: 'admin', role: 'admin' }}
          legacyFallbackUrl="/workbench?legacy=1"
          now={FIXED_NOW}
        />
      </WorkbenchStoreContext.Provider>,
    );

    // Brand logo renders Codey's nested-hexagon SVG rather than a plain "C" letter badge.
    const logoSvg = document.querySelector('.wb-logo-svg');
    expect(logoSvg).not.toBeNull();
    expect(logoSvg?.querySelectorAll('path').length).toBe(2);
    expect(document.querySelector('.wb-logo-mark')?.textContent).toBe('');

    // Clicking a session row calls onNavigate and onMobileItemSelect.
    fireEvent.click(screen.getByText('Write onboarding guide'));
    expect(onNavigate).toHaveBeenCalledWith({
      kind: 'session',
      nodeId: 'node-mac',
      sessionId: 's-2',
      projectId: 'proj-docs',
    });
    expect(onMobileItemSelect).toHaveBeenCalledTimes(1);

    // Clicking a project header opens project sessions tab.
    fireEvent.click(screen.getByText('Core Engine'));
    expect(onNavigate).toHaveBeenCalledWith({
      kind: 'project',
      projectId: 'proj-core',
      tab: 'sessions',
    });

    // Bottom utility dock stays aligned with main New UI: only Machines + Settings (no standalone Usage/Admin).
    expect(screen.queryByRole('button', { name: '用量' })).toBeNull();
    expect(screen.queryByRole('button', { name: '管理' })).toBeNull();

    expect(screen.getByTestId('sidebar-machines-count').textContent).toBe('1/2');
    const machinesDockBtn = document.querySelector<HTMLButtonElement>('[data-sidebar-util="machines"]');
    expect(machinesDockBtn).not.toBeNull();
    fireEvent.click(machinesDockBtn!);
    expect(screen.getByText('按机器浏览')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '返回项目' }));
    expect(screen.queryByText('按机器浏览')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    expect(onNavigate).toHaveBeenCalledWith({ kind: 'overview', tab: 'settings' });

    // New UI switch link points to legacy fallback and persists shell=legacy cookie on click.
    const newUiSwitch = screen.getByRole('switch', { name: /新版界面/ });
    expect(newUiSwitch.getAttribute('id')).toBe('wb-new-ui-toggle');
    expect(newUiSwitch.getAttribute('aria-checked')).toBe('true');
    expect(newUiSwitch.getAttribute('href')).toBe('/workbench?legacy=1');
    const preventNav = (event: Event) => event.preventDefault();
    document.addEventListener('click', preventNav);
    try {
      fireEvent.click(newUiSwitch);
      expect(document.cookie).toContain('codey_workbench_shell=legacy');
    } finally {
      document.removeEventListener('click', preventNav);
    }

    // Clicking ⌘K button opens the command palette.
    fireEvent.click(screen.getByRole('button', { name: '打开统一命令面板' }));
    expect(onOpenCommandPalette).toHaveBeenCalledTimes(1);

    // Multi-select batch action.
    fireEvent.click(screen.getByRole('button', { name: '多选会话' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '选择会话 Write onboarding guide' }));
    fireEvent.click(screen.getByRole('button', { name: '归档' }));
    expect(onBatchSessionAction).toHaveBeenCalledWith('archive', ['node-mac/s-2']);
  });

  it('collapses into a mobile drawer on narrow viewports and closes on item select or Escape', () => {
    restoreMatchMedia = stubMatchMedia(true);
    const store = createSeededSidebarStore();
    const onNavigate = vi.fn();

    function MobileShellHarness() {
      const [drawerOpen, setDrawerOpen] = useState(false);
      return (
        <WorkbenchStoreContext.Provider value={store}>
          <WorkbenchLayout
            mobileTitle="Codey Mobile"
            mobileDrawerOpen={drawerOpen}
            onMobileDrawerOpenChange={setDrawerOpen}
            sidebar={
              <WorkbenchSidebar
                onNavigate={onNavigate}
                onMobileItemSelect={() => setDrawerOpen(false)}
                now={FIXED_NOW}
              />
            }
          >
            <div>Main Content</div>
          </WorkbenchLayout>
        </WorkbenchStoreContext.Provider>
      );
    }

    render(<MobileShellHarness />);

    // Mobile topbar is rendered and sidebar drawer starts closed.
    expect(screen.getByText('Codey Mobile')).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: '工作台导航' })).toBeNull();

    // Open mobile drawer.
    fireEvent.click(screen.getByRole('button', { name: '打开导航侧栏' }));
    expect(screen.getByRole('dialog', { name: '工作台导航' })).toBeTruthy();

    // Selecting a session navigates and closes the drawer.
    fireEvent.click(screen.getByText('Write onboarding guide'));
    expect(onNavigate).toHaveBeenCalledWith({
      kind: 'session',
      nodeId: 'node-mac',
      sessionId: 's-2',
      projectId: 'proj-docs',
    });
    expect(screen.queryByRole('dialog', { name: '工作台导航' })).toBeNull();

    // Re-open drawer and dismiss with Escape.
    fireEvent.click(screen.getByRole('button', { name: '打开导航侧栏' }));
    expect(screen.getByRole('dialog', { name: '工作台导航' })).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: '工作台导航' })).toBeNull();
  });

  it('collapses desktop sidebar into the 44px rail and expands it back', () => {
    restoreMatchMedia = stubMatchMedia(false);
    const store = createSeededSidebarStore();

    render(
      <WorkbenchStoreContext.Provider value={store}>
        <WorkbenchLayout sidebar={<WorkbenchSidebar now={FIXED_NOW} />}>
          <div>Desktop Main</div>
        </WorkbenchLayout>
      </WorkbenchStoreContext.Provider>,
    );

    expect(screen.getByRole('complementary', { name: '工作台侧栏' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '收起侧栏' }));
    expect(screen.queryByRole('complementary', { name: '工作台侧栏' })).toBeNull();
    expect(screen.getByRole('complementary', { name: '已收起的侧栏快捷操作' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '展开侧栏' }));
    expect(screen.getByRole('complementary', { name: '工作台侧栏' })).toBeTruthy();
  });
});

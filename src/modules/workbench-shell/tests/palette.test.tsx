import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { UnifiedCommandPalette } from '@/modules/workbench-shell/palette';
import {
  WorkbenchStoreContext,
  createWorkbenchStore,
} from '@/modules/workbench-shell/store';
import type { WorkbenchStore } from '@/modules/workbench-shell/store';

function createPaletteStore(): WorkbenchStore {
  return createWorkbenchStore({
    mainNodeId: 'gpu-box',
    nodeIds: ['gpu-box', 'mac-offline'],
    nodesById: {
      'gpu-box': { id: 'gpu-box', name: 'GPU Workstation', online: true },
      'mac-offline': { id: 'mac-offline', name: 'Office Mac', online: false },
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
        updatedAt: Date.UTC(2026, 11, 18, 12, 0, 0),
      },
      'gpu-box/s-102': {
        key: 'gpu-box/s-102',
        nodeId: 'gpu-box',
        sessionId: 's-102',
        projectId: 'proj-auto',
        title: 'Inspect cron webhook secret',
        provider: 'codex',
        updatedAt: Date.UTC(2026, 11, 18, 11, 0, 0),
      },
    },
    activityByKey: {
      'gpu-box/s-101': {
        key: 'gpu-box/s-101',
        nodeId: 'gpu-box',
        sessionId: 's-101',
        status: 'running',
      },
    },
  });
}

describe('UnifiedCommandPalette', () => {
  it('opens and closes with Cmd+K, Ctrl+K, Escape, and backdrop click', () => {
    const store = createPaletteStore();

    render(
      <WorkbenchStoreContext.Provider value={store}>
        <UnifiedCommandPalette />
      </WorkbenchStoreContext.Provider>,
    );

    expect(screen.queryByTestId('unified-command-palette')).toBeNull();

    // Open with Cmd+K
    fireEvent.keyDown(document, { key: 'k', metaKey: true });
    expect(screen.getByTestId('unified-command-palette')).toBeTruthy();

    // Close with Escape
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('unified-command-palette')).toBeNull();

    // Open with Ctrl+K
    fireEvent.keyDown(document, { key: 'K', ctrlKey: true });
    expect(screen.getByTestId('unified-command-palette')).toBeTruthy();

    // Close with backdrop click
    fireEvent.click(screen.getByTestId('palette-backdrop'));
    expect(screen.queryByTestId('unified-command-palette')).toBeNull();

    // Open and toggle closed with Ctrl+K
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    expect(screen.getByTestId('unified-command-palette')).toBeTruthy();
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    expect(screen.queryByTestId('unified-command-palette')).toBeNull();
  });

  it('filters across machines, projects, sessions, views, and actions without adding shell/git top-level tabs', () => {
    const store = createPaletteStore();
    const onNavigate = vi.fn();
    const onNewSession = vi.fn();
    const onOpenProjectAutomations = vi.fn();
    const onSwitchToLegacy = vi.fn();

    render(
      <WorkbenchStoreContext.Provider value={store}>
        <UnifiedCommandPalette
          onNavigate={onNavigate}
          onNewSession={onNewSession}
          onOpenProjectAutomations={onOpenProjectAutomations}
          onSwitchToLegacy={onSwitchToLegacy}
          isAdmin={false}
        />
      </WorkbenchStoreContext.Provider>,
    );

    fireEvent.keyDown(document, { key: 'k', metaKey: true });
    const dialog = screen.getByRole('dialog');
    const viewsGroup = dialog.querySelector<HTMLElement>('[data-group="views"]');
    expect(viewsGroup).not.toBeNull();

    // Top-level views contain Overview, Usage, Settings — no Admin (isAdmin=false) and no Terminal/Git tabs.
    expect(within(viewsGroup!).getByText('总览')).toBeTruthy();
    expect(within(viewsGroup!).getByText('用量')).toBeTruthy();
    expect(within(viewsGroup!).getByText('设置')).toBeTruthy();
    expect(within(viewsGroup!).queryByText('管理')).toBeNull();
    expect(within(viewsGroup!).queryByText(/Terminal|终端|Git|Source Control/i)).toBeNull();

    const input = screen.getByRole('combobox', { name: '搜索机器、项目、会话或操作' });

    // Filter to a session and select it.
    fireEvent.change(input, { target: { value: 'WebSocket pooling' } });
    fireEvent.click(screen.getByRole('option', { name: /Debug WebSocket pooling/ }));
    expect(onNavigate).toHaveBeenCalledWith({
      kind: 'session',
      nodeId: 'gpu-box',
      sessionId: 's-101',
      projectId: 'proj-shell',
    });
    expect(screen.queryByTestId('unified-command-palette')).toBeNull();

    // Reopen, filter to project automations action (defaults to first ordered project: Nightly Pipelines -> proj-auto).
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    const input2 = screen.getByRole('combobox', { name: '搜索机器、项目、会话或操作' });
    fireEvent.change(input2, { target: { value: 'automations' } });
    fireEvent.click(screen.getByRole('option', { name: /打开项目自动化/ }));
    expect(onOpenProjectAutomations).toHaveBeenCalledWith('proj-auto');

    // Reopen, search specifically for Unified Shell automations.
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    const input2b = screen.getByRole('combobox', { name: '搜索机器、项目、会话或操作' });
    fireEvent.change(input2b, { target: { value: 'Unified Shell automations' } });
    fireEvent.click(screen.getByRole('option', { name: /打开「Unified Shell」自动化/ }));
    expect(onOpenProjectAutomations).toHaveBeenCalledWith('proj-shell');

    // Reopen, filter to Switch to Legacy Workbench (/workbench?legacy=1).
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    const input3 = screen.getByRole('combobox', { name: '搜索机器、项目、会话或操作' });
    fireEvent.change(input3, { target: { value: 'legacy' } });
    fireEvent.click(screen.getByRole('option', { name: /切换经典工作台/ }));
    expect(onSwitchToLegacy).toHaveBeenCalledWith('/workbench?legacy=1');

    // Reopen, filter to online machine -> launches new session on that machine.
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    const input4 = screen.getByRole('combobox', { name: '搜索机器、项目、会话或操作' });
    fireEvent.change(input4, { target: { value: 'GPU Workstation' } });
    const machinesGroup = screen.getByRole('dialog').querySelector<HTMLElement>('[data-group="machines"]');
    expect(machinesGroup).not.toBeNull();
    fireEvent.click(within(machinesGroup!).getByRole('option', { name: /GPU Workstation/ }));
    expect(onNewSession).toHaveBeenCalledWith({ nodeId: 'gpu-box' });

    // Reopen, filter to project -> navigates to project sessions tab.
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    const input5 = screen.getByRole('combobox', { name: '搜索机器、项目、会话或操作' });
    fireEvent.change(input5, { target: { value: 'Nightly Pipelines' } });
    const projectsGroup = screen.getByRole('dialog').querySelector<HTMLElement>('[data-group="projects"]');
    expect(projectsGroup).not.toBeNull();
    fireEvent.click(within(projectsGroup!).getByRole('option', { name: /Nightly Pipelines/ }));
    expect(onNavigate).toHaveBeenCalledWith({
      kind: 'project',
      projectId: 'proj-auto',
      tab: 'sessions',
    });

    // Reopen, verify empty state when nothing matches.
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    const input6 = screen.getByRole('combobox', { name: '搜索机器、项目、会话或操作' });
    fireEvent.change(input6, { target: { value: 'zz-nonexistent-query-999' } });
    expect(screen.getByTestId('palette-empty')).toBeTruthy();
  });

  it('navigates items with ArrowDown / ArrowUp and executes highlighted item on Enter', () => {
    const store = createPaletteStore();
    const onNavigate = vi.fn();

    render(
      <WorkbenchStoreContext.Provider value={store}>
        <UnifiedCommandPalette open onNavigate={onNavigate} isAdmin />
      </WorkbenchStoreContext.Provider>,
    );

    const input = screen.getByRole('combobox', { name: '搜索机器、项目、会话或操作' });
    // Narrow down to the views: 总览, 用量, 设置, 管理 by searching 'usage' vs broader view filter.
    fireEvent.change(input, { target: { value: '视图' } });

    // Reset and test with empty query arrow movement across options.
    fireEvent.change(input, { target: { value: '' } });
    const options = screen.getAllByRole('option');
    expect(options.length).toBeGreaterThan(4);
    expect(options[0].getAttribute('aria-selected')).toBe('true');

    // ArrowDown moves selection to item 1, ArrowUp wraps back to 0 and then last item.
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(options[1].getAttribute('aria-selected')).toBe('true');

    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(options[0].getAttribute('aria-selected')).toBe('true');

    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(options[options.length - 1].getAttribute('aria-selected')).toBe('true');

    // Filter specifically to Usage view and hit Enter.
    fireEvent.change(input, { target: { value: 'usage' } });
    const usageOption = screen.getByRole('option', { name: /用量/ });
    expect(usageOption.getAttribute('aria-selected')).toBe('true');

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onNavigate).toHaveBeenCalledWith({ kind: 'overview', tab: 'usage' });
  });
});

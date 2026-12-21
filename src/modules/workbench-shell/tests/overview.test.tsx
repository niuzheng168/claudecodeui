import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { OverviewPanel } from '@/modules/workbench-shell/panels/overview';
import {
  WorkbenchStoreContext,
  createWorkbenchStore,
} from '@/modules/workbench-shell/store';
import type { WorkbenchStore } from '@/modules/workbench-shell/store';

const FIXED_NOW = Date.UTC(2026, 11, 18, 14, 0, 0);

function createOverviewStore(): WorkbenchStore {
  return createWorkbenchStore({
    syncStatus: 'ready',
    mainNodeId: 'gpu-1',
    nodeIds: ['gpu-1', 'linux-2', 'mac-off'],
    nodesById: {
      'gpu-1': { id: 'gpu-1', name: 'GPU Box', online: true },
      'linux-2': { id: 'linux-2', name: 'Build VM', online: true },
      'mac-off': { id: 'mac-off', name: 'Mac Mini', online: false },
    },
    projectIds: ['proj-idle', 'proj-urgent'],
    projectsById: {
      'proj-idle': {
        id: 'proj-idle',
        name: 'Static Docs',
        description: 'Documentation site',
        directories: [{ nodeId: 'linux-2', path: '/docs' }],
      },
      'proj-urgent': {
        id: 'proj-urgent',
        name: 'Codey Shell',
        description: 'Unified React Shell',
        directories: [{ nodeId: 'gpu-1', path: '/codey' }],
      },
    },
    sessionKeys: ['gpu-1/s-wait', 'linux-2/s-unread', 'gpu-1/s-run', 'mac-off/s-recent'],
    sessionsByKey: {
      'gpu-1/s-wait': {
        key: 'gpu-1/s-wait',
        nodeId: 'gpu-1',
        sessionId: 's-wait',
        projectId: 'proj-urgent',
        title: 'Approve deployment PR',
        provider: 'claude',
        updatedAt: FIXED_NOW - 3 * 60_000,
      },
      'linux-2/s-unread': {
        key: 'linux-2/s-unread',
        nodeId: 'linux-2',
        sessionId: 's-unread',
        projectId: 'proj-urgent',
        title: 'Migrate transport tests',
        provider: 'codex',
        updatedAt: FIXED_NOW - 10 * 60_000,
      },
      'gpu-1/s-run': {
        key: 'gpu-1/s-run',
        nodeId: 'gpu-1',
        sessionId: 's-run',
        projectId: 'proj-urgent',
        title: 'Streaming build pipeline',
        provider: 'claude',
        updatedAt: FIXED_NOW - 60_000,
      },
      'mac-off/s-recent': {
        key: 'mac-off/s-recent',
        nodeId: 'mac-off',
        sessionId: 's-recent',
        projectId: 'proj-idle',
        title: 'Cleanup CSS tokens',
        provider: 'claude',
        updatedAt: FIXED_NOW - 2 * 3_600_000,
      },
    },
    activityByKey: {
      'gpu-1/s-wait': {
        key: 'gpu-1/s-wait',
        nodeId: 'gpu-1',
        sessionId: 's-wait',
        status: 'waiting',
        waitingForUser: true,
        waitingKind: 'permission',
        since: FIXED_NOW - 5 * 60_000,
        latestSummary: { text: 'Needs approval to run deploy script', at: FIXED_NOW - 5 * 60_000 },
      },
      'linux-2/s-unread': {
        key: 'linux-2/s-unread',
        nodeId: 'linux-2',
        sessionId: 's-unread',
        status: 'idle',
        outcome: 'completed',
        turnEndedAt: FIXED_NOW - 10 * 60_000,
        readAt: FIXED_NOW - 30 * 60_000,
        latestSummary: { text: 'All 42 unit tests passed', at: FIXED_NOW - 10 * 60_000 },
      },
      'gpu-1/s-run': {
        key: 'gpu-1/s-run',
        nodeId: 'gpu-1',
        sessionId: 's-run',
        status: 'running',
        since: FIXED_NOW - 2 * 60_000,
      },
      'mac-off/s-recent': {
        key: 'mac-off/s-recent',
        nodeId: 'mac-off',
        sessionId: 's-recent',
        status: 'idle',
        lastActivityAt: FIXED_NOW - 2 * 3_600_000,
        turnEndedAt: FIXED_NOW - 2 * 3_600_000,
        readAt: FIXED_NOW - 3_600_000,
      },
    },
    inboxMessagesById: {
      'msg-1': {
        id: 'msg-1',
        from: 'Bob',
        to: 'Codey Shell',
        text: 'Please check staging health',
        status: 'pending',
        createdAt: FIXED_NOW - 60_000,
      },
    },
  });
}

describe('OverviewPanel', () => {
  it('renders machines summary, KPI cards, urgency-ordered project quick links, and grouped sessions', () => {
    const store = createOverviewStore();
    const onOpenSession = vi.fn();
    const onOpenProject = vi.fn();
    const onNewSession = vi.fn();
    const onOpenOverviewTab = vi.fn();

    render(
      <WorkbenchStoreContext.Provider value={store}>
        <OverviewPanel
          onOpenSession={onOpenSession}
          onOpenProject={onOpenProject}
          onNewSession={onNewSession}
          onOpenOverviewTab={onOpenOverviewTab}
          now={FIXED_NOW}
        />
      </WorkbenchStoreContext.Provider>,
    );

    // Machines card shows 2 / 3 online and 1 offline badge.
    const machinesCard = screen.getByTestId('overview-machines-card');
    expect(within(machinesCard).getByTestId('overview-machines-online-count').textContent).toBe('2 / 3');
    expect(within(machinesCard).getByTestId('overview-machines-offline-badge').textContent).toContain('1 离线');
    expect(within(machinesCard).getByText('GPU Box')).toBeTruthy();
    expect(within(machinesCard).getByText('Mac Mini')).toBeTruthy();

    // Project quick links put urgent project before idle project.
    const projectsGrid = screen.getByTestId('overview-projects-grid');
    const cards = Array.from(projectsGrid.querySelectorAll<HTMLElement>('[data-project-card]'));
    expect(cards.map((el) => el.dataset.projectCard)).toEqual(['proj-urgent', 'proj-idle']);

    // All four session groups are visible under default 'all' filter.
    expect(within(screen.getByTestId('overview-section-waiting')).getByText('Approve deployment PR')).toBeTruthy();
    expect(within(screen.getByTestId('overview-section-unread')).getByText('Migrate transport tests')).toBeTruthy();
    expect(within(screen.getByTestId('overview-section-running')).getByText('Streaming build pipeline')).toBeTruthy();
    expect(within(screen.getByTestId('overview-section-recent')).getByText('Cleanup CSS tokens')).toBeTruthy();

    // Navigation callbacks work cleanly.
    fireEvent.click(screen.getByRole('button', { name: /Streaming build pipeline/ }));
    expect(onOpenSession).toHaveBeenCalledWith('gpu-1', 's-run', 'proj-urgent');

    fireEvent.click(within(projectsGrid).getByText('Codey Shell'));
    expect(onOpenProject).toHaveBeenCalledWith('proj-urgent', 'sessions');

    fireEvent.click(within(projectsGrid).getByRole('button', { name: '在 Codey Shell 新建会话' }));
    expect(onNewSession).toHaveBeenCalledWith({ projectId: 'proj-urgent' });

    fireEvent.click(screen.getByTestId('overview-new-session-btn'));
    expect(onNewSession).toHaveBeenCalledWith({ nodeId: 'gpu-1' });

    fireEvent.click(within(machinesCard).getByRole('button', { name: '管理机器' }));
    expect(onOpenOverviewTab).toHaveBeenCalledWith('settings');
  });

  it('filters between attention, running, and all sessions and invokes mark-all-read and inbox decisions', () => {
    const store = createOverviewStore();
    const onOpenSession = vi.fn();
    const onOpenProject = vi.fn();
    const onMarkAllRead = vi.fn();
    const onDecideInboxMessage = vi.fn();

    render(
      <WorkbenchStoreContext.Provider value={store}>
        <OverviewPanel
          onOpenSession={onOpenSession}
          onOpenProject={onOpenProject}
          onMarkAllRead={onMarkAllRead}
          onDecideInboxMessage={onDecideInboxMessage}
          now={FIXED_NOW}
        />
      </WorkbenchStoreContext.Provider>,
    );

    // Inbox approve / reject buttons fire onDecideInboxMessage.
    const inboxSection = screen.getByTestId('overview-inbox-section');
    fireEvent.click(within(inboxSection).getByRole('button', { name: '交给 agent' }));
    expect(onDecideInboxMessage).toHaveBeenCalledWith('msg-1', 'approve');

    fireEvent.click(within(inboxSection).getByRole('button', { name: '拒绝' }));
    expect(onDecideInboxMessage).toHaveBeenCalledWith('msg-1', 'reject');

    // Mark all unread sessions as read.
    fireEvent.click(screen.getByRole('button', { name: '全部已读' }));
    expect(onMarkAllRead).toHaveBeenCalledWith([
      { nodeId: 'linux-2', sessionId: 's-unread', at: FIXED_NOW },
    ]);

    // Filter to running only hides waiting, unread, recent, and inbox.
    const runningPill = document.querySelector<HTMLButtonElement>('[data-filter="running"]');
    expect(runningPill).not.toBeNull();
    fireEvent.click(runningPill!);
    expect(screen.getByTestId('overview-section-running')).toBeTruthy();
    expect(screen.queryByTestId('overview-section-waiting')).toBeNull();
    expect(screen.queryByTestId('overview-section-recent')).toBeNull();
    expect(screen.queryByTestId('overview-inbox-section')).toBeNull();

    // Filter to attention shows waiting + unread + inbox, hides running + recent.
    const attentionPill = document.querySelector<HTMLButtonElement>('[data-filter="attention"]');
    expect(attentionPill).not.toBeNull();
    fireEvent.click(attentionPill!);
    expect(screen.getByTestId('overview-section-waiting')).toBeTruthy();
    expect(screen.getByTestId('overview-section-unread')).toBeTruthy();
    expect(screen.getByTestId('overview-inbox-section')).toBeTruthy();
    expect(screen.queryByTestId('overview-section-running')).toBeNull();
  });

  it('renders clean loading, error, and empty states', () => {
    const loadingStore = createWorkbenchStore({ syncStatus: 'loading' });
    const onOpenSession = vi.fn();
    const onOpenProject = vi.fn();
    const onNewSession = vi.fn();
    const onRefresh = vi.fn();

    const { rerender } = render(
      <WorkbenchStoreContext.Provider value={loadingStore}>
        <OverviewPanel
          onOpenSession={onOpenSession}
          onOpenProject={onOpenProject}
          onNewSession={onNewSession}
          onRefresh={onRefresh}
          now={FIXED_NOW}
        />
      </WorkbenchStoreContext.Provider>,
    );

    expect(screen.getByTestId('overview-loading-state')).toBeTruthy();

    // Empty ready state with quick-launch CTA.
    const emptyStore = createWorkbenchStore({ syncStatus: 'ready' });
    rerender(
      <WorkbenchStoreContext.Provider value={emptyStore}>
        <OverviewPanel
          onOpenSession={onOpenSession}
          onOpenProject={onOpenProject}
          onNewSession={onNewSession}
          onRefresh={onRefresh}
          now={FIXED_NOW}
        />
      </WorkbenchStoreContext.Provider>,
    );

    const emptyState = screen.getByTestId('overview-empty-state');
    expect(within(emptyState).getByText('还没有会话记录')).toBeTruthy();
    fireEvent.click(within(emptyState).getByRole('button', { name: '新建会话' }));
    expect(onNewSession).toHaveBeenCalledWith({});

    // Error state displays banner with retry trigger.
    const errorStore = createWorkbenchStore({
      syncStatus: 'error',
      syncError: 'Portal network timeout',
    });
    rerender(
      <WorkbenchStoreContext.Provider value={errorStore}>
        <OverviewPanel
          onOpenSession={onOpenSession}
          onOpenProject={onOpenProject}
          onRefresh={onRefresh}
          now={FIXED_NOW}
        />
      </WorkbenchStoreContext.Provider>,
    );

    const errorBanner = screen.getByTestId('overview-error-banner');
    expect(errorBanner.textContent).toContain('Portal network timeout');
    fireEvent.click(within(errorBanner).getByRole('button', { name: '重试' }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });
});

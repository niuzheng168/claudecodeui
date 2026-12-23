import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ProjectPrsTab } from '@/modules/workbench-shell/panels/project/ProjectPrsTab';
import {
  changePrFilter,
  DEFAULT_PR_FILTER,
  pullRequestKey,
  rangeQuery,
} from '@/modules/workbench-shell/panels/project/projectPullRequests';
import { MACHINES, NODE_A, NODE_B, PROJECT, mockPortal, resetTabs } from '@/modules/workbench-shell/tests/projectTabFixtures';

const LIST = {
  pullRequests: [
    {
      url: 'https://github.com/acme/web/pull/1', platform: 'github', number: 1, title: '修登录', repository: 'acme/web',
      status: { state: 'open', hasConflicts: true, ciFailed: 2 },
      sessions: [{ nodeId: NODE_A, sessionId: 's-1', role: 'created' }],
      drives: [{
        nodeId: NODE_A, sessionId: 's-1', status: 'error', workerSessionId: 'w-1',
        progress: { wakeups: 3, maxWakeups: 12, detail: '测试一直失败', failed: true },
      }],
    },
    {
      url: 'https://dev.azure.com/acme/voice/_git/service/pullrequest/2', platform: 'ado', number: 2, title: '上线', repository: 'service',
      status: { state: 'merged' },
      sessions: [],
      drives: [{
        nodeId: NODE_B, sessionId: 's-2', status: 'merged', workerSessionId: null,
        progress: {
          wakeups: 1, maxWakeups: 12,
          deploy: {
            status: 'succeeded', markedDoneAt: '2026-12-22T09:00:00Z', summary: '一个区没过',
            stages: [{ name: 'Canary', state: 'failed', e2e: 'failed', detail: '环境问题', url: 'https://example.com/run' }],
          },
        },
      }],
    },
  ],
  nodes: [
    { nodeId: NODE_A, ok: true, sessions: 10, truncated: true, pending: 3 },
    { nodeId: NODE_B, ok: false, sessions: 0, error: '超时' },
  ],
  generatedAt: '2026-12-22T09:00:00Z',
};

function renderTab() {
  const portal = mockPortal({ 'GET /pull-requests': LIST });
  const onCountChange = vi.fn();
  const view = () => (
    <ProjectPrsTab
      project={PROJECT}
      machines={MACHINES}
      sessions={[]}
      portalApi={portal.portalApi}
      onOpenSession={vi.fn()}
      onCountChange={onCountChange}
    />
  );
  return { ...portal, ...render(view()), view, onCountChange };
}

beforeEach(resetTabs);
afterEach(cleanup);

describe('ProjectPrsTab', () => {
  it('shows what blocks a PR, how far its drive is and what the user ended', async () => {
    const { onCountChange } = renderTab();
    fireEvent.click(await screen.findByRole('button', { name: /修登录/ }));
    screen.getByText('有冲突');
    screen.getByText('CI 失败 2');
    expect(screen.getByText('测试一直失败').className).toContain('text-destructive');
    screen.getByText('持续攻坚：请示汇报 · 第 3/12 轮 · west2');

    fireEvent.click(screen.getByRole('button', { name: /上线/ }));
    screen.getByText('深化落实 · 已标记完成 0/1');
    screen.getByText(/深化落实：已标记完成 0\/1 · .*由你标记/);
    screen.getByText('E2E 失败');
    screen.getByText('环境问题');
    expect(onCountChange).toHaveBeenCalledWith(2);
  });

  it('names the machines that answered in part or not at all', async () => {
    renderTab();
    await screen.findByText(/这些机器上的 PR 没有读到：.*pve（超时）/);
    screen.getByText('west2：会话太多，只读了最近的一部分，还有 3 个会话第一次读取没读完，稍后刷新');
  });

  it('asks the machines again only for 刷新, and keeps the filters for the next visit', async () => {
    const { requests, unmount, view } = renderTab();
    await screen.findByText('2 个 PR');
    expect(requests.at(-1)?.url).toBe('/pull-requests?days=7');
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await waitFor(() => expect(requests.at(-1)?.url).toBe('/pull-requests?refresh=1&days=7'));
    await screen.findByText('2 个 PR');

    fireEvent.change(screen.getByLabelText('PR 时间范围'), { target: { value: '30d' } });
    await waitFor(() => expect(requests.at(-1)?.url).toBe('/pull-requests?days=30'));
    await screen.findByText('2 个 PR');
    fireEvent.change(screen.getByLabelText('PR 状态筛选'), { target: { value: 'merged' } });
    screen.getByText('显示 1 / 2 个 PR');

    unmount();
    render(view());
    await screen.findByText('显示 1 / 2 个 PR');
    expect((screen.getByLabelText('PR 时间范围') as HTMLSelectElement).value).toBe('30d');
  });
});

describe('PR filters', () => {
  it('starts a custom window a week back', () => {
    const now = new Date(2026, 11, 22, 10).getTime();
    const custom = changePrFilter(DEFAULT_PR_FILTER, { range: 'custom' }, now);
    expect(custom.from).toBe('2026-12-15');
    expect(rangeQuery(custom)).toBe(`after=${encodeURIComponent(new Date(2026, 11, 15).toISOString())}`);
    expect(rangeQuery({ ...custom, to: '2026-12-20' })).toContain(`before=${encodeURIComponent(new Date(2026, 11, 21).toISOString())}`);
  });

  it('names one Azure DevOps PR alike on both hosts', () => {
    expect(pullRequestKey('https://acme.visualstudio.com/DefaultCollection/Voice/_git/Web/pullrequest/7?_a=files'))
      .toBe(pullRequestKey('https://dev.azure.com/acme/voice/_git/web/pullrequest/7'));
  });
});

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ProjectMemoryTab } from '@/modules/workbench-shell/panels/project/ProjectMemoryTab';
import { MACHINES, PROJECT, mockPortal, resetTabs } from '@/modules/workbench-shell/tests/projectTabFixtures';
import type { RecordedRequest } from '@/modules/workbench-shell/tests/projectTabFixtures';

const entry = (id: string, fields: Record<string, unknown> = {}) => ({
  id, kind: 'environment', state: 'adopted', mode: 'manual', title: `记忆 ${id}`, body: `正文 ${id}`, version: 4,
  source: 'user', updatedAt: Date.parse('2026-12-21T00:00:00Z'), ...fields,
});

function renderTab(routes: Record<string, unknown> = {}, first: Record<string, unknown> = {}) {
  const portal = mockPortal({
    'GET /memory': (request: RecordedRequest) =>
      request.url.includes('cursor=100')
        ? { memory: [entry('m-2')], total: 101, revision: 9, nextCursor: null, proposals: [] }
        : { memory: [entry('m-1')], total: 101, revision: 9, nextCursor: 100, proposals: [], ...first },
    ...routes,
  });
  const onNotify = vi.fn();
  const onCountChange = vi.fn();
  render(
    <ProjectMemoryTab
      project={PROJECT}
      machines={MACHINES}
      sessions={[]}
      portalApi={portal.portalApi}
      onNotify={onNotify}
      onCountChange={onCountChange}
    />,
  );
  return { ...portal, onNotify, onCountChange };
}

const chooseAction = async (id: string, name: string | RegExp) => {
  fireEvent.click(within(await screen.findByTestId(`memory-card-${id}`)).getByRole('button', { name: /更多操作/ }));
  fireEvent.click(screen.getByRole('menuitem', { name }));
};

beforeEach(resetTabs);
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('ProjectMemoryTab', () => {
  it('reads on past the first hundred with the Portal’s numeric cursor and revision', async () => {
    const { requests, onCountChange } = renderTab();
    fireEvent.click(await screen.findByRole('button', { name: '加载更多（已显示 1 / 101）' }));
    await screen.findByTestId('memory-card-m-2');
    expect(requests.at(-1)?.url).toBe('/memory?cursor=100&revision=9');
    expect(screen.queryByRole('button', { name: /加载更多/ })).toBeNull();
    expect(onCountChange).toHaveBeenCalledWith(expect.objectContaining({ totalCount: 101 }));
  });

  it('pages through an entry’s history', async () => {
    const version = (number: number) => ({
      version: number, kind: 'environment', state: 'adopted', mode: 'manual', changedBy: 'user', changedAt: 1_766_000_000_000, body: `第 ${number} 版正文`,
    });
    const { requests } = renderTab({
      'GET /memory/m-1': (request: RecordedRequest) =>
        request.url.includes('cursor=20')
          ? { memory: entry('m-1'), history: [version(1)], revision: 7, nextCursor: null }
          : { memory: entry('m-1'), history: [version(4)], revision: 7, nextCursor: 20 },
    });
    await chooseAction('m-1', '改动历史…');
    await screen.findByText('第 4 版正文');
    fireEvent.click(screen.getByRole('button', { name: '较早版本' }));
    await screen.findByText('第 1 版正文');
    expect(requests.at(-1)?.url).toBe('/memory/m-1?cursor=20&revision=7');
    fireEvent.click(screen.getByRole('button', { name: '最新版本' }));
    await screen.findByText('第 4 版正文');
  });

  it('lets the model maintain a file only after asking, naming the version it changes', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    const { sent } = renderTab({ 'PATCH /memory/m-1': { memory: entry('m-1', { mode: 'auto', version: 5 }) } });
    await chooseAction('m-1', /允许自动整理/);
    expect(sent('PATCH', '/memory/m-1')).toHaveLength(0);
    await chooseAction('m-1', /允许自动整理/);
    await waitFor(() => expect(sent('PATCH', '/memory/m-1')[0]?.body).toEqual({ mode: 'auto', version: 4 }));
    expect(confirm.mock.calls[0][0]).toContain('改动会保留历史');
    await chooseAction('m-1', /设为失效/);
    await waitFor(() => expect(sent('PATCH', '/memory/m-1')[1]?.body).toEqual({ state: 'invalidated', version: 5 }));
  });

  it('drops a proposal and rolls maintenance back only after asking', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const proposalId = 'a'.repeat(32);
    const { sent } = renderTab(
      {
        [`DELETE /memory/proposals/${proposalId}`]: { deleted: true },
        'POST /memory/maintenance/runs/run-1/rollback': { restored: ['m-1'] },
      },
      {
        proposals: [{ id: proposalId, text: '记住这个', source: 'session:n/1', createdAt: 1 }],
        maintenance: { runId: 'run-1', status: 'completed', summary: '合并了两条', finishedAt: 1 },
      },
    );
    fireEvent.click(await screen.findByRole('button', { name: '丢弃' }));
    fireEvent.click(screen.getByRole('button', { name: '一键回滚' }));
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(sent('DELETE', `/memory/proposals/${proposalId}`)).toHaveLength(0);
    expect(sent('POST', '/memory/maintenance/runs/run-1/rollback')).toHaveLength(0);
    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByRole('button', { name: '丢弃' }));
    await waitFor(() => expect(sent('DELETE', `/memory/proposals/${proposalId}`)).toHaveLength(1));
  });

  it('saves a note only once its suggestions are confirmed', async () => {
    const draftId = '0123456789abcdef'.repeat(2);
    const { sent } = renderTab({
      'POST /memory/notes/preview': { draftId, changes: [{ action: 'create', kind: 'decision', title: '发布前检查', body: '先跑测试' }] },
      'POST /memory/notes/confirm': { memory: [] },
    });
    fireEvent.click(await screen.findByTestId('memory-note-btn'));
    fireEvent.change(await screen.findByLabelText('想让项目记住什么？'), { target: { value: '发布前先跑测试' } });
    fireEvent.click(screen.getByRole('button', { name: '整理建议' }));
    await screen.findByText('发布前检查');
    expect(sent('POST', '/memory/notes/confirm')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: '确认保存' }));
    await waitFor(() => expect(sent('POST', '/memory/notes/confirm')[0]?.body).toEqual({ draftId }));
  });

  it('adopts a candidate', async () => {
    const { sent } = renderTab(
      { 'PATCH /memory/m-1': { memory: entry('m-1', { version: 5 }) } },
      { memory: [entry('m-1', { state: 'candidate' })] },
    );
    fireEvent.click(within(await screen.findByTestId('memory-card-m-1')).getByRole('button', { name: '采纳' }));
    await waitFor(() => expect(sent('PATCH', '/memory/m-1')[0]?.body).toEqual({ state: 'adopted', version: 4 }));
  });
});

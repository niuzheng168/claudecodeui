import { useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { SessionSwarmBanner } from '@/modules/chat/SessionSwarmBanner';
import { i18n } from '@/modules/i18n';
import type { AntigravitySwarmMemberMessage, AntigravitySwarmSnapshot } from '@/shared/types';

const sampleSwarm: AntigravitySwarmSnapshot = {
  title: 'Parallel Refactor Swarm',
  source: 'desktop',
  boardHead: 2,
  channels: ['main', 'qa'],
  members: [
    {
      name: 'coordinator',
      role: 'coordinator',
      model: 'gemini-4-carbon',
      status: 'working',
      wakeMode: 'mentions',
      lastReadSeq: 2,
      unreadCount: 0,
      killed: false,
      stepCount: 4,
      lastActivity: 'Coordinating workers',
    },
    {
      name: 'backend',
      role: 'worker',
      model: 'gemini-4-carbon',
      status: 'working',
      wakeMode: 'mentions',
      lastReadSeq: 1,
      unreadCount: 1,
      killed: false,
      stepCount: 7,
      lastActivity: 'Updating API route',
    },
    {
      name: 'qa',
      role: 'worker',
      model: 'gemini-4-argon',
      status: 'waiting',
      wakeMode: 'mentions',
      lastReadSeq: 2,
      unreadCount: 0,
      killed: false,
      stepCount: 3,
      lastActivity: 'Idle waiting for next task',
    },
  ],
  posts: [
    {
      seq: 1,
      agent: 'coordinator',
      channel: 'main',
      kind: 'brief',
      text: 'Refactor routes @backend and verify @qa',
      time: '12:00:01',
      mentions: ['backend', 'qa'],
    },
    {
      seq: 2,
      agent: 'qa',
      channel: 'qa',
      text: '[done] @coordinator Test suite passed',
      time: '12:02:10',
      mentions: ['coordinator'],
    },
  ],
  overview: {
    headline: 'Backend API refactor almost complete',
    phase: { label: 'Verification', index: 2, total: 3 },
    attention: [{ id: 'att-1', kind: 'review', severity: 'warn', title: 'Check migration script', why: 'Pending review' }],
    workstreams: [{ id: 'ws-1', title: 'API Routes', state: 'in_progress', note: '1 file left' }],
  },
};

function Harness({
  swarm = sampleSwarm,
  initialExpanded = false,
  onRefresh = vi.fn(),
  onLoadMemberMessages = vi.fn(async (): Promise<AntigravitySwarmMemberMessage[]> => [
    { stepIndex: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Inspecting router endpoints', toolNames: ['view_file'] },
  ]),
}: {
  swarm?: AntigravitySwarmSnapshot | null;
  initialExpanded?: boolean;
  onRefresh?: () => void;
  onLoadMemberMessages?: (name: string) => Promise<AntigravitySwarmMemberMessage[]>;
}) {
  const [expanded, setExpanded] = useState(initialExpanded);
  return (
    <I18nextProvider i18n={i18n}>
      <SessionSwarmBanner
        swarm={swarm}
        loading={false}
        expanded={expanded}
        onToggleExpanded={() => setExpanded(prev => !prev)}
        onRefresh={onRefresh}
        onLoadMemberMessages={onLoadMemberMessages}
      />
    </I18nextProvider>
  );
}

beforeEach(async () => { await i18n.changeLanguage('zh-CN'); });
afterEach(async () => { await i18n.changeLanguage('en'); });

test('hides banner when no swarm exists and collapsed, and renders localized summary when active', () => {
  const empty = render(<Harness swarm={null} initialExpanded={false} />);
  expect(empty.container.textContent).toBe('');
  empty.unmount();

  const refresh = vi.fn();
  render(<Harness onRefresh={refresh} />);
  expect(screen.getByRole('region', { name: 'Swarm' })).toBeTruthy();
  expect(screen.getByText('Parallel Refactor Swarm')).toBeTruthy();
  expect(screen.getByText('Desktop')).toBeTruthy();
  expect(screen.getByText('1 运行中')).toBeTruthy();
  expect(screen.getByText(/1 等待中/)).toBeTruthy();
  expect(screen.getByText('2 条动态')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: '刷新 Swarm' }));
  expect(refresh).toHaveBeenCalledOnce();
});

test('expanding Swarm Board supports channel filtering, member transcript inspection, and overview tab', async () => {
  const loadMember = vi.fn(async (name: string): Promise<AntigravitySwarmMemberMessage[]> => [
    { stepIndex: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: `${name} ran tests`, toolNames: ['run_command'] },
  ]);
  render(<Harness initialExpanded onLoadMemberMessages={loadMember} />);

  // Board tab renders both posts and channel filter buttons
  expect(screen.getByText(/Refactor routes/)).toBeTruthy();
  expect(screen.getByText(/Test suite passed/)).toBeTruthy();
  expect(screen.getByText('brief')).toBeTruthy();
  expect(screen.getByText('done')).toBeTruthy();

  // Filter by #qa channel
  fireEvent.click(screen.getByRole('button', { name: '#qa' }));
  expect(screen.queryByText(/Refactor routes/)).toBeNull();
  expect(screen.getByText(/Test suite passed/)).toBeTruthy();

  // Clicking @qa inside board switches to Members tab and inspects @qa transcript
  fireEvent.click(screen.getByRole('button', { name: '@qa' }));
  await waitFor(() => {
    expect(loadMember).toHaveBeenCalledWith('qa');
    expect(screen.getByText('qa ran tests')).toBeTruthy();
  });
  expect(screen.getByText('run_command')).toBeTruthy();

  // Overview tab renders headline, attention, and workstreams
  fireEvent.click(screen.getByRole('tab', { name: '概览' }));
  expect(screen.getByText('Backend API refactor almost complete')).toBeTruthy();
  expect(screen.getByText('Verification')).toBeTruthy();
  expect(screen.getByText('Check migration script')).toBeTruthy();
  expect(screen.getByText('API Routes')).toBeTruthy();
});

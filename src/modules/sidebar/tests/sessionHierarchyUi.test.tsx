import assert from 'node:assert/strict';

import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import type { TFunction } from 'i18next';
import { test, vi } from 'vitest';

import SessionOptions from '@/modules/sidebar/SessionOptions';
import SidebarProjectSessions from '@/modules/sidebar/SidebarProjectSessions';
import SidebarRecentConversations from '@/modules/sidebar/SidebarRecentConversations';
import type { Project, ProjectSession, RecentConversationListItem, SessionRowActions, SessionWithProvider } from '@/shared/types';

let compactSidebarMock = false;

vi.mock('@/modules/sidebar/hooks/useCompactSidebar', () => ({
  useCompactSidebar: () => compactSidebarMock,
}));

vi.mock('@/shared/api', () => ({
  api: {
    providerSessionId: async () => ({
      ok: true,
      json: async () => ({ data: { sessionId: 'native-session-1' } }),
    }),
    providers: {
      capabilities: async () => ({
        json: async () => ({ success: true, data: { providers: [] } }),
      }),
    },
  },
}));

const t = ((key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key) as TFunction;
const noop = () => {};
const NOW = new Date('2026-10-01T12:00:00.000Z');
const EMPTY_IDS: ReadonlySet<string> = new Set();

const makeProject = (sessions: SessionWithProvider[]): Project => ({
  projectId: 'proj-1',
  name: 'proj-1',
  displayName: 'Project One',
  fullPath: '/tmp/proj-1',
  sessions,
}) as unknown as Project;

const makeSession = (
  id: string,
  summary: string,
  parentSessionId: string | null = null,
  lastActivity = '2026-10-01T10:00:00.000Z',
): SessionWithProvider => ({
  id,
  summary,
  lastActivity,
  parentSessionId,
  __provider: 'codex',
}) as SessionWithProvider;

const projectSessionsProps = (
  sessions: SessionWithProvider[],
  overrides: Partial<ComponentProps<typeof SidebarProjectSessions>> = {},
): ComponentProps<typeof SidebarProjectSessions> => ({
  project: makeProject(sessions),
  isExpanded: true,
  sessions,
  selectedSession: null,
  initialSessionsLoaded: true,
  hasMoreSessions: false,
  isLoadingMoreSessions: false,
  activeSessions: EMPTY_IDS,
  backgroundSessionIds: EMPTY_IDS,
  attentionSessionIds: EMPTY_IDS,
  currentTime: NOW,
  sessionRenameId: null,
  sessionRenameDraft: '',
  onRenameDraftChange: noop,
  onStartEditingSession: noop,
  onCancelEditingSession: noop,
  onSaveEditingSession: noop,
  onProjectSelect: noop,
  onSessionSelect: noop,
  onArchiveSession: noop,
  onDeleteSession: noop,
  onForkSession: noop,
  onDetachSession: noop,
  onLoadMoreSessions: noop,
  onNewSession: noop,
  selectedSessionIds: null,
  onSetSessionSelection: noop,
  onToggleSessionSelected: noop,
  onCancelSessionSelection: noop,
  onDeleteSelectedSessions: noop,
  t,
  ...overrides,
});

test('SessionOptions renders Detach from parent only for child sessions and calls onDetachSession', async () => {
  compactSidebarMock = false;
  const onDetachSession = vi.fn();
  const baseProps: ComponentProps<typeof SessionOptions> = {
    sessionId: 'child-1',
    sessionName: 'Forked child',
    provider: 'antigravity',
    projectId: 'proj-1',
    isProcessing: false,
    isEditing: false,
    renameDraft: '',
    onRenameDraftChange: noop,
    onStartEditingSession: noop,
    onCancelEditingSession: noop,
    onSaveEditingSession: noop,
    onArchiveSession: noop,
    onDeleteSession: noop,
    onDetachSession,
    t,
  };

  // Root session: no detach item.
  const rootView = render(<SessionOptions {...baseProps} parentSessionId={null} />);
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Session options for Forked child' }));
  });
  assert.equal(screen.queryByRole('menuitem', { name: /Detach from parent/ }), null);
  rootView.unmount();

  // Child session: detach item appears and invokes callback.
  render(<SessionOptions {...baseProps} parentSessionId="parent-1" />);
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Session options for Forked child' }));
  });
  const detachItem = screen.getByRole('menuitem', { name: /Detach from parent/ });
  fireEvent.click(detachItem);
  assert.deepEqual(onDetachSession.mock.calls, [['child-1']]);
});

test('compact mobile bottom sheet renders Detach from parent only for child sessions and calls onDetachSession', async () => {
  compactSidebarMock = true;
  try {
    const onDetachSession = vi.fn();
    const sessions = [
      makeSession('root-m', 'Mobile Parent', null, '2026-10-01T11:00:00.000Z'),
      makeSession('child-m', 'Mobile Child', 'root-m', '2026-10-01T11:30:00.000Z'),
    ];
    render(<SidebarProjectSessions {...projectSessionsProps(sessions, { onDetachSession })} />);

    // Open mobile bottom sheet for root session -> no Detach button.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Session options for Mobile Parent' }));
    });
    assert.equal(screen.queryByRole('button', { name: 'Detach from parent' }), null);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    // Open mobile bottom sheet for child session -> Detach button appears and calls callback.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Session options for Mobile Child' }));
    });
    const detachBtn = screen.getByRole('button', { name: 'Detach from parent' });
    fireEvent.click(detachBtn);
    assert.deepEqual(onDetachSession.mock.calls, [['child-m']]);
  } finally {
    compactSidebarMock = false;
  }
});

test('SidebarProjectSessions nests children under parents, toggles collapse with badge, and auto-expands when selecting a child', () => {
  const sessions = [
    makeSession('root-1', 'Parent Alpha', null, '2026-10-01T11:00:00.000Z'),
    makeSession('child-1', 'Child Beta', 'root-1', '2026-10-01T11:30:00.000Z'),
    makeSession('grand-1', 'Grandchild Gamma', 'child-1', '2026-10-01T11:45:00.000Z'),
  ];

  const { rerender } = render(<SidebarProjectSessions {...projectSessionsProps(sessions)} />);

  // Expanded by default: parent, child, and grandchild are all rendered.
  assert.ok(screen.getAllByText('Parent Alpha').length > 0);
  assert.ok(screen.getAllByText('Child Beta').length > 0);
  assert.ok(screen.getAllByText('Grandchild Gamma').length > 0);

  // Collapse Parent Alpha via its tree toggle button.
  const collapseButtons = screen.getAllByRole('button', { name: /sessions\.collapseForks/ });
  fireEvent.click(collapseButtons[0]);

  assert.equal(screen.queryByText('Child Beta'), null);
  assert.equal(screen.queryByText('Grandchild Gamma'), null);
  assert.equal(screen.getAllByRole('button', { name: /sessions\.expandForks/ })[0].getAttribute('aria-expanded'), 'false');

  // Selecting Grandchild Gamma auto-expands Parent Alpha and reveals both descendants.
  rerender(
    <SidebarProjectSessions
      {...projectSessionsProps(sessions, {
        selectedSession: { id: 'grand-1' } as ProjectSession,
      })}
    />,
  );
  assert.ok(screen.getAllByText('Child Beta').length > 0);
  assert.ok(screen.getAllByText('Grandchild Gamma').length > 0);
});

test('SidebarRecentConversations nests child conversations and supports collapsing and detaching', async () => {
  const onDetachSession = vi.fn();
  const conversations: RecentConversationListItem[] = [
    {
      sessionId: 'parent-r',
      provider: 'claude',
      projectId: 'proj-1',
      projectDisplayName: 'Project One',
      sessionTitle: 'Recent Parent',
      lastActivity: '2026-10-01T10:00:00.000Z',
      parentSessionId: null,
    },
    {
      sessionId: 'child-r',
      provider: 'claude',
      projectId: 'proj-1',
      projectDisplayName: 'Project One',
      sessionTitle: 'Recent Child',
      lastActivity: '2026-10-01T11:00:00.000Z',
      parentSessionId: 'parent-r',
    },
  ];
  const sessionActions: SessionRowActions = {
    activeRename: null,
    activeSessions: EMPTY_IDS,
    backgroundSessionIds: EMPTY_IDS,
    attentionSessionIds: EMPTY_IDS,
    onRenameDraftChange: noop,
    onStartEditingSession: noop,
    onCancelEditingSession: noop,
    onSaveEditingSession: noop,
    onArchiveSession: noop,
    onDeleteSession: noop,
    onForkSession: noop,
    onDetachSession,
  };

  render(
    <SidebarRecentConversations
      conversations={conversations}
      total={2}
      hasMore={false}
      isLoading={false}
      isLoadingMore={false}
      hasError={false}
      selectedSession={null}
      currentTime={NOW}
      sessionActions={sessionActions}
      onConversationSelect={noop}
      onLoadMore={noop}
      onRetry={noop}
      t={t}
    />,
  );

  assert.ok(screen.getByText('Recent Parent'));
  assert.ok(screen.getByText('Recent Child'));

  // Open child menu and detach.
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Session options for Recent Child' }));
  });
  fireEvent.click(screen.getByRole('menuitem', { name: /Detach from parent/ }));
  assert.deepEqual(onDetachSession.mock.calls, [['child-r']]);

  // Collapse Recent Parent hides Recent Child and shows +1 badge.
  fireEvent.click(screen.getByRole('button', { name: /Collapse child sessions/ }));
  assert.equal(screen.queryByText('Recent Child'), null);
  assert.ok(screen.getByText('+1'));
});

test('SessionOptions renders Detach from Desktop only for idle desktop-owned sessions and invokes callback', async () => {
  compactSidebarMock = false;
  const onDetachDesktopSession = vi.fn();
  const baseProps: ComponentProps<typeof SessionOptions> = {
    sessionId: 'desktop-1',
    sessionName: 'Desktop AG Thread',
    provider: 'antigravity',
    projectId: 'proj-1',
    isProcessing: false,
    isEditing: false,
    renameDraft: '',
    onRenameDraftChange: noop,
    onStartEditingSession: noop,
    onCancelEditingSession: noop,
    onSaveEditingSession: noop,
    onArchiveSession: noop,
    onDeleteSession: noop,
    onDetachDesktopSession,
    t,
  };

  // Non-desktop session: no detach-from-desktop item.
  const regularView = render(<SessionOptions {...baseProps} desktopOwned={false} />);
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Session options for Desktop AG Thread' }));
  });
  assert.equal(screen.queryByRole('menuitem', { name: /Detach from Desktop/ }), null);
  regularView.unmount();

  // Processing desktop-owned session: hidden while busy.
  const busyView = render(<SessionOptions {...baseProps} desktopOwned={true} isProcessing={true} />);
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Session options for Desktop AG Thread' }));
  });
  assert.equal(screen.queryByRole('menuitem', { name: /Detach from Desktop/ }), null);
  busyView.unmount();

  // Idle desktop-owned session: renders item and invokes callback.
  render(<SessionOptions {...baseProps} desktopOwned={true} isProcessing={false} />);
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Session options for Desktop AG Thread' }));
  });
  fireEvent.click(screen.getByRole('menuitem', { name: /Detach from Desktop/ }));
  assert.deepEqual(onDetachDesktopSession.mock.calls, [['desktop-1']]);
});

test('compact mobile bottom sheet renders Detach from Desktop only for idle desktop-owned sessions', async () => {
  compactSidebarMock = true;
  try {
    const onDetachDesktopSession = vi.fn();
    const sessions: SessionWithProvider[] = [
      { ...makeSession('sdk-m', 'SDK Session', null, '2026-10-01T11:00:00.000Z'), __provider: 'antigravity' },
      { ...makeSession('desk-m', 'Desktop Session', null, '2026-10-01T11:30:00.000Z'), __provider: 'antigravity', desktopOwned: true },
    ];
    render(<SidebarProjectSessions {...projectSessionsProps(sessions, { onDetachDesktopSession })} />);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Session options for SDK Session' }));
    });
    assert.equal(screen.queryByRole('button', { name: 'Detach from Desktop' }), null);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Session options for Desktop Session' }));
    });
    fireEvent.click(screen.getByRole('button', { name: 'Detach from Desktop' }));
    assert.deepEqual(onDetachDesktopSession.mock.calls, [['desk-m']]);
  } finally {
    compactSidebarMock = false;
  }
});


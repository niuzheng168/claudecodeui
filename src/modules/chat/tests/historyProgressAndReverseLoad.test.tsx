import React from 'react';
import { act, fireEvent, render, renderHook, waitFor } from '@testing-library/react';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import '@/modules/i18n';
import { useChatSessionState } from '@/modules/chat/hooks/useChatSessionState';
import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import HistoryLoadingBar from '@/modules/chat/transcript/HistoryLoadingBar';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/shared/ui/Collapsible';
import type { NormalizedMessage, Project, ProjectSession } from '@/shared/types';

const historyRequest = vi.fn();

vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => ({ subscribe: () => () => {} }),
}));

vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      sessionMessages: (...args: unknown[]) => historyRequest(...args),
      sessionTokenUsage: async () => ({ ok: true, json: async () => ({ data: null }) }),
    },
  },
}));

const project = {
  projectId: 'project',
  path: '/repo',
  fullPath: '/repo',
  displayName: 'Repo',
  isStarred: false,
} as Project;

const noop = () => () => {};
const session = (id: string) => ({ id } as ProjectSession);

const makeRows = (sessionId: string, count: number): NormalizedMessage[] =>
  Array.from({ length: count }, (_, index) => ({
    id: `${sessionId}-${index}`,
    sessionId,
    provider: 'antigravity',
    role: index % 2 === 0 ? 'user' : 'assistant',
    kind: 'text',
    content: index === count - 1 ? `Final Antigravity Output ${index}` : `message ${index}`,
    timestamp: `2026-12-01T00:00:${String(index % 60).padStart(2, '0')}.000Z`,
  }));

describe('reverse-order history loading, chunked load-all, progress bar, and lazy collapsible', () => {
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.stubGlobal('requestAnimationFrame', () => 0);
    vi.stubGlobal('cancelAnimationFrame', noop);
    historyRequest.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test('refreshLatestFromServer with newestFirst loads final output in 1 tail request when far behind, then paginates older messages backwards', async () => {
    let serverRows = makeRows('ag', 20);
    historyRequest.mockImplementation(async (_id, options) => {
      const end = options.before
        ? serverRows.findIndex((row) => row.id === options.before)
        : Math.max(0, serverRows.length - (options.offset ?? 0));
      const start = options.limit == null ? 0 : Math.max(0, end - options.limit);
      return {
        ok: true,
        json: async () => ({
          data: {
            messages: serverRows.slice(start, end),
            total: serverRows.length,
            hasMore: start > 0,
            offset: serverRows.length - end,
            snapshotId: `snap-${serverRows.length}`,
            syncCursor: 'cursor-1',
            ...(options.before ? { before: options.before } : {}),
          },
        }),
      };
    });

    const { result } = renderHook(() => useSessionStore('owner-1'));
    await act(async () => {
      await result.current.fetchFromServer('ag', { limit: 20, offset: 0 });
    });
    expect(result.current.getMessages('ag').map((m) => m.id)).toEqual(
      Array.from({ length: 20 }, (_, i) => `ag-${i}`),
    );

    // Server advances by 80 messages while user was away (now 100 total; final output is ag-99)
    serverRows = makeRows('ag', 100);
    historyRequest.mockClear();

    await act(async () => {
      await result.current.refreshLatestFromServer('ag', { limit: 20, newestFirst: true });
    });

    // Exactly ONE request for the newest tail — no forward `after` crawl or multi-page bridge
    expect(historyRequest).toHaveBeenCalledTimes(1);
    const [, refreshOptions] = historyRequest.mock.calls[0];
    expect(refreshOptions.offset).toBe(0);
    expect(refreshOptions.limit).toBe(20);
    expect(refreshOptions.after).toBeUndefined();

    // Newest tail (including final Antigravity output ag-99) is immediately rendered
    const loaded = result.current.getMessages('ag');
    expect(loaded[0].id).toBe('ag-80');
    expect(loaded[loaded.length - 1].id).toBe('ag-99');
    expect(loaded[loaded.length - 1].content).toBe('Final Antigravity Output 99');
    expect(result.current.getSessionSlot('ag')?.hasMore).toBe(true);
    expect(result.current.getSessionSlot('ag')?.total).toBe(100);

    // Older messages load backwards on demand using before + snapshotId
    await act(async () => {
      await result.current.fetchMore('ag', { limit: 20 });
    });
    const afterOlder = result.current.getMessages('ag');
    expect(afterOlder[0].id).toBe('ag-60');
    expect(afterOlder[afterOlder.length - 1].id).toBe('ag-99');
    expect(historyRequest.mock.calls[1][1]).toMatchObject({
      before: 'ag-80',
      snapshotId: 'snap-100',
    });
  });

  test('refreshLatestFromServer with newestFirst stitches smoothly when overlapping with existing messages', async () => {
    let serverRows = makeRows('stitch', 30);
    historyRequest.mockImplementation(async (_id, options) => {
      const end = options.before
        ? serverRows.findIndex((row) => row.id === options.before)
        : Math.max(0, serverRows.length - (options.offset ?? 0));
      const start = options.limit == null ? 0 : Math.max(0, end - options.limit);
      return {
        ok: true,
        json: async () => ({
          data: {
            messages: serverRows.slice(start, end),
            total: serverRows.length,
            hasMore: start > 0,
            offset: serverRows.length - end,
            snapshotId: `snap-${serverRows.length}`,
          },
        }),
      };
    });

    const { result } = renderHook(() => useSessionStore('owner-2'));
    await act(async () => {
      await result.current.fetchFromServer('stitch', { limit: 20, offset: 0 });
    });
    await act(async () => {
      await result.current.fetchMore('stitch', { limit: 10 });
    });
    expect(result.current.getMessages('stitch').length).toBe(30);

    // Only 3 new messages arrive (overlaps with existing tail)
    serverRows = makeRows('stitch', 33);
    await act(async () => {
      await result.current.refreshLatestFromServer('stitch', { limit: 20, newestFirst: true });
    });

    const combined = result.current.getMessages('stitch');
    expect(combined.length).toBe(33);
    expect(combined[0].id).toBe('stitch-0');
    expect(combined[32].id).toBe('stitch-32');
  });

  test('useChatSessionState tracks isRefreshingSessionMessages and streams large loadAllMessages in reverse-order 100-row chunks', async () => {
    const serverRows = makeRows('large', 260);
    let releaseRefresh: (() => void) | null = null;
    let holdNextTail = false;

    historyRequest.mockImplementation(async (_id, options) => {
      if (holdNextTail && !options.before && options.limit === 20) {
        holdNextTail = false;
        await new Promise<void>((resolve) => {
          releaseRefresh = resolve;
        });
      }
      const end = options.before
        ? serverRows.findIndex((row) => row.id === options.before)
        : Math.max(0, serverRows.length - (options.offset ?? 0));
      const start = options.limit == null ? 0 : Math.max(0, end - options.limit);
      return {
        ok: true,
        json: async () => ({
          data: {
            messages: serverRows.slice(start, end),
            total: serverRows.length,
            hasMore: start > 0,
            offset: serverRows.length - end,
            snapshotId: 'snap-large',
            ...(options.before ? { before: options.before } : {}),
          },
        }),
      };
    });

    const statusCheckSentAtRef = { current: new Map<string, number>() };
    const lastSeqRef = { current: new Map<string, number>() };
    const { result } = renderHook(() => {
      const store = useSessionStore('owner-3');
      const state = useChatSessionState({
        isActive: true,
        selectedProject: project,
        selectedSession: session('large'),
        ws: null,
        sendMessage: noop,
        resetStreamingState: noop,
        statusCheckSentAtRef,
        lastSeqRef,
        sessionStore: store,
      });
      return { store, state };
    });

    await waitFor(() => expect(result.current.state.chatMessages.length).toBe(20));
    expect(result.current.state.isRefreshingSessionMessages).toBe(false);

    // Trigger a refresh while holding the response to assert isRefreshingSessionMessages
    holdNextTail = true;
    let refreshPromise!: Promise<void>;
    act(() => {
      refreshPromise = result.current.state.requestLatestMessages('large');
    });
    await waitFor(() => expect(result.current.state.isRefreshingSessionMessages).toBe(true));
    await act(async () => {
      releaseRefresh?.();
      await refreshPromise;
    });
    expect(result.current.state.isRefreshingSessionMessages).toBe(false);

    // Load all on 260-message snapshot streams backwards in 100-row chunks (240 remaining -> 100, 100, 40)
    historyRequest.mockClear();
    await act(async () => {
      await result.current.state.loadAllMessages();
    });

    expect(result.current.state.hasMoreMessages).toBe(false);
    expect(result.current.state.chatMessages.length).toBe(260);
    expect(result.current.store.getMessages('large')[0].id).toBe('large-0');
    expect(result.current.store.getMessages('large')[259].id).toBe('large-259');

    // Verify chunked reverse-order calls (3 before-cursor chunks, no limit: null monolithic dump)
    expect(historyRequest).toHaveBeenCalledTimes(3);
    expect(historyRequest.mock.calls.map(([, opts]) => ({ limit: opts.limit, before: opts.before }))).toEqual([
      { limit: 100, before: 'large-240' },
      { limit: 100, before: 'large-140' },
      { limit: 100, before: 'large-40' },
    ]);
  });

  test('HistoryLoadingBar renders accessible progress states for initial load, background sync, older pagination, and load-all', () => {
    const { container, rerender, getByRole } = render(
      <HistoryLoadingBar
        isLoadingSessionMessages={false}
        isRefreshingSessionMessages={false}
        isLoadingMoreMessages={false}
        isLoadingAllMessages={false}
        loadedMessages={20}
        totalMessages={200}
      />,
    );
    expect(container.firstChild).toBeNull();

    // 1. Cold initial load (indeterminate)
    rerender(
      <HistoryLoadingBar
        isLoadingSessionMessages={true}
        isRefreshingSessionMessages={false}
        isLoadingMoreMessages={false}
        isLoadingAllMessages={false}
        loadedMessages={0}
        totalMessages={0}
      />,
    );
    let bar = getByRole('progressbar');
    expect(bar.getAttribute('aria-busy')).toBe('true');
    expect(bar.getAttribute('aria-valuenow')).toBeNull();
    expect(container.textContent).toContain('Loading latest messages');

    // 2. Background latest-tail refresh (indeterminate)
    rerender(
      <HistoryLoadingBar
        isLoadingSessionMessages={false}
        isRefreshingSessionMessages={true}
        isLoadingMoreMessages={false}
        isLoadingAllMessages={false}
        loadedMessages={20}
        totalMessages={200}
      />,
    );
    bar = getByRole('progressbar');
    expect(bar.getAttribute('aria-valuenow')).toBeNull();
    expect(container.textContent).toContain('Syncing latest messages');

    // 3. Reverse-order older pagination (determinate %)
    rerender(
      <HistoryLoadingBar
        isLoadingSessionMessages={false}
        isRefreshingSessionMessages={false}
        isLoadingMoreMessages={true}
        isLoadingAllMessages={false}
        loadedMessages={40}
        totalMessages={200}
        totalIsExact={true}
      />,
    );
    bar = getByRole('progressbar');
    expect(bar.getAttribute('aria-valuenow')).toBe('20');
    expect(container.textContent).toContain('40 / 200 · 20%');

    // 4. Chunked load-all (determinate %)
    rerender(
      <HistoryLoadingBar
        isLoadingSessionMessages={false}
        isRefreshingSessionMessages={false}
        isLoadingMoreMessages={false}
        isLoadingAllMessages={true}
        loadedMessages={120}
        totalMessages={240}
        totalIsExact={true}
      />,
    );
    bar = getByRole('progressbar');
    expect(bar.getAttribute('aria-valuenow')).toBe('50');
    expect(container.textContent).toContain('120 / 240 · 50%');
  });

  test('CollapsibleContent with lazy defers mounting closed children until first open, and mounts immediately when defaultOpen', () => {
    const onChildRender = vi.fn();
    function HeavyThinkingBlock() {
      onChildRender();
      return <div data-testid="heavy-body">Heavy markdown body</div>;
    }

    const { queryByTestId, getByRole } = render(
      <Collapsible defaultOpen={false}>
        <CollapsibleTrigger>Thought</CollapsibleTrigger>
        <CollapsibleContent lazy>
          <HeavyThinkingBlock />
        </CollapsibleContent>
      </Collapsible>,
    );

    expect(onChildRender).toHaveBeenCalledTimes(0);
    expect(queryByTestId('heavy-body')).toBeNull();

    // Open -> mounts heavy body
    fireEvent.click(getByRole('button', { name: 'Thought' }));
    expect(onChildRender).toHaveBeenCalledTimes(1);
    expect(queryByTestId('heavy-body')).not.toBeNull();

    // Close -> stays mounted for smooth collapse transition without losing state
    fireEvent.click(getByRole('button', { name: 'Thought' }));
    expect(queryByTestId('heavy-body')).not.toBeNull();

    // defaultOpen={true} (e.g. export mode) mounts immediately
    const onExportRender = vi.fn();
    function ExportBlock() {
      onExportRender();
      return <div data-testid="export-body">Exported</div>;
    }
    const exportView = render(
      <Collapsible defaultOpen={true}>
        <CollapsibleTrigger>Thought</CollapsibleTrigger>
        <CollapsibleContent lazy>
          <ExportBlock />
        </CollapsibleContent>
      </Collapsible>,
    );
    expect(onExportRender).toHaveBeenCalledTimes(1);
    expect(exportView.queryByTestId('export-body')).not.toBeNull();
  });
});

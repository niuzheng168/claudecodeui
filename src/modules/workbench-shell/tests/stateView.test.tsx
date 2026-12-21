import { act, render, screen } from '@testing-library/react';
import { memo, useCallback } from 'react';
import { describe, expect, it } from 'vitest';

import {
  WorkbenchStateViewContext,
  WorkbenchStoreContext,
  createLiveStateView,
  createPausedStateView,
  createWorkbenchStore,
  patchWorkbenchActivity,
  setWorkbenchRoute,
  useViewExternalStore,
  useWorkbenchEntry,
  useWorkbenchEntrySelector,
  useWorkbenchFields,
  useWorkbenchKey,
} from '@/modules/workbench-shell/store';
import type {
  WorkbenchSessionActivity,
  WorkbenchStateView,
  WorkbenchStore,
  WorkbenchStoreState,
} from '@/modules/workbench-shell/store';
import { createNodeSessionRunBuffer } from '@/shared/transport';
import type { NodeSessionRunBuffer } from '@/shared/transport';
import type { ServerEvent } from '@/shared/types';

function createCounterTracker() {
  const counts = new Map<string, number>();
  return {
    inc(key: string): void {
      counts.set(key, (counts.get(key) ?? 0) + 1);
    },
    get(key: string): number {
      return counts.get(key) ?? 0;
    },
    reset(): void {
      counts.clear();
    },
  };
}

type SlotProbeProps = {
  slotId: string;
  sessionKey: string;
  buffer: NodeSessionRunBuffer;
  sessionId: string;
  tracker: ReturnType<typeof createCounterTracker>;
};

const SlotProbe = memo(function SlotProbe({
  slotId,
  sessionKey,
  buffer,
  sessionId,
  tracker,
}: SlotProbeProps) {
  tracker.inc(`render:${slotId}`);

  const route = useWorkbenchKey('activeRoute');
  const fieldsSelector = useCallback(
    (state: WorkbenchStoreState) => {
      tracker.inc(`fieldsSelector:${slotId}`);
      return `${state.sidebarSearch}:${state.syncStatus}`;
    },
    [slotId, tracker],
  );
  const searchAndSync = useWorkbenchFields(['sidebarSearch', 'syncStatus'], fieldsSelector);

  const entry = useWorkbenchEntry('activityByKey', sessionKey);
  const entrySelector = useCallback(
    (item: WorkbenchSessionActivity | undefined) => {
      tracker.inc(`entrySelector:${slotId}`);
      return item?.status ?? 'missing';
    },
    [slotId, tracker],
  );
  const entryStatus = useWorkbenchEntrySelector('activityByKey', sessionKey, entrySelector);

  const subscribeRun = useCallback(
    (onStoreChange: () => void) => buffer.subscribe(sessionId, onStoreChange),
    [buffer, sessionId],
  );
  const getRunSnapshot = useCallback(() => {
    tracker.inc(`runSnapshot:${slotId}`);
    return buffer.getSnapshot(sessionId);
  }, [buffer, sessionId, slotId, tracker]);
  const runSnap = useViewExternalStore(subscribeRun, getRunSnapshot);

  return (
    <div data-testid={`slot-${slotId}`}>
      <span data-testid={`route-${slotId}`}>{route.kind}</span>
      <span data-testid={`fields-${slotId}`}>{searchAndSync}</span>
      <span data-testid={`entry-${slotId}`}>{entry?.status ?? 'none'}</span>
      <span data-testid={`entrySel-${slotId}`}>{entryStatus}</span>
      <span data-testid={`runRev-${slotId}`}>{runSnap.revision}</span>
      <span data-testid={`runEvents-${slotId}`}>{runSnap.events.length}</span>
    </div>
  );
});

type DualSlotHostProps = {
  store: WorkbenchStore;
  viewA: WorkbenchStateView<WorkbenchStoreState>;
  viewB: WorkbenchStateView<WorkbenchStoreState>;
  bufferA: NodeSessionRunBuffer;
  bufferB: NodeSessionRunBuffer;
  tracker: ReturnType<typeof createCounterTracker>;
};

function DualSlotHost({ store, viewA, viewB, bufferA, bufferB, tracker }: DualSlotHostProps) {
  return (
    <WorkbenchStoreContext.Provider value={store}>
      <WorkbenchStateViewContext.Provider value={viewA}>
        <SlotProbe slotId="A" sessionKey="node-a/s-a" buffer={bufferA} sessionId="s-a" tracker={tracker} />
      </WorkbenchStateViewContext.Provider>
      <WorkbenchStateViewContext.Provider value={viewB}>
        <SlotProbe slotId="B" sessionKey="node-b/s-b" buffer={bufferB} sessionId="s-b" tracker={tracker} />
      </WorkbenchStateViewContext.Provider>
    </WorkbenchStoreContext.Provider>
  );
}

describe('WorkbenchStateView pause/resume contract', () => {
  it('guarantees 0 React renders and 0 selector calls while paused across 100 mutations + 100 streaming events, then catches up in 1 commit on resume', () => {
    const store = createWorkbenchStore({
      sidebarSearch: 'initial',
      syncStatus: 'ready',
      activityByKey: {
        'node-a/s-a': { key: 'node-a/s-a', nodeId: 'node-a', sessionId: 's-a', status: 'idle' },
        'node-b/s-b': { key: 'node-b/s-b', nodeId: 'node-b', sessionId: 's-b', status: 'idle' },
      },
    });
    const bufferA = createNodeSessionRunBuffer({ nodeId: 'node-a' });
    const bufferB = createNodeSessionRunBuffer({ nodeId: 'node-b' });
    const tracker = createCounterTracker();

    const liveView = createLiveStateView(store);
    const pausedViewB = createPausedStateView(store);

    const { rerender } = render(
      <DualSlotHost
        store={store}
        viewA={liveView}
        viewB={pausedViewB}
        bufferA={bufferA}
        bufferB={bufferB}
        tracker={tracker}
      />,
    );

    expect(screen.getByTestId('fields-A').textContent).toBe('initial:ready');
    expect(screen.getByTestId('fields-B').textContent).toBe('initial:ready');
    expect(screen.getByTestId('runRev-B').textContent).toBe('0');

    // Reset counters after initial mount
    tracker.reset();

    // Push 100 store updates + 100 background streaming events into paused slot B
    act(() => {
      for (let i = 1; i <= 100; i += 1) {
        store.setState({ sidebarSearch: `q-${i}` });
        patchWorkbenchActivity(store, {
          'node-b/s-b': {
            key: 'node-b/s-b',
            nodeId: 'node-b',
            sessionId: 's-b',
            status: i === 100 ? 'waiting' : 'running',
          },
        });
        bufferB.pushEvent({ kind: 'text_delta', sessionId: 's-b', seq: i } as unknown as ServerEvent);
      }
      setWorkbenchRoute(store, { kind: 'project', projectId: 'p1', tab: 'automations' });
    });

    // Live slot A updated to latest state
    expect(screen.getByTestId('route-A').textContent).toBe('project');
    expect(screen.getByTestId('fields-A').textContent).toBe('q-100:ready');
    expect(tracker.get('render:A')).toBeGreaterThan(0);

    // Paused slot B had ZERO renders and ZERO selector/snapshot invocations!
    expect(tracker.get('render:B')).toBe(0);
    expect(tracker.get('fieldsSelector:B')).toBe(0);
    expect(tracker.get('entrySelector:B')).toBe(0);
    expect(tracker.get('runSnapshot:B')).toBe(0);
    expect(screen.getByTestId('route-B').textContent).toBe('overview');
    expect(screen.getByTestId('fields-B').textContent).toBe('initial:ready');
    expect(screen.getByTestId('entry-B').textContent).toBe('idle');
    expect(screen.getByTestId('runRev-B').textContent).toBe('0');

    // Resume slot B -> exactly 1 catch-up render displaying all 100 buffered events & latest state
    tracker.reset();
    const resumedViewB = createLiveStateView(store);
    rerender(
      <DualSlotHost
        store={store}
        viewA={liveView}
        viewB={resumedViewB}
        bufferA={bufferA}
        bufferB={bufferB}
        tracker={tracker}
      />,
    );

    expect(tracker.get('render:B')).toBe(1);
    expect(screen.getByTestId('route-B').textContent).toBe('project');
    expect(screen.getByTestId('fields-B').textContent).toBe('q-100:ready');
    expect(screen.getByTestId('entry-B').textContent).toBe('waiting');
    expect(screen.getByTestId('entrySel-B').textContent).toBe('waiting');
    expect(screen.getByTestId('runRev-B').textContent).toBe('100');
    expect(screen.getByTestId('runEvents-B').textContent).toBe('100');

    // Subsequent live updates render slot B normally
    tracker.reset();
    act(() => {
      bufferB.pushEvent({ kind: 'run_completed', sessionId: 's-b', outcome: 'completed' } as unknown as ServerEvent);
    });
    expect(tracker.get('render:B')).toBe(1);
    expect(screen.getByTestId('runRev-B').textContent).toBe('101');

    bufferA.dispose();
    bufferB.dispose();
  });

  it('serves the frozen snapshot captured at pause time to children mounted after pausing', () => {
    const store = createWorkbenchStore({ sidebarSearch: 'frozen-value' });
    const pausedView = createPausedStateView(store);

    // Mutate store AFTER creating pausedView, BEFORE mounting the child
    store.setState({ sidebarSearch: 'mutated-live-value' });

    function LateChild() {
      const search = useWorkbenchKey('sidebarSearch');
      return <span data-testid="late-search">{search}</span>;
    }

    render(
      <WorkbenchStoreContext.Provider value={store}>
        <WorkbenchStateViewContext.Provider value={pausedView}>
          <LateChild />
        </WorkbenchStateViewContext.Provider>
      </WorkbenchStoreContext.Provider>,
    );

    expect(screen.getByTestId('late-search').textContent).toBe('frozen-value');
  });
});

describe('100-row O(1) sidebar entry subscription performance contract', () => {
  type SidebarRowProps = {
    rowKey: string;
    tracker: ReturnType<typeof createCounterTracker>;
  };

  const SidebarRow = memo(function SidebarRow({ rowKey, tracker }: SidebarRowProps) {
    tracker.inc(`rowRender:${rowKey}`);
    const raw = useWorkbenchEntry('activityByKey', rowKey);
    const selectStatus = useCallback(
      (entry: WorkbenchSessionActivity | undefined) => {
        tracker.inc(`rowSelector:${rowKey}`);
        return entry?.status ?? 'idle';
      },
      [rowKey, tracker],
    );
    const status = useWorkbenchEntrySelector('activityByKey', rowKey, selectStatus);
    return (
      <li data-testid={`row-${rowKey}`}>
        {raw?.sessionId}:{status}
      </li>
    );
  });

  it('re-renders ONLY the 1 modified row out of 100 and invokes 0 renders and 0 selectors on the other 99', () => {
    const initialActivity: Record<string, WorkbenchSessionActivity> = {};
    const keys: string[] = [];
    for (let i = 0; i < 100; i += 1) {
      const key = `node-1/sess-${i}`;
      keys.push(key);
      initialActivity[key] = {
        key,
        nodeId: 'node-1',
        sessionId: `sess-${i}`,
        status: 'idle',
      };
    }

    const store = createWorkbenchStore({ activityByKey: initialActivity });
    const tracker = createCounterTracker();

    render(
      <WorkbenchStoreContext.Provider value={store}>
        <ul>
          {keys.map((rowKey) => (
            <SidebarRow key={rowKey} rowKey={rowKey} tracker={tracker} />
          ))}
        </ul>
      </WorkbenchStoreContext.Provider>,
    );

    expect(screen.getByTestId('row-node-1/sess-57').textContent).toBe('sess-57:idle');
    tracker.reset();

    // Patch ONLY row #57
    act(() => {
      patchWorkbenchActivity(store, {
        'node-1/sess-57': {
          key: 'node-1/sess-57',
          nodeId: 'node-1',
          sessionId: 'sess-57',
          status: 'waiting',
        },
      });
    });

    expect(screen.getByTestId('row-node-1/sess-57').textContent).toBe('sess-57:waiting');
    expect(tracker.get('rowRender:node-1/sess-57')).toBe(1);
    expect(tracker.get('rowSelector:node-1/sess-57')).toBeGreaterThanOrEqual(1);

    let untouchedRenders = 0;
    let untouchedSelectors = 0;
    for (let i = 0; i < 100; i += 1) {
      if (i === 57) continue;
      const key = `node-1/sess-${i}`;
      untouchedRenders += tracker.get(`rowRender:${key}`);
      untouchedSelectors += tracker.get(`rowSelector:${key}`);
    }

    expect(untouchedRenders).toBe(0);
    expect(untouchedSelectors).toBe(0);
  });

  it('keeps derived object references stable via custom isEqual in useWorkbenchFields', () => {
    const store = createWorkbenchStore({ sidebarWidth: 280, sidebarCollapsed: false });
    const tracker = createCounterTracker();

    const selectLayout = (state: WorkbenchStoreState) => ({
      bucket: state.sidebarWidth >= 250 ? 'wide' : 'narrow',
      collapsed: state.sidebarCollapsed,
    });
    const equalLayout = (
      left: { bucket: string; collapsed: boolean },
      right: { bucket: string; collapsed: boolean },
    ) => left.bucket === right.bucket && left.collapsed === right.collapsed;

    function LayoutProbe() {
      tracker.inc('layoutRender');
      const layout = useWorkbenchFields(['sidebarWidth', 'sidebarCollapsed'], selectLayout, equalLayout);
      return <span data-testid="layout">{`${layout.bucket}:${layout.collapsed}`}</span>;
    }

    render(
      <WorkbenchStoreContext.Provider value={store}>
        <LayoutProbe />
      </WorkbenchStoreContext.Provider>,
    );

    expect(screen.getByTestId('layout').textContent).toBe('wide:false');
    tracker.reset();

    // Width changes from 280 -> 300 (still 'wide') -> isEqual returns true -> 0 re-renders
    act(() => {
      store.setState({ sidebarWidth: 300 });
    });
    expect(tracker.get('layoutRender')).toBe(0);

    // Width crosses threshold 300 -> 200 ('narrow') -> 1 re-render
    act(() => {
      store.setState({ sidebarWidth: 200 });
    });
    expect(tracker.get('layoutRender')).toBe(1);
    expect(screen.getByTestId('layout').textContent).toBe('narrow:false');
  });
});

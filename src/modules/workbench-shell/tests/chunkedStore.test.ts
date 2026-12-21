import { describe, expect, it, vi } from 'vitest';

import {
  SNAPSHOT_CHUNK_SIZE,
  createChunkedSnapshotTable,
  createChunkedStore,
  createWorkbenchStore,
  dismissWorkbenchToast,
  getRecordChangedIds,
  patchRecordEntries,
  patchWorkbenchActivity,
  patchWorkbenchNodes,
  patchWorkbenchProjects,
  patchWorkbenchSessions,
  pushWorkbenchToast,
  replaceRecordEntries,
  replaceWorkbenchNodes,
  replaceWorkbenchProjects,
  setWorkbenchRoute,
  subscribeRecordEntry,
} from '@/modules/workbench-shell/store';
import type {
  WorkbenchMachineSummary,
  WorkbenchProject,
  WorkbenchSessionActivity,
} from '@/modules/workbench-shell/store';

describe('createChunkedSnapshotTable', () => {
  it('supports >32 keys across multiple chunks with copy-on-write and Object.is no-op detection', () => {
    // 40 keys spans 2 chunks (SNAPSHOT_CHUNK_SIZE = 32)
    const initial: Record<string, number> = {};
    for (let i = 0; i < SNAPSHOT_CHUNK_SIZE + 8; i += 1) {
      initial[`k${i}`] = i;
    }

    const table = createChunkedSnapshotTable(initial);
    const snap0 = table.getInitialState();
    expect(snap0.k0).toBe(0);
    expect(snap0[`k${SNAPSHOT_CHUNK_SIZE}`]).toBe(SNAPSHOT_CHUNK_SIZE);
    expect(snap0[`k${SNAPSHOT_CHUNK_SIZE + 7}`]).toBe(SNAPSHOT_CHUNK_SIZE + 7);

    // No-op patch returns null (Object.is equality including NaN)
    expect(table.apply({ k0: 0, [`k${SNAPSHOT_CHUNK_SIZE + 3}`]: SNAPSHOT_CHUNK_SIZE + 3 })).toBeNull();
    expect(table.apply({ unknownKey: 999 } as Partial<Record<string, number>>)).toBeNull();

    // Update one key in chunk 0 and one key in chunk 1
    const update1 = table.apply({ k1: 101, [`k${SNAPSHOT_CHUNK_SIZE + 2}`]: 999 });
    expect(update1).not.toBeNull();
    expect(update1!.prevState).toBe(snap0);
    expect(table.getState()).toBe(update1!.state);
    expect(update1!.changedKeys).toEqual(['k1', `k${SNAPSHOT_CHUNK_SIZE + 2}`]);
    expect(update1!.state.k1).toBe(101);
    expect(update1!.state[`k${SNAPSHOT_CHUNK_SIZE + 2}`]).toBe(999);
    // Original snapshot stays immutable
    expect(snap0.k1).toBe(1);
    expect(snap0[`k${SNAPSHOT_CHUNK_SIZE + 2}`]).toBe(SNAPSHOT_CHUNK_SIZE + 2);
    // Unchanged keys in both chunks stay intact
    expect(update1!.state.k0).toBe(0);
    expect(update1!.state[`k${SNAPSHOT_CHUNK_SIZE + 7}`]).toBe(SNAPSHOT_CHUNK_SIZE + 7);

    // NaN equality via Object.is
    const nanTable = createChunkedSnapshotTable({ metric: Number.NaN, label: 'a' });
    expect(nanTable.getInitialState().metric).toBeNaN();
    expect(nanTable.apply({ metric: Number.NaN })).toBeNull();
  });
});

describe('createChunkedStore', () => {
  it('notifies only listeners subscribed to changed keys and deduplicates multi-key listeners', () => {
    const store = createChunkedStore({ a: 1, b: 2, c: 3 });

    const aListener = vi.fn();
    const bListener = vi.fn();
    const abListener = vi.fn();
    const globalListener = vi.fn();

    const unsubA = store.subscribeKeys(['a'], aListener);
    store.subscribeKeys(['b'], bListener);
    store.subscribeKeys(['a', 'b'], abListener);
    store.subscribe(globalListener);

    // No-op update notifies nobody
    expect(store.setState({ a: 1 })).toEqual([]);
    expect(store.setState(() => null)).toEqual([]);
    expect(aListener).not.toHaveBeenCalled();
    expect(globalListener).not.toHaveBeenCalled();

    // Changing only 'a' notifies aListener & abListener, NOT bListener
    const changed1 = store.setState({ a: 10 });
    expect(changed1).toEqual(['a']);
    expect(aListener).toHaveBeenCalledTimes(1);
    expect(abListener).toHaveBeenCalledTimes(1);
    expect(bListener).toHaveBeenCalledTimes(0);
    expect(globalListener).toHaveBeenCalledTimes(1);

    // Changing both 'a' and 'b' invokes abListener ONCE (deduplicated)
    const changed2 = store.setState((prev) => ({ a: prev.a + 1, b: prev.b + 1 }));
    expect(changed2).toEqual(['a', 'b']);
    expect(aListener).toHaveBeenCalledTimes(2);
    expect(bListener).toHaveBeenCalledTimes(1);
    expect(abListener).toHaveBeenCalledTimes(2);
    expect(globalListener).toHaveBeenCalledTimes(2);
    expect(globalListener.mock.calls[1]?.[2]).toEqual(['a', 'b']);

    // Unsubscribe stops further notifications
    unsubA();
    store.setState({ a: 99 });
    expect(aListener).toHaveBeenCalledTimes(2);
    expect(abListener).toHaveBeenCalledTimes(3);
  });
});

describe('recordTransitions (O(1) changed-ID scoping)', () => {
  it('patches and replaces record entries with structural sharing and O(1) changed ID metadata', () => {
    const initial: Record<string, { v: number }> = {
      a: { v: 1 },
      b: { v: 2 },
    };

    // No-op patch returns exact same reference
    expect(patchRecordEntries(initial, { a: initial.a })).toBe(initial);
    expect(patchRecordEntries(initial, { missing: undefined })).toBe(initial);

    // Patch adds 'c', updates 'a', deletes 'b'
    const nextA = { v: 10 };
    const nextC = { v: 3 };
    const patched = patchRecordEntries(initial, { a: nextA, b: undefined, c: nextC });
    expect(patched).not.toBe(initial);
    expect(patched).toEqual({ a: nextA, c: nextC });
    expect([...getRecordChangedIds(initial, patched)].sort()).toEqual(['a', 'b', 'c']);

    // Replace identical entries returns same reference
    expect(replaceRecordEntries(patched, { a: nextA, c: nextC })).toBe(patched);

    // Replace changing 'c' and dropping 'a'
    const replaced = replaceRecordEntries(patched, { c: { v: 30 }, d: { v: 4 } });
    expect([...getRecordChangedIds(patched, replaced)].sort()).toEqual(['a', 'c', 'd']);

    // Fallback diff when records were created without patchRecordEntries
    const manualPrev = { x: 1, y: 2 };
    const manualNext = { x: 1, y: 9, z: 3 };
    expect([...getRecordChangedIds(manualPrev, manualNext)].sort()).toEqual(['y', 'z']);
  });

  it('dispatches subscribeRecordEntry to ONLY the single modified entry among 100 entries', () => {
    const store = createWorkbenchStore();
    const initialActivity: Record<string, WorkbenchSessionActivity> = {};
    for (let i = 0; i < 100; i += 1) {
      const key = `node-1/sess-${i}`;
      initialActivity[key] = {
        key,
        nodeId: 'node-1',
        sessionId: `sess-${i}`,
        status: 'idle',
      };
    }
    store.setState({ activityByKey: initialActivity });

    const spies = Array.from({ length: 100 }, () => vi.fn());
    const unsubs = spies.map((spy, i) =>
      subscribeRecordEntry(store, 'activityByKey', `node-1/sess-${i}`, spy),
    );

    // Patch ONLY entry #42
    patchWorkbenchActivity(store, {
      'node-1/sess-42': {
        key: 'node-1/sess-42',
        nodeId: 'node-1',
        sessionId: 'sess-42',
        status: 'running',
      },
    });

    expect(spies[42]).toHaveBeenCalledTimes(1);
    let otherInvocations = 0;
    for (let i = 0; i < 100; i += 1) {
      if (i !== 42) otherInvocations += spies[i].mock.calls.length;
    }
    expect(otherInvocations).toBe(0);

    // Deleting entry #42 notifies only #42
    patchWorkbenchActivity(store, { 'node-1/sess-42': undefined });
    expect(spies[42]).toHaveBeenCalledTimes(2);

    // Unsubscribing all cleans up the underlying field subscription cleanly
    for (const unsub of unsubs) unsub();
    patchWorkbenchActivity(store, {
      'node-1/sess-1': {
        key: 'node-1/sess-1',
        nodeId: 'node-1',
        sessionId: 'sess-1',
        status: 'waiting',
      },
    });
    expect(spies[1]).toHaveBeenCalledTimes(0);
  });
});

describe('workbenchStore action helpers', () => {
  it('supports node, project, session, activity, route, and capped toast helpers', () => {
    const store = createWorkbenchStore();

    const node1: WorkbenchMachineSummary = { id: 'n1', name: 'Linux', online: true };
    const node2: WorkbenchMachineSummary = { id: 'n2', name: 'Mac', online: false };
    patchWorkbenchNodes(store, { n1: node1, n2: node2 });
    expect(store.getState().nodeIds).toEqual(['n1', 'n2']);

    // Replace with identical array is a no-op (state reference unchanged)
    const beforeReplace = store.getState();
    replaceWorkbenchNodes(store, [node1, node2]);
    expect(store.getState()).toBe(beforeReplace);

    replaceWorkbenchNodes(store, [node2]);
    expect(store.getState().nodeIds).toEqual(['n2']);
    expect(store.getState().nodesById.n1).toBeUndefined();

    const projectA: WorkbenchProject = { id: 'p1', name: 'Alpha', directories: [] };
    const projectB: WorkbenchProject = { id: 'p2', name: 'Beta', directories: [] };
    patchWorkbenchProjects(store, { p1: projectA });
    expect(store.getState().projectIds).toEqual(['p1']);
    replaceWorkbenchProjects(store, [projectA, projectB]);
    expect(store.getState().projectIds).toEqual(['p1', 'p2']);

    patchWorkbenchSessions(store, {
      'n2/s1': { key: 'n2/s1', nodeId: 'n2', sessionId: 's1', title: 'Hello' },
    });
    expect(store.getState().sessionKeys).toEqual(['n2/s1']);

    // Updating an existing session keeps sessionKeys reference unchanged
    const keysRef = store.getState().sessionKeys;
    patchWorkbenchSessions(store, {
      'n2/s1': { key: 'n2/s1', nodeId: 'n2', sessionId: 's1', title: 'Updated' },
    });
    expect(store.getState().sessionKeys).toBe(keysRef);

    setWorkbenchRoute(store, { kind: 'project', projectId: 'p1', tab: 'automations' });
    expect(store.getState().activeRoute).toEqual({
      kind: 'project',
      projectId: 'p1',
      tab: 'automations',
    });

    // Toast cap at 5 + dismiss
    const toastIds: string[] = [];
    for (let i = 0; i < 7; i += 1) {
      toastIds.push(pushWorkbenchToast(store, `Toast ${i}`, 'info'));
    }
    expect(store.getState().toasts).toHaveLength(5);
    expect(store.getState().toasts.map((t) => t.message)).toEqual([
      'Toast 2',
      'Toast 3',
      'Toast 4',
      'Toast 5',
      'Toast 6',
    ]);

    dismissWorkbenchToast(store, toastIds[4]);
    expect(store.getState().toasts).toHaveLength(4);
    expect(store.getState().toasts.some((t) => t.id === toastIds[4])).toBe(false);
  });
});

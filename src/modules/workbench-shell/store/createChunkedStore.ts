import { createChunkedSnapshotTable } from '@/modules/workbench-shell/store/chunkedSnapshot';

export type StoreListener<S extends Record<string, unknown>> = (
  state: S,
  prevState: S,
  changedKeys: readonly (keyof S)[],
) => void;

export type KeyListener = () => void;

export type StateUpdater<S extends Record<string, unknown>> =
  | Partial<S>
  | ((state: S) => Partial<S> | null | undefined | void);

export type ChunkedStore<S extends Record<string, unknown>> = {
  getState: () => S;
  getInitialState: () => S;
  setState: (updater: StateUpdater<S>) => readonly (keyof S)[];
  subscribe: (listener: StoreListener<S>) => () => void;
  subscribeKeys: (keys: readonly (keyof S)[], listener: KeyListener) => () => void;
};

/**
 * Zero-dependency key-indexed store backed by a 32-slot copy-on-write snapshot
 * table. `subscribeKeys` registers directly into per-key listener buckets so
 * unrelated state updates never execute irrelevant selectors or listeners.
 */
export function createChunkedStore<S extends Record<string, unknown>>(
  initialState: S,
): ChunkedStore<S> {
  const table = createChunkedSnapshotTable(initialState);
  const globalListeners = new Set<StoreListener<S>>();
  const keyListeners = new Map<keyof S, Set<KeyListener>>();

  const subscribe = (listener: StoreListener<S>): (() => void) => {
    globalListeners.add(listener);
    return () => {
      globalListeners.delete(listener);
    };
  };

  const subscribeKeys = (keys: readonly (keyof S)[], listener: KeyListener): (() => void) => {
    const uniqueKeys = [...new Set(keys)];
    for (const key of uniqueKeys) {
      let bucket = keyListeners.get(key);
      if (!bucket) {
        bucket = new Set();
        keyListeners.set(key, bucket);
      }
      bucket.add(listener);
    }
    return () => {
      for (const key of uniqueKeys) {
        const bucket = keyListeners.get(key);
        if (!bucket) continue;
        bucket.delete(listener);
        if (bucket.size === 0) {
          keyListeners.delete(key);
        }
      }
    };
  };

  const setState = (updater: StateUpdater<S>): readonly (keyof S)[] => {
    const current = table.getState();
    const partial = typeof updater === 'function' ? updater(current) : updater;
    if (!partial || typeof partial !== 'object') {
      return [];
    }

    const update = table.apply(partial);
    if (!update) {
      return [];
    }

    const { state, prevState, changedKeys } = update;

    if (changedKeys.length === 1) {
      const bucket = keyListeners.get(changedKeys[0]);
      if (bucket) {
        for (const listener of [...bucket]) {
          listener();
        }
      }
    } else {
      const notified = new Set<KeyListener>();
      for (const key of changedKeys) {
        const bucket = keyListeners.get(key);
        if (!bucket) continue;
        for (const listener of bucket) {
          notified.add(listener);
        }
      }
      for (const listener of notified) {
        listener();
      }
    }

    if (globalListeners.size > 0) {
      for (const listener of [...globalListeners]) {
        listener(state, prevState, changedKeys);
      }
    }

    return changedKeys;
  };

  return {
    getState: table.getState,
    getInitialState: table.getInitialState,
    setState,
    subscribe,
    subscribeKeys,
  };
}

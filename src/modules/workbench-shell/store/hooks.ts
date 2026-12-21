import { useCallback, useContext, useRef } from 'react';

import { subscribeRecordEntry } from '@/modules/workbench-shell/store/recordTransitions';
import {
  WorkbenchStateViewContext,
  useViewExternalStore,
} from '@/modules/workbench-shell/store/stateView';
import type { WorkbenchStateView } from '@/modules/workbench-shell/store/stateView';
import { WorkbenchStoreContext } from '@/modules/workbench-shell/store/workbenchStore';
import type { WorkbenchStore, WorkbenchStoreState } from '@/modules/workbench-shell/store/workbenchStore';

export type RecordFieldKey<S extends Record<string, unknown>> = {
  [K in keyof S]: S[K] extends Readonly<Record<string, unknown>> ? K : never;
}[keyof S];

export type RecordFieldValue<
  S extends Record<string, unknown>,
  K extends RecordFieldKey<S>,
> = S[K] extends Readonly<Record<string, infer V>> ? V : never;

/** Returns the live WorkbenchStore from context; throws outside WorkbenchStoreContext. */
export function useWorkbenchStore(): WorkbenchStore {
  const store = useContext(WorkbenchStoreContext);
  if (!store) {
    throw new Error('useWorkbenchStore must be used within a WorkbenchStoreContext.Provider');
  }
  return store;
}

/** Returns the active (or paused) WorkbenchStateView if mounted inside one, else null. */
export function useWorkbenchStateView(): WorkbenchStateView<WorkbenchStoreState> | null {
  return useContext(WorkbenchStateViewContext) as WorkbenchStateView<WorkbenchStoreState> | null;
}

/**
 * Subscribes strictly to a single top-level key of `WorkbenchStoreState`.
 * Pause-aware via `useViewExternalStore`.
 */
export function useWorkbenchKey<K extends keyof WorkbenchStoreState>(
  key: K,
): WorkbenchStoreState[K] {
  const store = useWorkbenchStore();
  const view = useWorkbenchStateView();
  const subscribe = useCallback(
    (onStoreChange: () => void) => store.subscribeKeys([key], onStoreChange),
    [key, store],
  );
  const getSnapshot = useCallback(
    () => (view ?? store).getState()[key],
    [key, store, view],
  );
  return useViewExternalStore(subscribe, getSnapshot);
}

/**
 * Subscribes to a fixed set of top-level keys and derives a value with `selector`.
 * Only runs `selector` when one of `keys` actually changed, and avoids re-rendering
 * when `isEqual` (default `Object.is`) considers the selected output unchanged.
 */
export function useWorkbenchFields<K extends keyof WorkbenchStoreState, T>(
  keys: readonly K[],
  selector: (state: WorkbenchStoreState) => T,
  isEqual: (left: T, right: T) => boolean = Object.is,
): T {
  const store = useWorkbenchStore();
  const view = useWorkbenchStateView();
  const keysSignature = keys.join('\0');

  const cachedRef = useRef<{
    hasValue: boolean;
    state: WorkbenchStoreState | null;
    selector: ((state: WorkbenchStoreState) => T) | null;
    value: T;
  }>({
    hasValue: false,
    state: null,
    selector: null,
    value: undefined as T,
  });

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      const subscribedKeys = keysSignature ? (keysSignature.split('\0') as K[]) : [];
      return store.subscribeKeys(subscribedKeys, onStoreChange);
    },
    [keysSignature, store],
  );

  const getSnapshot = useCallback((): T => {
    const state = (view ?? store).getState();
    const cached = cachedRef.current;
    if (cached.hasValue && cached.state === state && cached.selector === selector) {
      return cached.value;
    }
    const next = selector(state);
    if (cached.hasValue && isEqual(cached.value, next)) {
      cachedRef.current = { hasValue: true, state, selector, value: cached.value };
      return cached.value;
    }
    cachedRef.current = { hasValue: true, state, selector, value: next };
    return next;
  }, [isEqual, selector, store, view]);

  return useViewExternalStore(subscribe, getSnapshot);
}

/**
 * O(1) per-entry subscription for normalized `Record<string, V>` store fields
 * (`nodesById`, `projectsById`, `sessionsByKey`, `activityByKey`, etc.).
 *
 * When 1 entry in a 100-entry sidebar changes via `patchRecordEntries`, ONLY
 * that entry's component callback runs — 0 selector calls and 0 renders occur
 * for the other 99 entries.
 */
export function useWorkbenchEntry<K extends RecordFieldKey<WorkbenchStoreState>>(
  field: K,
  id: string,
): RecordFieldValue<WorkbenchStoreState, K> | undefined {
  const store = useWorkbenchStore();
  const view = useWorkbenchStateView();
  const subscribe = useCallback(
    (onStoreChange: () => void) => subscribeRecordEntry(store, field, id, onStoreChange),
    [field, id, store],
  );
  const getSnapshot = useCallback(
    () =>
      ((view ?? store).getState()[field] as Readonly<Record<string, RecordFieldValue<WorkbenchStoreState, K>>>)[id],
    [field, id, store, view],
  );
  return useViewExternalStore(subscribe, getSnapshot);
}

/**
 * O(1) per-entry subscription with a derived selector.
 */
export function useWorkbenchEntrySelector<K extends RecordFieldKey<WorkbenchStoreState>, T>(
  field: K,
  id: string,
  selector: (entry: RecordFieldValue<WorkbenchStoreState, K> | undefined) => T,
  isEqual: (left: T, right: T) => boolean = Object.is,
): T {
  const store = useWorkbenchStore();
  const view = useWorkbenchStateView();

  const cachedRef = useRef<{
    hasValue: boolean;
    entry: RecordFieldValue<WorkbenchStoreState, K> | undefined;
    selector: ((entry: RecordFieldValue<WorkbenchStoreState, K> | undefined) => T) | null;
    value: T;
  }>({
    hasValue: false,
    entry: undefined,
    selector: null,
    value: undefined as T,
  });

  const subscribe = useCallback(
    (onStoreChange: () => void) => subscribeRecordEntry(store, field, id, onStoreChange),
    [field, id, store],
  );

  const getSnapshot = useCallback((): T => {
    const entry = (
      (view ?? store).getState()[field] as Readonly<Record<string, RecordFieldValue<WorkbenchStoreState, K>>>
    )[id];
    const cached = cachedRef.current;
    if (cached.hasValue && Object.is(cached.entry, entry) && cached.selector === selector) {
      return cached.value;
    }
    const next = selector(entry);
    if (cached.hasValue && isEqual(cached.value, next)) {
      cachedRef.current = { hasValue: true, entry, selector, value: cached.value };
      return cached.value;
    }
    cachedRef.current = { hasValue: true, entry, selector, value: next };
    return next;
  }, [field, id, isEqual, selector, store, view]);

  return useViewExternalStore(subscribe, getSnapshot);
}

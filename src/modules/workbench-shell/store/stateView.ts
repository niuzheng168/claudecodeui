import { createContext, useCallback, useContext, useRef, useSyncExternalStore } from 'react';

import type { ChunkedStore, KeyListener, StoreListener } from '@/modules/workbench-shell/store/createChunkedStore';

export type WorkbenchStateView<S extends Record<string, unknown>> = {
  readonly isPaused: boolean;
  getState: () => S;
  subscribe: (listener: StoreListener<S>) => () => void;
  subscribeKeys: (keys: readonly (keyof S)[], listener: KeyListener) => () => void;
  getLiveStore: () => ChunkedStore<S>;
};

const noopUnsubscribe = () => {};
const subscribeNothing = (): (() => void) => noopUnsubscribe;

/**
 * Live state view that delegates directly to `store`.
 */
export function createLiveStateView<S extends Record<string, unknown>>(
  store: ChunkedStore<S>,
): WorkbenchStateView<S> {
  return {
    isPaused: false,
    getState: store.getState,
    subscribe: store.subscribe,
    subscribeKeys: store.subscribeKeys,
    getLiveStore: () => store,
  };
}

/**
 * Paused state view for retained background workspace slots.
 * Freezes the snapshot captured at pause time and drops all subscriptions so
 * background streaming updates trigger 0 React renders. Switching the slot's
 * context provider back to `createLiveStateView(store)` resumes and catches up
 * in a single synchronous commit.
 */
export function createPausedStateView<S extends Record<string, unknown>>(
  store: ChunkedStore<S>,
): WorkbenchStateView<S> {
  const frozenSnapshot = store.getState();
  return {
    isPaused: true,
    getState: () => frozenSnapshot,
    subscribe: () => noopUnsubscribe,
    subscribeKeys: () => noopUnsubscribe,
    getLiveStore: () => store,
  };
}

export type WorkbenchStateViewContextValue = {
  readonly isPaused: boolean;
  getState: () => Record<string, unknown>;
  getLiveStore: () => unknown;
};

export const WorkbenchStateViewContext = createContext<WorkbenchStateViewContextValue | null>(null);

/**
 * Pause-aware wrapper around `useSyncExternalStore`.
 *
 * When rendered inside a paused `WorkbenchStateViewContext` (backgrounded
 * retained workspace slot), switches to `subscribeNothing` and returns the
 * frozen snapshot captured before pausing — guaranteeing 0 React renders while
 * paused and a single catch-up commit upon resuming.
 */
export function useViewExternalStore<T>(
  subscribe: (onStoreChange: () => void) => () => void,
  getSnapshot: () => T,
  getServerSnapshot?: () => T,
): T {
  const view = useContext(WorkbenchStateViewContext);
  const paused = Boolean(view?.isPaused);
  const frozenRef = useRef<{ initialized: boolean; value: T }>({
    initialized: false,
    value: undefined as T,
  });

  const effectiveSubscribe = useCallback(
    (onStoreChange: () => void) => (paused ? subscribeNothing() : subscribe(onStoreChange)),
    [paused, subscribe],
  );

  const effectiveGetSnapshot = useCallback(() => {
    if (paused && frozenRef.current.initialized) {
      return frozenRef.current.value;
    }
    const next = getSnapshot();
    frozenRef.current = { initialized: true, value: next };
    return next;
  }, [getSnapshot, paused]);

  return useSyncExternalStore(
    effectiveSubscribe,
    effectiveGetSnapshot,
    getServerSnapshot ?? effectiveGetSnapshot,
  );
}

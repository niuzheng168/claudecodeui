import type { ChunkedStore } from '@/modules/workbench-shell/store/createChunkedStore';

type TransitionRecord = {
  readonly prev: Record<string, unknown>;
  readonly changedIds: readonly string[];
};

const transitionMetadata = new WeakMap<object, TransitionRecord>();

/**
 * Applies partial entry updates/deletions (`undefined` removes a key) to an
 * immutable `Record<string, V>` and attaches `changedIds` in a WeakMap so
 * `subscribeRecordEntry` can notify only the affected IDs in O(changedIds).
 */
export function patchRecordEntries<V>(
  prev: Readonly<Record<string, V>>,
  patches: Readonly<Record<string, NoInfer<V> | undefined>>,
): Record<string, V> {
  const changedIds: string[] = [];
  let next: Record<string, V> | null = null;

  for (const id of Object.keys(patches)) {
    const value = patches[id];
    const hadKey = Object.prototype.hasOwnProperty.call(prev, id);
    const prevValue = hadKey ? prev[id] : undefined;

    if (value === undefined) {
      if (!hadKey) continue;
      if (!next) next = { ...prev };
      delete next[id];
      changedIds.push(id);
    } else {
      if (hadKey && Object.is(prevValue, value)) continue;
      if (!next) next = { ...prev };
      next[id] = value;
      changedIds.push(id);
    }
  }

  if (!next || changedIds.length === 0) {
    return prev as Record<string, V>;
  }

  transitionMetadata.set(next, {
    prev: prev as Record<string, unknown>,
    changedIds,
  });
  return next;
}

/**
 * Replaces an entire `Record<string, V>` while computing exact `changedIds`
 * against `prev` so per-entry subscribers still only fire for entries whose
 * values actually changed.
 */
export function replaceRecordEntries<V>(
  prev: Readonly<Record<string, V>>,
  nextInput: Readonly<Record<string, V>>,
): Record<string, V> {
  const changedIds: string[] = [];
  const next: Record<string, V> = {};

  for (const id of Object.keys(nextInput)) {
    const value = nextInput[id];
    next[id] = value;
    if (!Object.prototype.hasOwnProperty.call(prev, id) || !Object.is(prev[id], value)) {
      changedIds.push(id);
    }
  }
  for (const id of Object.keys(prev)) {
    if (!Object.prototype.hasOwnProperty.call(nextInput, id)) {
      changedIds.push(id);
    }
  }

  if (changedIds.length === 0) {
    return prev as Record<string, V>;
  }

  transitionMetadata.set(next, {
    prev: prev as Record<string, unknown>,
    changedIds,
  });
  return next;
}

/**
 * Returns the exact changed IDs between `prev` and `next`, using O(1) WeakMap
 * lookup when produced by `patchRecordEntries` or `replaceRecordEntries`.
 */
export function getRecordChangedIds(
  prev: Record<string, unknown> | undefined,
  next: Record<string, unknown> | undefined,
): readonly string[] {
  if (Object.is(prev, next)) return [];
  if (next) {
    const meta = transitionMetadata.get(next);
    if (meta && meta.prev === prev) {
      return meta.changedIds;
    }
  }
  const changed: string[] = [];
  const prevObj = prev ?? {};
  const nextObj = next ?? {};
  for (const id of Object.keys(nextObj)) {
    if (!Object.prototype.hasOwnProperty.call(prevObj, id) || !Object.is(prevObj[id], nextObj[id])) {
      changed.push(id);
    }
  }
  for (const id of Object.keys(prevObj)) {
    if (!Object.prototype.hasOwnProperty.call(nextObj, id)) {
      changed.push(id);
    }
  }
  return changed;
}

type FieldDispatcher = {
  listenersById: Map<string, Set<() => void>>;
  unsubscribeField: () => void;
};

const storeDispatchers = new WeakMap<object, Map<PropertyKey, FieldDispatcher>>();

function getOrCreateFieldDispatcher<S extends Record<string, unknown>>(
  store: ChunkedStore<S>,
  field: keyof S,
): FieldDispatcher {
  let byField = storeDispatchers.get(store);
  if (!byField) {
    byField = new Map();
    storeDispatchers.set(store, byField);
  }
  let dispatcher = byField.get(field);
  if (!dispatcher) {
    const listenersById = new Map<string, Set<() => void>>();
    let lastValue = store.getState()[field] as Record<string, unknown> | undefined;

    const unsubscribeField = store.subscribeKeys([field], () => {
      const nextValue = store.getState()[field] as Record<string, unknown> | undefined;
      const changedIds = getRecordChangedIds(lastValue, nextValue);
      lastValue = nextValue;

      for (const id of changedIds) {
        const bucket = listenersById.get(id);
        if (!bucket) continue;
        for (const listener of [...bucket]) {
          listener();
        }
      }
    });

    dispatcher = { listenersById, unsubscribeField };
    byField.set(field, dispatcher);
  }
  return dispatcher;
}

/**
 * Registers a per-ID listener on a `Record<string, V>` store field.
 * Uses ONE shared field-level subscription per `(store, field)` and dispatches
 * directly to the changed ID's listener bucket — O(1) per changed entry so
 * updating 1 row in a 100-row sidebar runs 0 callbacks on the other 99 rows.
 */
export function subscribeRecordEntry<
  S extends Record<string, unknown>,
  K extends keyof S,
>(
  store: ChunkedStore<S>,
  field: K,
  id: string,
  listener: () => void,
): () => void {
  const dispatcher = getOrCreateFieldDispatcher(store, field);
  let bucket = dispatcher.listenersById.get(id);
  if (!bucket) {
    bucket = new Set();
    dispatcher.listenersById.set(id, bucket);
  }
  bucket.add(listener);

  return () => {
    const currentBucket = dispatcher.listenersById.get(id);
    if (!currentBucket) return;
    currentBucket.delete(listener);
    if (currentBucket.size === 0) {
      dispatcher.listenersById.delete(id);
    }
    if (dispatcher.listenersById.size === 0) {
      dispatcher.unsubscribeField();
      storeDispatchers.get(store)?.delete(field);
    }
  };
}

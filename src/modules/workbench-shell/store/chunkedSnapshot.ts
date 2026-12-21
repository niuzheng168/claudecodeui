/**
 * 32-slot copy-on-write snapshot table (inspired by VS Code's chunked state
 * snapshots). Writes copy only the touched 32-key chunk(s) and return the
 * exact list of changed keys via `Object.is`, keeping per-write cost O(k).
 */

export const SNAPSHOT_CHUNK_SIZE = 32;

export type ChunkedSnapshotUpdate<S extends Record<string, unknown>> = {
  readonly state: S;
  readonly prevState: S;
  readonly changedKeys: readonly (keyof S)[];
};

export type ChunkedSnapshotTable<S extends Record<string, unknown>> = {
  getState: () => S;
  getInitialState: () => S;
  apply: (partial: Partial<S>) => ChunkedSnapshotUpdate<S> | null;
};

export function createChunkedSnapshotTable<S extends Record<string, unknown>>(
  initialState: S,
): ChunkedSnapshotTable<S> {
  const keys = Object.keys(initialState) as Array<keyof S>;
  const keyToIndex = new Map<keyof S, number>();
  const chunkCount = Math.max(1, Math.ceil(keys.length / SNAPSHOT_CHUNK_SIZE));
  let chunks: unknown[][] = Array.from({ length: chunkCount }, () => []);

  keys.forEach((key, index) => {
    keyToIndex.set(key, index);
    const chunkIndex = Math.floor(index / SNAPSHOT_CHUNK_SIZE);
    const slotIndex = index % SNAPSHOT_CHUNK_SIZE;
    chunks[chunkIndex][slotIndex] = initialState[key];
  });

  const frozenInitial = { ...initialState } as S;
  let currentSnapshot = frozenInitial;

  const readChunkValue = (index: number): unknown => {
    const chunkIndex = Math.floor(index / SNAPSHOT_CHUNK_SIZE);
    const slotIndex = index % SNAPSHOT_CHUNK_SIZE;
    return chunks[chunkIndex][slotIndex];
  };

  const apply = (partial: Partial<S>): ChunkedSnapshotUpdate<S> | null => {
    const changedKeys: Array<keyof S> = [];
    let nextChunks: unknown[][] | null = null;
    const copiedChunkIndexes = new Set<number>();

    for (const rawKey of Object.keys(partial) as Array<keyof S>) {
      const index = keyToIndex.get(rawKey);
      if (index === undefined) continue;
      const nextValue = partial[rawKey];
      const prevValue = readChunkValue(index);
      if (Object.is(prevValue, nextValue)) continue;

      if (!nextChunks) {
        nextChunks = chunks.slice();
      }
      const chunkIndex = Math.floor(index / SNAPSHOT_CHUNK_SIZE);
      if (!copiedChunkIndexes.has(chunkIndex)) {
        nextChunks[chunkIndex] = chunks[chunkIndex].slice();
        copiedChunkIndexes.add(chunkIndex);
      }
      nextChunks[chunkIndex][index % SNAPSHOT_CHUNK_SIZE] = nextValue;
      changedKeys.push(rawKey);
    }

    if (changedKeys.length === 0 || !nextChunks) {
      return null;
    }

    const prevState = currentSnapshot;
    chunks = nextChunks;

    const nextSnapshot = { ...prevState };
    for (const key of changedKeys) {
      const index = keyToIndex.get(key)!;
      nextSnapshot[key] = readChunkValue(index) as S[keyof S];
    }
    currentSnapshot = nextSnapshot;

    return {
      state: currentSnapshot,
      prevState,
      changedKeys,
    };
  };

  return {
    getState: () => currentSnapshot,
    getInitialState: () => frozenInitial,
    apply,
  };
}

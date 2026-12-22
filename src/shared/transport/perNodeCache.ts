import type { NodeApiClient } from '@/shared/api';

/**
 * A module-level cache with one value per machine, made the first time that
 * machine's client asks. Several machines share this page in the Unified React
 * Shell, so a cache of what a node answered must never be read for another one.
 */
export function createPerNodeCache<T>(create: (api: NodeApiClient) => T): (api: NodeApiClient) => T {
  const values = new WeakMap<NodeApiClient, T>();
  return (api) => {
    if (!values.has(api)) values.set(api, create(api));
    return values.get(api)!;
  };
}

import { createContext, useContext } from 'react';

import type { NodeApiClient } from '@/shared/api';
import { getStandaloneNodeTransport } from '@/shared/transport/createNodeTransport';
import type { NodeTransport, NodeTransportRegistry } from '@/shared/transport/types';

export const NodeTransportContext = createContext<NodeTransport | null>(null);
export const NodeTransportRegistryContext = createContext<NodeTransportRegistry | null>(null);

/**
 * Returns the active node's transport. Falls back to `getStandaloneNodeTransport()`
 * when rendered outside a `NodeTransportProvider` (standalone mode & legacy tests).
 */
export function useNodeTransport(): NodeTransport {
  const transport = useContext(NodeTransportContext);
  return transport ?? getStandaloneNodeTransport();
}

/**
 * Returns the multi-node transport registry in Unified Shell, or null in standalone mode.
 */
export function useNodeTransportRegistry(): NodeTransportRegistry | null {
  return useContext(NodeTransportRegistryContext);
}

/**
 * Convenience hook returning the typed CloudCLI API client bound to the active node.
 */
export function useNodeApi(): NodeApiClient {
  return useNodeTransport().api;
}

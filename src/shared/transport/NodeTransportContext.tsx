import type { ReactNode } from 'react';

import {
  NodeTransportContext,
  NodeTransportRegistryContext,
} from '@/shared/transport/nodeTransportHooks';
import type { NodeTransport, NodeTransportRegistry } from '@/shared/transport/types';

export type NodeTransportProviderProps = {
  transport: NodeTransport;
  children: ReactNode;
};

export function NodeTransportProvider({ transport, children }: NodeTransportProviderProps) {
  return (
    <NodeTransportContext.Provider value={transport}>
      {children}
    </NodeTransportContext.Provider>
  );
}

export type NodeTransportRegistryProviderProps = {
  registry: NodeTransportRegistry;
  children: ReactNode;
};

export function NodeTransportRegistryProvider({
  registry,
  children,
}: NodeTransportRegistryProviderProps) {
  return (
    <NodeTransportRegistryContext.Provider value={registry}>
      {children}
    </NodeTransportRegistryContext.Provider>
  );
}

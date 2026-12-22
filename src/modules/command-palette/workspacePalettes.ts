import { useCallback, useSyncExternalStore } from 'react';

import type { NodeId, NodeTransport } from '@/shared/transport';
import type { AppTab, Project } from '@/shared/types';

/** What the unified shell's palette can do in one machine's mounted workspace, which has no palette of its own there. */
export type WorkspacePalette = {
  transport: NodeTransport;
  project: Project | null;
  showTab: (tab: AppTab) => void;
  openFile: (path: string) => void;
  openSettings: (tab?: string) => void;
};

const palettes = new Map<NodeId, WorkspacePalette>();
const listeners = new Set<() => void>();

const notify = () => listeners.forEach((listener) => listener());

/** Offers a workspace to the shell's palette until the returned function is called. */
export function publishWorkspacePalette(palette: WorkspacePalette): () => void {
  const { nodeId } = palette.transport;
  palettes.set(nodeId, palette);
  notify();
  return () => {
    if (palettes.get(nodeId) !== palette) return;
    palettes.delete(nodeId);
    notify();
  };
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** The machine's mounted workspace; null while there is none. */
export function useWorkspacePalette(nodeId: NodeId | null): WorkspacePalette | null {
  const getSnapshot = useCallback(() => (nodeId ? palettes.get(nodeId) ?? null : null), [nodeId]);
  return useSyncExternalStore(subscribe, getSnapshot);
}

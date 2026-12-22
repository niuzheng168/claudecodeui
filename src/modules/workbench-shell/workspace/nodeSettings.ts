import type { NodeId } from '@/shared/transport';

type OpenNodeSettingsListener = (nodeId: NodeId, tab: string) => void;

const listeners = new Set<OpenNodeSettingsListener>();

/**
 * Opens a machine's settings dialog over the page on screen, whichever that is:
 * `RetainedWorkspaceHost` mounts the machine's workspace when it was not opened
 * yet. `tab` is one of the dialog's pages (`agents`, `appearance`, `plugins`…).
 */
export function openNodeSettings(nodeId: NodeId, tab = 'agents'): void {
  listeners.forEach((listener) => listener(nodeId, tab));
}

/** RetainedWorkspaceHost carries the requests out. */
export function onOpenNodeSettings(listener: OpenNodeSettingsListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

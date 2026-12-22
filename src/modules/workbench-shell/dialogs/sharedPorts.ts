import type { GrantPreviews } from '@/modules/workbench-shell/api/portalApi';
import { PREVIEW_DURATIONS, parsePreviewPorts, previewExpiry } from '@/modules/workbench-shell/model/sharedModel';

/** 8 小时, an index in `PREVIEW_DURATIONS`. */
export const DEFAULT_PORTS_DURATION = 1;
export const PORTS_PLACEHOLDER = '端口，如 5173, 8000；不共享就留空';

/**
 * The grant API's `previews` for what a port field and its duration say, null for
 * no ports; throws what is wrong with the ports. Used by the share dialog and its port editor.
 */
export function readSharedPorts(text: string, duration: number, grantExpiresAt: string | null | undefined): GrantPreviews | null {
  const { ports, error } = parsePreviewPorts(text);
  if (error) throw new Error(error);
  if (!ports.length) return null;
  const [, hours] = PREVIEW_DURATIONS[duration];
  return { ports, expiresAt: previewExpiry(hours, grantExpiresAt) };
}

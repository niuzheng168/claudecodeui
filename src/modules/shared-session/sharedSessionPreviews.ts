import type { SharedSessionPreviews } from '@/shared/types';

const PORT = /^[1-9]\d{0,4}s?$/;
const ADDRESS_NODE = /^codey:\/\/(n-[a-f0-9]{24})\//;

/** The grant's `previews` as the Portal sends them, or null when it shares no ports (or sends something else). */
export function readSharedSessionPreviews(value: unknown): SharedSessionPreviews | null {
  if (!value || typeof value !== 'object') {
    return null;
  }
  const input = value as { ports?: unknown; expiresAt?: unknown };
  const ports = Array.isArray(input.ports)
    ? input.ports.filter((port): port is string => typeof port === 'string' && PORT.test(port))
    : [];
  if (!ports.length) {
    return null;
  }
  return { ports, expiresAt: typeof input.expiresAt === 'string' && input.expiresAt ? input.expiresAt : null };
}

/** The shared ports while they still are; none once their time is up. */
export function activeSharedPreviewPorts(previews: SharedSessionPreviews | null, now = Date.now()): string[] {
  if (!previews) {
    return [];
  }
  const until = previews.expiresAt ? Date.parse(previews.expiresAt) : Number.POSITIVE_INFINITY;
  return until > now ? previews.ports : [];
}

/** The Portal address that opens a shared port (`"9445s"`: HTTPS) of the session's machine; null without the session's address. */
export function sharedPreviewHref(address: string | null, port: string): string | null {
  const nodeId = address ? ADDRESS_NODE.exec(address)?.[1] : undefined;
  return nodeId ? `/preview/${nodeId}/${port}/` : null;
}

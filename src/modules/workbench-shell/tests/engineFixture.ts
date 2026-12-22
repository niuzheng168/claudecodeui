import { vi } from 'vitest';

import { createPortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import { createWorkbenchStore } from '@/modules/workbench-shell/store';
import type { WorkbenchRoute } from '@/modules/workbench-shell/store';
import { createWorkbenchEngine } from '@/modules/workbench-shell/sync/createWorkbenchEngine';
import { createNodeApi } from '@/shared/api';
import type { NodeTransport, NodeTransportRegistry } from '@/shared/transport';

export const NODE_A = `n-${'a'.repeat(24)}`;
export const NODE_B = `n-${'b'.repeat(24)}`;

type Handler = (request: { method: string; url: URL; body: unknown }) => unknown;
export type Call = { where: string; method: string; path: string; body: unknown };

/** An answer other than 200. */
export class Refusal {
  constructor(readonly status: number, readonly body: unknown = { error: 'refused' }) {}
}

export type FakeSession = { id: string; summary?: string; provider?: string; [key: string]: unknown };

/** A directory as a machine lists it. */
export function listedProject(projectId: string, fullPath: string, sessions: FakeSession[], extra: Record<string, unknown> = {}) {
  return {
    projectId,
    fullPath,
    displayName: fullPath.split('/').pop(),
    sessions: sessions.map((session) => ({ provider: 'codex', lastActivity: '2026-12-22T10:00:00.000Z', ...session })),
    sessionMeta: { hasMore: false, total: sessions.length },
    ...extra,
  };
}

type NetworkOptions = {
  portal?: Record<string, unknown>;
  machines?: Record<string, Record<string, unknown>>;
};

/**
 * A pretended Portal and its machines. `portal` and `machines` answer by
 * `METHOD path` (without its query), else 404.
 */
export function createFakeNetwork({ portal = {}, machines = {} }: NetworkOptions = {}) {
  const calls: Call[] = [];
  const answers: Record<string, Record<string, unknown>> = {
    portal: {
      'GET /api/cloudcli/nodes': {
        nodes: Object.keys(machines).map((id, index) => ({
          id, name: `machine-${index + 1}`, path: `/cloudcli/${id}/`, networkMode: 'frp',
        })),
      },
      'GET /api/workbench/projects': { projects: [], sessions: [], order: {}, pins: [], unwatched: [] },
      'GET /api/workbench/activity': { now: Date.now(), nodes: [], sessions: [] },
      'GET /api/workbench/main-node': { nodeId: null, updatedAt: null },
      'GET /api/v1/messages': { items: [] },
      'GET /api/v1/grants': { items: [] },
      'PUT /api/workbench/reads': {},
      'PUT /api/workbench/activity/changes': {},
      'POST /api/workbench/sessions/sync': { sessions: [] },
      ...portal,
    },
    ...machines,
  };

  const respond = async (where: string, input: string, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input, 'http://portal.local');
    const method = init.method ?? 'GET';
    const body = typeof init.body === 'string' ? JSON.parse(init.body) as unknown : undefined;
    calls.push({ where, method, path: `${url.pathname}${url.search}`, body });
    const answer = answers[where]?.[`${method} ${url.pathname}`];
    const value = typeof answer === 'function' ? await (answer as Handler)({ method, url, body }) : answer;
    if (value === undefined) return Response.json({ error: 'Not found' }, { status: 404 });
    if (value instanceof Refusal) return Response.json(value.body, { status: value.status });
    if (value === null) return new Response(null, { status: 204 });
    return Response.json(value);
  };

  const transports = new Map<string, NodeTransport>();
  const eventListeners = new Set<(nodeId: string, event: never) => void>();
  const registry = {
    getTransport: (nodeId: string) => {
      const existing = transports.get(nodeId);
      if (existing) return existing;
      const fetchNode = (path: string, init?: RequestInit) => respond(nodeId, path, init);
      const transport = {
        nodeId,
        fetch: fetchNode,
        api: createNodeApi(fetchNode as typeof fetch, (path) => path, { isPortalSso: true }),
        runBuffer: { hasRunningOrWaiting: () => false },
      } as unknown as NodeTransport;
      transports.set(nodeId, transport);
      return transport;
    },
    hasTransport: (nodeId: string) => transports.has(nodeId),
    setActiveNode: () => {},
    onEvent: (listener: (nodeId: string, event: never) => void) => {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
  } as unknown as NodeTransportRegistry;
  const portalApi = createPortalApiClient({
    onUnauthorized: () => {},
    fetchFn: ((input: string, init?: RequestInit) => respond('portal', input, init)) as typeof fetch,
  });
  return {
    calls,
    answers,
    portalApi,
    registry,
    emit: (nodeId: string, event: Record<string, unknown>) => {
      for (const listener of eventListeners) listener(nodeId, event as never);
    },
    callsTo: (path: string, method?: string) =>
      calls.filter((call) => call.path.split('?')[0] === path && (!method || call.method === method)),
  };
}

/** The Workbench's engine over `createFakeNetwork`. */
export function createEngineFixture({
  route = { kind: 'overview', tab: 'activity' },
  ...options
}: NetworkOptions & { route?: WorkbenchRoute } = {}) {
  const network = createFakeNetwork(options);
  const { registry, portalApi } = network;
  const store = createWorkbenchStore({ activeRoute: route });
  const navigate = vi.fn((next: WorkbenchRoute) => store.setState({ activeRoute: next }));
  const engine = createWorkbenchEngine({
    store,
    registry,
    portalApi,
    navigate,
    logout: async () => {},
  });
  let stop: (() => void) | null = null;

  return {
    ...network,
    engine,
    actions: engine.actions,
    store,
    navigate,
    state: () => {
      engine.flush();
      return store.getState();
    },
    toasts: () => store.getState().toasts,
    /** Starts the engine and waits until every machine was listed. */
    start: async () => {
      stop = engine.start();
      await vi.waitFor(() => {
        if (store.getState().syncStatus !== 'ready') throw new Error('not ready');
      });
      engine.flush();
    },
    stop: () => stop?.(),
  };
}

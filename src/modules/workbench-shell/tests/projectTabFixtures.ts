import { vi } from 'vitest';

import { createPortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import { forgetPullRequests } from '@/modules/workbench-shell/panels/project/projectPullRequests';
import { forgetKeptState } from '@/modules/workbench-shell/panels/project/projectTabHelpers';
import type { WorkbenchMachineSummary, WorkbenchProject } from '@/modules/workbench-shell/store';
import type { NodeTransportRegistry } from '@/shared/transport';

/** What the project page's tabs are tested with: a multi-repo project on one machine and a plain directory on another. */
export const NODE_A = 'n-aaaaaaaaaaaa';
export const NODE_B = 'n-bbbbbbbbbbbb';

export const MACHINES: readonly WorkbenchMachineSummary[] = [
  { id: NODE_A, name: 'usw2', online: true, status: 'online' },
  { id: NODE_B, name: 'pve', online: true, status: 'online' },
];

export const PROJECT: WorkbenchProject = {
  id: 'p-0123456789abcdef',
  name: 'Voice Agent',
  home: 'voice-agent',
  repos: [
    { name: 'web', url: 'https://github.com/acme/web.git' },
    { name: 'service', url: 'https://github.com/acme/service.git' },
  ],
  directories: [
    { nodeId: NODE_A, path: '/home/zhn/voice-agent' },
    { nodeId: NODE_B, path: '/root/tools' },
  ],
};

export type RecordedRequest = { method: string; url: string; body: unknown };
type Answer = unknown | ((request: RecordedRequest) => unknown);

export class PortalError {
  constructor(readonly status: number, readonly message: string) {}
}

/** A Portal that answers from `routes` (`"GET /ado/intake/items"`, below the project) and records what was asked. */
export function mockPortal(routes: Record<string, Answer>) {
  const requests: RecordedRequest[] = [];
  const base = `/api/workbench/projects/${PROJECT.id}`;
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request: RecordedRequest = {
      method: init?.method ?? 'GET',
      url: String(input).replace(base, ''),
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
    };
    requests.push(request);
    const path = request.url.split('?')[0];
    const route = routes[`${request.method} ${request.url}`] ?? routes[`${request.method} ${path}`];
    const answer = typeof route === 'function' ? (route as (request: RecordedRequest) => unknown)(request) : route;
    const failed = answer instanceof PortalError;
    const status = failed ? answer.status : answer === undefined ? 404 : 200;
    return new Response(JSON.stringify(failed ? { error: answer.message } : (answer ?? { error: 'Not found' })), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  const portalApi = createPortalApiClient({ fetchFn: fetchFn as unknown as typeof fetch, onUnauthorized: vi.fn() });
  const sent = (method: string, url: string) =>
    requests.filter((request) => request.method === method && request.url.split('?')[0] === url);
  return { portalApi, requests, sent };
}

/** The user's machines, answering from `handler`; anything it leaves out is a 404. */
export function mockRegistry(handler: (nodeId: string, path: string, body: unknown) => unknown): NodeTransportRegistry {
  return {
    getTransport: (nodeId: string) => ({
      fetch: async (path: string, init?: { body?: string }) => {
        const answer = handler(nodeId, path, init?.body ? JSON.parse(init.body) : undefined);
        return new Response(JSON.stringify(answer ?? {}), { status: answer === undefined ? 404 : 200 });
      },
    }),
  } as unknown as NodeTransportRegistry;
}

export function resetTabs(): void {
  forgetKeptState();
  forgetPullRequests();
}

import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AUTH_SESSION_EXPIRED_EVENT } from '@/shared/authToken';
import {
  NodeTransportProvider,
  createNodeTransportRegistry,
  createPerNodeCache,
  useNodeTransport,
} from '@/shared/transport';
import type { NodeTransportRegistry } from '@/shared/transport';
import { readUserPreference } from '@/shared/userSettings';

// The page is the unified shell's before the stores are made.
vi.hoisted(() => {
  (window as Window & { __CODEY_WORKBENCH__?: unknown }).__CODEY_WORKBENCH__ = {};
});

/**
 * Several machines share the unified shell's page: what one's workspace reads
 * and saves is that machine's, except the language and the theme.
 */

let registry: NodeTransportRegistry;
let answer: (url: string) => Response;
const requests: Array<{ url: string; method: string; body: unknown }> = [];

const json = (value: unknown, init?: ResponseInit) => new Response(JSON.stringify(value), init);

/** The transport a component in that machine's workspace gets. */
const transportIn = (nodeId: string) => renderHook(() => useNodeTransport(), {
  wrapper: ({ children }: { children: ReactNode }) => (
    <NodeTransportProvider transport={registry.getTransport(nodeId)}>{children}</NodeTransportProvider>
  ),
}).result.current;

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  requests.length = 0;
  answer = () => json({});
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : null });
    return answer(url);
  }));
  registry = createNodeTransportRegistry({ gatewayPrefix: '/cloudcli' });
});

afterEach(() => {
  registry.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('machines on the unified shell page', () => {
  it('saves a preference on the machine it was made on, whichever is on screen when it is sent', async () => {
    const a = transportIn('n-a');
    const b = transportIn('n-b');
    registry.setActiveNode('n-a');
    a.preferences.write('claudePermissions', { allowedTools: ['Bash'] });
    registry.setActiveNode('n-b');
    await act(() => vi.advanceTimersByTimeAsync(1_000));

    expect(requests).toEqual([
      { url: '/cloudcli/n-a/api/user/preferences', method: 'PATCH', body: { claudePermissions: { allowedTools: ['Bash'] } } },
    ]);
    expect(b.preferences.read('claudePermissions', null)).toBeNull();
    expect(readUserPreference('claudePermissions', null)).toBeNull();
  });

  it('shares the theme and the language, still saved where they were picked', async () => {
    const a = transportIn('n-a');
    const b = transportIn('n-b');
    const heard = vi.fn();
    b.preferences.subscribe(heard);
    a.preferences.write('userLanguage', 'en');
    expect(b.preferences.read('userLanguage', 'zh-CN')).toBe('en');
    expect(readUserPreference('userLanguage', 'zh-CN')).toBe('en');
    expect(heard).toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(requests.map((request) => request.url)).toEqual(['/cloudcli/n-a/api/user/preferences']);
  });

  it("keeps the draft of the same project apart on each machine and saves it on its own", async () => {
    const a = transportIn('n-a');
    const b = transportIn('n-b');
    a.drafts.writeDraftText('project:dir-1', 'for a');
    registry.setActiveNode('n-b');
    b.drafts.writeDraftText('project:dir-1', 'for b');
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(a.drafts.readDraftText('project:dir-1')).toBe('for a');
    expect(requests.map(({ url, body }) => [url.split('/api/')[0], (body as { text: string }).text])).toEqual([
      ['/cloudcli/n-a', 'for a'], ['/cloudcli/n-b', 'for b'],
    ]);
  });

  it('keeps what a cache read from one machine out of another', () => {
    const cacheOf = createPerNodeCache(() => new Map<string, string>());
    cacheOf(transportIn('n-a').api).set('/work/codey', 'servers of a');
    expect(cacheOf(transportIn('n-b').api).get('/work/codey')).toBeUndefined();
    expect(cacheOf(transportIn('n-a').api).get('/work/codey')).toBe('servers of a');
  });

  it('leaves for the login only when the Portal says the login is over as well', async () => {
    const rejected = () => json({}, { status: 401, headers: { 'X-Auth-Error': 'expired' } });
    const expired = vi.fn();
    window.addEventListener(AUTH_SESSION_EXPIRED_EVENT, expired);
    const { api } = transportIn('n-a');

    answer = (url) => (url === '/portal-auth/session' ? json({ user: {} }) : rejected());
    await Promise.all([api.projects(), api.projects()]);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(requests.filter((request) => request.url === '/portal-auth/session')).toHaveLength(1);
    expect(expired).not.toHaveBeenCalled();

    answer = () => rejected();
    await api.projects();
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(expired).toHaveBeenCalledTimes(1);
    window.removeEventListener(AUTH_SESSION_EXPIRED_EVENT, expired);
  });
});

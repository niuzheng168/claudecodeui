import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { goToLogin } = vi.hoisted(() => ({ goToLogin: vi.fn() }));
vi.mock('@/shared/utils', async (load) => ({
  ...(await load<Record<string, unknown>>()),
  returnToCodeyLogin: goToLogin,
}));

import { confirmUnauthorized, logoutFromPortal, startPortalSession } from '@/modules/workbench-shell/platform';

const session = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const reload = vi.fn();
let fetchFn: ReturnType<typeof vi.fn>;
let channels: Array<{ onmessage: ((event: { data: unknown }) => void) | null; sent: unknown[]; closed: boolean }>;
let visibility: DocumentVisibilityState;

beforeEach(() => {
  vi.useFakeTimers();
  goToLogin.mockReset();
  reload.mockReset();
  channels = [];
  visibility = 'visible';
  fetchFn = vi.fn(async () => session({ authenticated: true, userId: 'u-1', username: 'ada' }));
  vi.stubGlobal('fetch', fetchFn);
  vi.stubGlobal('BroadcastChannel', class {
    onmessage = null;
    sent: unknown[] = [];
    closed = false;
    constructor() { channels.push(this); }
    postMessage(data: unknown) { this.sent.push(data); }
    close() { this.closed = true; }
  });
  vi.stubGlobal('location', { ...window.location, reload });
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('startPortalSession', () => {
  it('reports who is signed in, checks again every minute while visible, and stops', async () => {
    const onChange = vi.fn();
    const stop = startPortalSession({ onChange });
    await vi.advanceTimersByTimeAsync(0);
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u-1', username: 'ada' }));
    visibility = 'hidden';
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    visibility = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchFn).toHaveBeenCalledTimes(3);
    stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(channels[0].closed).toBe(true);
  });

  it('goes to the login page when the login ended, and nowhere when offline', async () => {
    fetchFn.mockRejectedValueOnce(new TypeError('offline'));
    const stop = startPortalSession();
    await vi.advanceTimersByTimeAsync(0);
    expect(goToLogin).not.toHaveBeenCalled();
    fetchFn.mockResolvedValueOnce(session({}, 401));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(goToLogin).toHaveBeenCalledTimes(1);
    stop();
  });

  it('reloads for another account, a page brought back, and follows the other tabs', async () => {
    const stop = startPortalSession();
    await vi.advanceTimersByTimeAsync(0);
    fetchFn.mockResolvedValueOnce(session({ userId: 'u-2' }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reload).toHaveBeenCalledTimes(1);
    channels[0].onmessage?.({ data: 'account-changed' });
    expect(reload).toHaveBeenCalledTimes(2);
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: false }));
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    expect(reload).toHaveBeenCalledTimes(3);
    channels[0].onmessage?.({ data: 'logout' });
    expect(goToLogin).toHaveBeenCalledTimes(1);
    stop();
  });
});

describe('logoutFromPortal', () => {
  it('ends the login, tells the phone and the other tabs, and goes to the login page', async () => {
    const markExplicitLogout = vi.fn();
    vi.stubGlobal('CodeyAndroid', { markExplicitLogout });
    for (const status of [200, 401]) {
      fetchFn.mockResolvedValueOnce(session({ ok: true }, status));
      await logoutFromPortal();
    }
    expect(fetchFn).toHaveBeenCalledWith('/portal-auth/logout', { method: 'POST', credentials: 'same-origin' });
    expect(markExplicitLogout).toHaveBeenCalledTimes(2);
    expect(channels.map((channel) => channel.sent)).toEqual([['logout'], ['logout']]);
    expect(goToLogin).toHaveBeenCalledTimes(2);
  });

  it('stays when the Portal refuses', async () => {
    fetchFn.mockResolvedValueOnce(session({}, 503));
    await expect(logoutFromPortal()).rejects.toThrow('退出失败，请重试');
    expect(goToLogin).not.toHaveBeenCalled();
  });
});

describe('confirmUnauthorized', () => {
  it('asks once about several refused requests, and leaves a login that holds alone', async () => {
    confirmUnauthorized();
    confirmUnauthorized();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(goToLogin).not.toHaveBeenCalled();
    fetchFn.mockResolvedValueOnce(session({}, 401));
    confirmUnauthorized();
    await vi.advanceTimersByTimeAsync(0);
    expect(goToLogin).toHaveBeenCalledTimes(1);
  });
});

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { goToLogin } = vi.hoisted(() => ({ goToLogin: vi.fn() }));
vi.mock('@/shared/utils', async (load) => ({
  ...(await load<Record<string, unknown>>()),
  returnToCodeyLogin: goToLogin,
}));

import { createPortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import { SettingsPanel } from '@/modules/workbench-shell/panels/settings';
import { androidBiometricLogin } from '@/modules/workbench-shell/platform';

type Passkey = { id: string; name: string };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const options = {
  token: 'challenge-token',
  publicKey: {
    challenge: 'AQID',
    rp: { id: 'codey.example.com', name: 'Codey' },
    user: { id: 'BAUG', name: 'ada', displayName: 'ada' },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
    excludeCredentials: [{ type: 'public-key', id: 'BwgJ' }],
  },
};

/** The Portal's side of login security, with the passkeys it holds. */
function openSecurity({ factor = 'totp', passkeys = [] as Passkey[] } = {}) {
  const account = { factor, passkeys: [...passkeys] };
  const requests: Array<{ key: string; body: unknown }> = [];
  const status = () => ({
    username: 'ada', factor: account.factor, restricted: false, rpId: 'codey.example.com', passkeys: account.passkeys,
    totp: { addedAt: '2026-12-01T00:00:00Z' }, tokens: [],
  });
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${String(input)}`;
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    requests.push({ key, body });
    if (key === 'GET /portal-auth/session') {
      return json({
        authenticated: true, userId: 'u-1', username: 'ada', multiUser: true, factor: account.factor, restricted: false,
        setupRequired: account.factor === 'password',
      });
    }
    if (key === 'GET /api/settings/security') return json(status());
    if (key === 'POST /api/settings/security/passkeys/options') return json(options);
    if (key === 'POST /api/settings/security/passkeys') {
      account.passkeys.push({ id: body.credential.id, name: body.name || '通行密钥' });
      return json(status(), 201);
    }
    if (key.startsWith('DELETE /api/settings/security/passkeys/')) {
      account.passkeys = account.passkeys.filter(({ id }) => !key.endsWith(`/${id}`));
      return json(status());
    }
    if (key === 'POST /api/settings/password') return json({ ok: true, relogin: true });
    return json({ error: 'Not found' }, 404);
  });
  const portalApi = createPortalApiClient({ fetchFn: fetchFn as typeof fetch, onUnauthorized: vi.fn() });
  const onNotify = vi.fn();
  const open = () => render(<SettingsPanel portalApi={portalApi} section="security" onNotify={onNotify} />);
  const count = (key: string) => requests.filter((request) => request.key === key).length;
  return { account, requests, portalApi, onNotify, open, count };
}

beforeEach(() => {
  goToLogin.mockReset();
  vi.stubGlobal('PublicKeyCredential', class {});
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, 'credentials');
});

const bytes = (...values: number[]) => new Uint8Array(values).buffer;
const stubCredentials = (create: () => Promise<unknown>) => {
  const spy = vi.fn(create);
  Object.defineProperty(navigator, 'credentials', { configurable: true, value: { create: spy } });
  return spy;
};

describe('login security', () => {
  it('adds a passkey on this device', async () => {
    const { requests, open } = openSecurity();
    const create = stubCredentials(async () => ({
      id: 'new-passkey',
      type: 'public-key',
      response: { clientDataJSON: bytes(255, 254, 253), attestationObject: bytes(1, 2), getTransports: () => ['internal'] },
    }));
    open();
    fireEvent.change(await screen.findByTestId('security-passkey-name-input'), { target: { value: ' 我的手机 ' } });
    fireEvent.click(screen.getByTestId('security-passkey-add-button'));
    await screen.findByTestId('security-passkey-new-passkey');
    const asked = (create.mock.calls as unknown as Array<[{ publicKey: Record<string, never> }]>)[0][0].publicKey as unknown as {
      challenge: Uint8Array; user: { id: Uint8Array }; excludeCredentials: Array<{ id: Uint8Array }>;
    };
    expect([...asked.challenge]).toEqual([1, 2, 3]);
    expect([...asked.user.id]).toEqual([4, 5, 6]);
    expect([...asked.excludeCredentials[0].id]).toEqual([7, 8, 9]);
    expect(requests.find(({ key }) => key === 'POST /api/settings/security/passkeys')?.body).toEqual({
      token: 'challenge-token',
      name: '我的手机',
      credential: {
        id: 'new-passkey',
        type: 'public-key',
        response: { clientDataJSON: '__79', attestationObject: 'AQI', transports: ['internal'] },
      },
    });
  });

  it('says in Chinese why the device made no passkey', async () => {
    const { open, count } = openSecurity();
    stubCredentials(async () => { throw new DOMException('x', 'NotAllowedError'); });
    open();
    fireEvent.click(await screen.findByTestId('security-passkey-add-button'));
    await waitFor(() => expect(screen.getByTestId('security-status-message').textContent).toBe('已取消，或设备没有完成验证。'));
    expect(count('POST /api/settings/security/passkeys')).toBe(0);
  });

  it('goes to the login page once the password changed', async () => {
    const { open } = openSecurity();
    open();
    fireEvent.click(await screen.findByTestId('security-password-toggle'));
    fireEvent.change(screen.getByLabelText('当前密码'), { target: { value: 'old password 1' } });
    fireEvent.change(screen.getByLabelText('新密码'), { target: { value: 'new password 12' } });
    fireEvent.change(screen.getByLabelText('确认新密码'), { target: { value: 'new password 12' } });
    fireEvent.click(screen.getByRole('button', { name: '更新密码' }));
    await waitFor(() => expect(goToLogin).toHaveBeenCalledTimes(1));
  });
});

describe('fingerprint login of the Android app', () => {
  type Phone = { enabled: boolean; bound: boolean; unlocked: boolean; credentialId?: string; userId?: string };

  /** The native side: turning the lock on or off asks for the fingerprint first, so it changes later. */
  function installPhone(state: Phone) {
    const pending: Array<() => void> = [];
    const bridge = {
      checkForUpdate: vi.fn(),
      getVersionName: () => '0.4.0',
      getVersionCode: () => 7,
      isBiometricLoginSupported: () => true,
      isBiometricEnabled: () => state.enabled,
      isAppUnlocked: () => state.unlocked,
      getBiometricLoginState: () => JSON.stringify({ available: true, deviceName: 'Pixel', ...state }),
      setBiometricEnabled: (enabled: boolean) => pending.push(() => {
        state.enabled = enabled;
        window.dispatchEvent(new Event('codey-android-biometric-changed'));
      }),
      createBiometricPasskey: vi.fn((requestId: string) => {
        (window as unknown as { __codeyAndroidResolve: (id: string, result: string, error: null) => void })
          .__codeyAndroidResolve(requestId, JSON.stringify({ credential: { id: 'phone-key', type: 'public-key' } }), null);
      }),
      confirmBiometricPasskey: vi.fn((credentialId: string, userId: string) => {
        Object.assign(state, { bound: true, credentialId, userId });
        return true;
      }),
      cancelPendingBiometricPasskey: vi.fn(),
      clearBiometricLoginCredential: vi.fn(() => Object.assign(state, { bound: false, credentialId: undefined })),
      flushCookies: vi.fn(),
      showToast: vi.fn(),
    };
    vi.stubGlobal('CodeyAndroid', bridge);
    return { bridge, touchFingerprint: () => act(async () => pending.splice(0).forEach((change) => change())) };
  }

  it('registers the phone as soon as the app is unlocked, without opening Settings', async () => {
    const state = { enabled: true, bound: false, unlocked: false };
    const { bridge } = installPhone(state);
    const { portalApi, requests, count } = openSecurity();
    const stop = androidBiometricLogin(portalApi).start(vi.fn());
    await waitFor(() => expect(count('GET /portal-auth/session')).toBe(1));
    expect(bridge.createBiometricPasskey).not.toHaveBeenCalled();
    state.unlocked = true;
    window.dispatchEvent(new Event('codey-android-unlocked'));
    await waitFor(() => expect(bridge.confirmBiometricPasskey).toHaveBeenCalledWith('phone-key', 'u-1', 'ada'));
    expect(requests.at(-1)).toEqual({
      key: 'POST /api/settings/security/passkeys',
      body: { token: 'challenge-token', name: 'Pixel', credential: { id: 'phone-key', type: 'public-key' } },
    });
    stop();
  });

  it('shows the lock as the phone has it, and registers after it is turned on', async () => {
    const state = { enabled: false, bound: false, unlocked: true };
    const { bridge, touchFingerprint } = installPhone(state);
    const { open, onNotify } = openSecurity();
    open();
    const lock = await screen.findByTestId('android-lock-button');
    fireEvent.click(lock);
    expect(lock.textContent).toBe('指纹锁：已关闭');
    await touchFingerprint();
    expect(lock.textContent).toBe('指纹锁：已开启');
    await screen.findByTestId('security-passkey-phone-key');
    expect(screen.getByTestId('settings-android-section').textContent).toContain('已绑定本机指纹登录');
    expect(onNotify).toHaveBeenCalledWith('已绑定本机指纹登录，下次重新登录无需密码和验证器', 'success');
    expect(bridge.cancelPendingBiometricPasskey).not.toHaveBeenCalled();
  });

  it('forgets the phone\'s passkey when it is deleted, and registers again only when asked', async () => {
    const state = { enabled: true, bound: true, unlocked: true, credentialId: 'phone-key', userId: 'u-1' };
    const { bridge } = installPhone(state);
    const { open, count } = openSecurity({ factor: 'passkey', passkeys: [{ id: 'phone-key', name: 'Pixel' }] });
    open();
    const row = await screen.findByTestId('security-passkey-phone-key');
    fireEvent.click(Array.from(row.querySelectorAll('button')).find((button) => button.textContent === '删除')!);
    fireEvent.click(screen.getByTestId('settings-dialog-submit'));
    await waitFor(() => expect(bridge.clearBiometricLoginCredential).toHaveBeenCalledTimes(1));
    const bindButton = await screen.findByTestId('android-bind-button');
    expect(count('POST /api/settings/security/passkeys')).toBe(0);
    fireEvent.click(bindButton);
    await screen.findByTestId('security-passkey-phone-key');
    expect(bridge.clearBiometricLoginCredential).toHaveBeenCalledTimes(1);
  });

  it('registers nothing for an account signed in with its password alone', async () => {
    const { bridge } = installPhone({ enabled: true, bound: false, unlocked: true });
    const { open } = openSecurity({ factor: 'password' });
    open();
    await waitFor(() => expect(screen.getByTestId('settings-android-section').textContent).toContain('请先在下方“账号与登录安全”完成'));
    expect(screen.queryByTestId('android-bind-button')).toBeNull();
    expect(bridge.createBiometricPasskey).not.toHaveBeenCalled();
  });
});

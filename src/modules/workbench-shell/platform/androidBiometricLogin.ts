import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import {
  callAndroidBridge,
  cancelPendingAndroidPasskey,
  clearAndroidBiometricCredential,
  confirmAndroidPasskey,
  flushAndroidCookies,
  isAndroidBiometricBoundForAccount,
  readAndroidBiometricState,
  showAndroidToast,
  subscribeAndroidBridgeEvents,
  waitForAndroidUnlocked,
} from '@/modules/workbench-shell/platform/androidBridge';

/**
 * 指纹登录 of the Android app: while its fingerprint lock is on, the phone holds
 * a passkey of the account, so signing in again needs neither password nor
 * code. It is registered as soon as that is possible — when the page opens, or
 * when the lock is turned on — so this belongs to the page, not to Settings.
 */

/** The signed-in account, from `/portal-auth/session`. */
export type AndroidLoginAccount = {
  userId: string;
  username: string;
  multiUser: boolean;
  restricted: boolean;
  /** Signed in with the password alone: it must set up a second factor first. */
  setupRequired: boolean;
  factor: string;
};

export type AndroidLoginSnapshot = {
  account: AndroidLoginAccount | null;
  binding: boolean;
  /** Why the last registration failed. */
  error: string;
  /** Grows whenever the phone's own state may have changed. */
  revision: number;
  /** Grows with each passkey registered here, which the account's list then shows. */
  registered: number;
};

type AndroidNotify = (message: string, tone?: 'info' | 'success' | 'error') => void;

export type AndroidBiometricLogin = {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => AndroidLoginSnapshot;
  /** Registers this phone where possible, now and whenever its lock changes. Returns how to stop. */
  start: (notify: AndroidNotify) => () => void;
  /** 绑定指纹登录: also after the user removed this phone's passkey. */
  bind: () => Promise<boolean>;
  refreshAccount: () => Promise<AndroidLoginAccount | null>;
  /**
   * The account's passkeys as Settings read them; `registered` is the
   * snapshot's from before that read, as an older list lacks a new passkey.
   */
  passkeysChanged: (passkeyIds: readonly string[], registered: number) => Promise<void>;
};

type CreatedPasskey = { name?: string; credential: { id: string } };

const BOUND_TEXT = '已绑定本机指纹登录，下次重新登录无需密码和验证器';

function readAccount(session: Record<string, unknown>): AndroidLoginAccount {
  const text = (value: unknown) => (typeof value === 'string' ? value : '');
  return {
    userId: text(session.userId),
    username: text(session.username),
    multiUser: Boolean(session.multiUser),
    restricted: Boolean(session.restricted),
    setupRequired: Boolean(session.setupRequired),
    factor: text(session.factor),
  };
}

const mayBind = (account: AndroidLoginAccount): boolean =>
  account.multiUser && !account.restricted && !account.setupRequired && ['totp', 'passkey'].includes(account.factor);

function createAndroidBiometricLogin(portalApi: PortalApiClient): AndroidBiometricLogin {
  const listeners = new Set<() => void>();
  let snapshot: AndroidLoginSnapshot = { account: null, binding: false, error: '', revision: 0, registered: 0 };
  // The user removed this phone's passkey, or the Portal already has it: only 绑定指纹登录 tries again.
  let leftUnbound = false;
  let notify: AndroidNotify = () => {};
  let starts = 0;
  let stop = () => {};

  const set = (patch: Partial<AndroidLoginSnapshot>) => {
    snapshot = { ...snapshot, ...patch };
    for (const listener of [...listeners]) listener();
  };

  const refreshAccount = async () => {
    try {
      set({ account: readAccount(await portalApi.auth.session()) });
    } catch {
      // Without it nothing is registered.
    }
    return snapshot.account;
  };

  const register = async (account: AndroidLoginAccount, deviceName: string) => {
    let pending = false;
    try {
      const { token, publicKey } = await portalApi.settings.security.passkeyOptions();
      const created = await callAndroidBridge<CreatedPasskey>('createBiometricPasskey', JSON.stringify(publicKey));
      pending = true;
      await portalApi.settings.security.createPasskey({
        token,
        name: created.name || deviceName || 'Android 指纹登录',
        credential: created.credential,
      });
      if (!confirmAndroidPasskey(created.credential.id, account.userId, account.username)) {
        throw new Error('未能保存本机指纹凭证');
      }
      pending = false;
      flushAndroidCookies();
    } finally {
      if (pending) cancelPendingAndroidPasskey();
    }
  };

  const bind = async (userInitiated: boolean, signal?: AbortSignal): Promise<boolean> => {
    if (snapshot.binding || (!userInitiated && leftUnbound)) return false;
    let bio = readAndroidBiometricState();
    if (!bio?.available || !bio.enabled) return false;
    if (snapshot.account && isAndroidBiometricBoundForAccount(bio, snapshot.account.userId)) return true;
    const account = await refreshAccount();
    if (!account || !mayBind(account)) return false;
    if (isAndroidBiometricBoundForAccount(bio, account.userId)) return true;
    // Nothing may ask for the fingerprint over the lock screen of the app itself.
    if (!userInitiated && !bio.unlocked && !(await waitForAndroidUnlocked(signal))) return false;
    bio = readAndroidBiometricState();
    if (snapshot.binding || (!userInitiated && leftUnbound) || !bio?.available || !bio.enabled) return false;
    if (isAndroidBiometricBoundForAccount(bio, account.userId)) return true;

    set({ binding: true, error: '' });
    try {
      await register(account, bio.deviceName ?? '');
      leftUnbound = false;
      set({ binding: false, revision: snapshot.revision + 1, registered: snapshot.registered + 1 });
      showAndroidToast(BOUND_TEXT);
      if (userInitiated) notify(BOUND_TEXT, 'success');
      return true;
    } catch (error) {
      const message = error instanceof Error && error.message ? error.message : '请稍后重试';
      // 409: the Portal has this passkey already.
      if ((error as { status?: unknown } | null)?.status === 409) leftUnbound = true;
      set({ binding: false, error: message, revision: snapshot.revision + 1 });
      if (userInitiated) notify(`绑定指纹登录失败：${message}`, 'error');
      return false;
    }
  };

  const handleLockChanged = () => {
    const bio = readAndroidBiometricState();
    set({ revision: snapshot.revision + 1, ...(bio?.enabled ? {} : { error: '' }) });
    if (bio?.available && bio.enabled) {
      leftUnbound = false;
      void bind(true);
    }
  };

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => snapshot,

    start(nextNotify) {
      notify = nextNotify;
      starts += 1;
      if (starts === 1) {
        const controller = new AbortController();
        const unsubscribe = subscribeAndroidBridgeEvents((event) => {
          if (event === 'biometric-changed') handleLockChanged();
        });
        stop = () => {
          controller.abort();
          unsubscribe();
        };
        void bind(false, controller.signal);
      }
      let running = true;
      return () => {
        if (!running) return;
        running = false;
        starts -= 1;
        if (starts === 0) stop();
      };
    },

    bind: () => {
      leftUnbound = false;
      return bind(true);
    },
    refreshAccount,

    async passkeysChanged(passkeyIds, registered) {
      if (!readAndroidBiometricState()) return;
      const account = snapshot.account ?? await refreshAccount();
      const bio = readAndroidBiometricState();
      if (!account || !bio || snapshot.registered !== registered) return;
      if (
        bio.bound
        && bio.credentialId
        && isAndroidBiometricBoundForAccount(bio, account.userId)
        && !passkeyIds.includes(bio.credentialId)
      ) {
        clearAndroidBiometricCredential();
        leftUnbound = true;
        set({ error: '', revision: snapshot.revision + 1 });
        return;
      }
      // A second factor may just have been set up, which is what registering waited for.
      await bind(false);
    },
  };
}

const loginsByClient = new WeakMap<PortalApiClient, AndroidBiometricLogin>();

/** The page's one 指纹登录; outside the Android app it does nothing. */
export function androidBiometricLogin(portalApi: PortalApiClient): AndroidBiometricLogin {
  let login = loginsByClient.get(portalApi);
  if (!login) {
    login = createAndroidBiometricLogin(portalApi);
    loginsByClient.set(portalApi, login);
  }
  return login;
}

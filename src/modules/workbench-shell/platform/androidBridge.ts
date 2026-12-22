/**
 * Android Capacitor WebView bridge shim for the Unified React Shell.
 *
 * Preserves the exact global protocol expected by the published Android APK
 * (`MainActivity.java`'s `CodeyAndroidBridge`):
 * - `window.CodeyAndroid`
 * - `window.__codeyAndroidCallbacks`
 * - `window.__codeyAndroidResolve(requestId, resultJson, errorJson)`
 * - Window custom events: `codey-android-unlocked`, `codey-android-biometric-changed`
 */

export type AndroidBridgeError = Error & {
  code: string;
};

export type AndroidBiometricState = {
  available: boolean;
  enabled?: boolean;
  unlocked?: boolean;
  bound?: boolean;
  userId?: string;
  username?: string;
  credentialId?: string;
  deviceName?: string;
  [key: string]: unknown;
};

export type AndroidCallbackEntry = {
  resolve: (value: unknown) => void;
  reject: (error: AndroidBridgeError) => void;
};

export type CodeyAndroidInterface = {
  getVersionCode?: () => number;
  getVersionName?: () => string;
  checkForUpdate?: (userInitiated: boolean) => void;
  applyUpdateManifest?: (manifestJson: string, userInitiated: boolean) => void;
  showToast?: (message: string) => void;
  isBiometricAvailable?: () => boolean;
  isBiometricEnabled?: () => boolean;
  setBiometricEnabled?: (enabled: boolean) => void;
  isBiometricLoginSupported?: () => boolean;
  isAppUnlocked?: () => boolean;
  getBiometricLoginState?: () => string;
  markExplicitLogout?: () => void;
  consumeExplicitLogout?: () => boolean;
  flushCookies?: () => void;
  createBiometricPasskey?: (requestId: string, optionsJson: string) => void;
  confirmBiometricPasskey?: (credentialId: string, userId: string, username: string) => boolean;
  cancelPendingBiometricPasskey?: () => void;
  authenticateBiometricPasskey?: (
    requestId: string,
    optionsJson: string,
    autoTriggered: boolean,
  ) => void;
  clearBiometricLoginCredential?: () => void;
};

export type AndroidBridgeWindow = Window & {
  CodeyAndroid?: CodeyAndroidInterface;
  __codeyAndroidCallbacks?: Map<string, AndroidCallbackEntry>;
  __codeyAndroidResolve?: (
    requestId: string,
    resultJson: string | null | undefined,
    errorJson: string | null | undefined,
  ) => void;
};

export type AndroidAsyncBridgeMethod = 'createBiometricPasskey' | 'authenticateBiometricPasskey';

export type AndroidBridgeEventName = 'unlocked' | 'biometric-changed';

let androidCallbackSequence = 0;

function createBridgeError(message: string, code: string): AndroidBridgeError {
  return Object.assign(new Error(message), { code });
}

function getBridgeWindow(): AndroidBridgeWindow | null {
  return typeof window !== 'undefined' ? (window as AndroidBridgeWindow) : null;
}

/** Returns the native `window.CodeyAndroid` bridge when running inside the Android APK, else null. */
export function getAndroidBridge(): CodeyAndroidInterface | null {
  const win = getBridgeWindow();
  return win?.CodeyAndroid ?? null;
}

/** True when running inside the published Codey Android WebView shell. */
export function isAndroidApp(): boolean {
  return getAndroidBridge() !== null;
}

/**
 * Installs `window.__codeyAndroidCallbacks` and `window.__codeyAndroidResolve`
 * without clobbering an existing installation (safe across hot reloads and login handoffs).
 */
export function ensureAndroidCallbackBridge(): void {
  const win = getBridgeWindow();
  if (!win) return;

  if (!(win.__codeyAndroidCallbacks instanceof Map)) {
    win.__codeyAndroidCallbacks = new Map<string, AndroidCallbackEntry>();
  }

  if (typeof win.__codeyAndroidResolve !== 'function') {
    win.__codeyAndroidResolve = (requestId, resultJson, errorJson) => {
      const callbacks = win.__codeyAndroidCallbacks;
      const entry = callbacks?.get(requestId);
      if (!entry) return;
      callbacks?.delete(requestId);

      if (errorJson) {
        let parsed: { message?: string; code?: string } | null = null;
        try {
          parsed = JSON.parse(errorJson) as { message?: string; code?: string };
        } catch {
          // Malformed error JSON still rejects with a structured fallback.
        }
        entry.reject(
          createBridgeError(
            parsed?.message || '指纹操作失败，请重试',
            parsed?.code || 'BIOMETRIC_ERROR',
          ),
        );
        return;
      }

      try {
        entry.resolve(resultJson ? (JSON.parse(resultJson) as unknown) : {});
      } catch {
        entry.reject(createBridgeError('指纹响应解析失败', 'BIOMETRIC_PARSE_ERROR'));
      }
    };
  }
}

/** Invokes an async callback-based method on `window.CodeyAndroid` using the shared request-ID map. */
export function callAndroidBridge<T = Record<string, unknown>>(
  method: AndroidAsyncBridgeMethod,
  ...args: unknown[]
): Promise<T> {
  const bridge = getAndroidBridge();
  const fn = bridge?.[method] as ((requestId: string, ...rest: unknown[]) => void) | undefined;
  if (!bridge || typeof fn !== 'function') {
    return Promise.reject(createBridgeError('当前客户端不支持指纹登录', 'BIOMETRIC_UNAVAILABLE'));
  }

  ensureAndroidCallbackBridge();
  const win = getBridgeWindow();
  const callbacks = win?.__codeyAndroidCallbacks;
  if (!callbacks) {
    return Promise.reject(createBridgeError('当前客户端不支持指纹登录', 'BIOMETRIC_UNAVAILABLE'));
  }

  const requestId = `wb_${++androidCallbackSequence}_${Date.now()}`;
  return new Promise<T>((resolve, reject) => {
    callbacks.set(requestId, {
      resolve: (value) => resolve(value as T),
      reject,
    });
    try {
      fn.call(bridge, requestId, ...args);
    } catch (error) {
      callbacks.delete(requestId);
      const bridgeError =
        error instanceof Error
          ? createBridgeError(error.message, 'BIOMETRIC_CALL_ERROR')
          : createBridgeError('指纹操作失败，请重试', 'BIOMETRIC_CALL_ERROR');
      reject(bridgeError);
    }
  });
}

/** Reads the device's biometric lock + KeyStore passkey binding state, or null when unsupported. */
export function readAndroidBiometricState(): AndroidBiometricState | null {
  const bridge = getAndroidBridge();
  if (!bridge || typeof bridge.isBiometricLoginSupported !== 'function') return null;
  try {
    if (!bridge.isBiometricLoginSupported()) return null;
    if (typeof bridge.getBiometricLoginState !== 'function') return null;
    const parsed = JSON.parse(bridge.getBiometricLoginState() || '{}') as Partial<AndroidBiometricState>;
    return parsed && typeof parsed === 'object' && typeof parsed.available === 'boolean'
      ? (parsed as AndroidBiometricState)
      : null;
  } catch {
    return null;
  }
}

/** True when Android biometric login is bound to the given (or any) account. */
export function isAndroidBiometricBoundForAccount(
  bio: AndroidBiometricState | null,
  userId?: string | null,
): boolean {
  return Boolean(bio?.bound && (!userId || !bio.userId || bio.userId === userId));
}

/** Resolves once the Android app biometric lock is unlocked (immediately if already unlocked). */
export function waitForAndroidUnlocked(signal?: AbortSignal): Promise<boolean> {
  const bridge = getAndroidBridge();
  const isUnlocked = () =>
    typeof bridge?.isAppUnlocked === 'function'
      ? Boolean(bridge.isAppUnlocked())
      : Boolean(readAndroidBiometricState()?.unlocked);

  if (isUnlocked()) return Promise.resolve(true);
  const win = getBridgeWindow();
  if (!win || signal?.aborted) return Promise.resolve(false);

  return new Promise<boolean>((resolve) => {
    const cleanup = () => {
      win.removeEventListener('codey-android-unlocked', onUnlocked);
      signal?.removeEventListener('abort', onAbort);
    };
    const onUnlocked = () => {
      cleanup();
      resolve(true);
    };
    const onAbort = () => {
      cleanup();
      resolve(false);
    };
    win.addEventListener('codey-android-unlocked', onUnlocked, { once: true });
    signal?.addEventListener('abort', onAbort, { once: true });
    if (isUnlocked()) {
      cleanup();
      resolve(true);
    }
  });
}

/** Safely notifies the Android app that the user explicitly signed out. */
export function markAndroidExplicitLogout(): void {
  try {
    getAndroidBridge()?.markExplicitLogout?.();
  } catch {
    // Ignore native bridge exceptions during logout cleanup.
  }
}

/** Safely clears any locally stored biometric passkey credential on Android. */
export function clearAndroidBiometricCredential(): void {
  try {
    getAndroidBridge()?.clearBiometricLoginCredential?.();
  } catch {
    // Ignore native bridge exceptions.
  }
}

/** Keeps the passkey `createBiometricPasskey` made, now that the Portal knows it; false when the phone could not. */
export function confirmAndroidPasskey(credentialId: string, userId: string, username: string): boolean {
  try {
    return Boolean(getAndroidBridge()?.confirmBiometricPasskey?.(credentialId, userId, username));
  } catch {
    return false;
  }
}

/** Drops the passkey `createBiometricPasskey` made when the Portal did not take it. */
export function cancelPendingAndroidPasskey(): void {
  try {
    getAndroidBridge()?.cancelPendingBiometricPasskey?.();
  } catch {
    // Ignore native bridge exceptions.
  }
}

/** Shows a short native message on the phone. */
export function showAndroidToast(message: string): void {
  try {
    getAndroidBridge()?.showToast?.(message);
  } catch {
    // Ignore native bridge exceptions.
  }
}

/** Flushes WebView cookies to persistent Android storage. */
export function flushAndroidCookies(): void {
  try {
    getAndroidBridge()?.flushCookies?.();
  } catch {
    // Ignore native bridge exceptions.
  }
}

/**
 * Asks the app to turn its fingerprint lock on or off. The phone asks for the
 * fingerprint first, so the lock has changed only when `biometric-changed`
 * arrives. Returns false when the app has no such lock.
 */
export function toggleAndroidBiometricLock(): boolean {
  const bridge = getAndroidBridge();
  if (
    !bridge
    || typeof bridge.isBiometricEnabled !== 'function'
    || typeof bridge.setBiometricEnabled !== 'function'
  ) {
    return false;
  }
  bridge.setBiometricEnabled(!bridge.isBiometricEnabled());
  return true;
}

/** Triggers an Android APK update check using the Portal latest manifest or native fallback. */
export async function checkAndroidAppUpdate(
  manifestFetcher?: () => Promise<string>,
): Promise<void> {
  const bridge = getAndroidBridge();
  if (!bridge) return;

  if (typeof bridge.applyUpdateManifest === 'function') {
    const fetchManifest =
      manifestFetcher
      ?? (async () => {
        const res = await fetch('/api/mobile/android/latest', {
          credentials: 'same-origin',
          cache: 'no-store',
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.text();
      });

    try {
      const text = await fetchManifest();
      bridge.applyUpdateManifest(text, true);
    } catch (error) {
      const message = error instanceof Error ? error.message : '网络错误';
      if (typeof bridge.showToast === 'function') {
        bridge.showToast(`检查更新失败：${message}`);
      } else {
        bridge.checkForUpdate?.(true);
      }
    }
    return;
  }

  bridge.checkForUpdate?.(true);
}

/** Subscribes to native Android WebView custom events (`unlocked` and `biometric-changed`). */
export function subscribeAndroidBridgeEvents(
  listener: (eventName: AndroidBridgeEventName) => void,
): () => void {
  const win = getBridgeWindow();
  if (!win) return () => {};

  const onUnlocked = () => listener('unlocked');
  const onBiometricChanged = () => listener('biometric-changed');

  win.addEventListener('codey-android-unlocked', onUnlocked);
  win.addEventListener('codey-android-biometric-changed', onBiometricChanged);
  return () => {
    win.removeEventListener('codey-android-unlocked', onUnlocked);
    win.removeEventListener('codey-android-biometric-changed', onBiometricChanged);
  };
}

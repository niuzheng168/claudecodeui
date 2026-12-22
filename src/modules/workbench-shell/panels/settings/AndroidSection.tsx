import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { Download, Smartphone } from 'lucide-react';

import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import {
  androidBiometricLogin,
  checkAndroidAppUpdate,
  getAndroidBridge,
  isAndroidBiometricBoundForAccount,
  readAndroidBiometricState,
  toggleAndroidBiometricLock,
} from '@/modules/workbench-shell/platform';
import type { AndroidLoginSnapshot } from '@/modules/workbench-shell/platform';
import type { NotifyFn } from '@/modules/workbench-shell/store';
import { Button } from '@/shared/ui';

type AndroidSectionProps = { portalApi: PortalApiClient; onNotify: NotifyFn };

type PhoneState = {
  version: string;
  /** The phone has a fingerprint or a screen lock. */
  available: boolean;
  /** The app's 指纹锁 is on. */
  enabled: boolean;
  /** This app can sign in with the fingerprint, not only lock itself. */
  loginSupported: boolean;
  bound: boolean;
};

/** Null outside the Android app. */
function readPhone(accountId: string | undefined): PhoneState | null {
  const bridge = getAndroidBridge();
  if (typeof bridge?.checkForUpdate !== 'function') return null;
  const bio = readAndroidBiometricState();
  const phone: PhoneState = {
    version: '已安装',
    available: Boolean(bio?.available),
    enabled: Boolean(bio?.enabled),
    loginSupported: bio !== null,
    bound: isAndroidBiometricBoundForAccount(bio, accountId),
  };
  try {
    const name = bridge.getVersionName?.();
    const code = bridge.getVersionCode?.();
    if (name) phone.version = code ? `v${name} (${code})` : `v${name}`;
    if (!bio) {
      phone.available = Boolean(bridge.isBiometricAvailable?.());
      phone.enabled = phone.available && Boolean(bridge.isBiometricEnabled?.());
    }
  } catch {
    // An older app answers less.
  }
  return phone;
}

function lockHint(phone: PhoneState, { account, binding }: AndroidLoginSnapshot): string {
  if (!phone.available) return '设备未设置指纹或锁屏密码。';
  if (!phone.enabled) return '未开启指纹锁，开启后可保护应用访问并支持直接指纹登录。';
  if (!phone.loginSupported) return '已开启指纹/锁屏验证保护。';
  if (binding) return '正在绑定本机指纹登录…';
  if (phone.bound) return '已开启指纹锁并已绑定本机指纹登录，重新登录时无需密码和验证器。';
  if (account && !account.multiUser) return '已开启指纹/锁屏验证保护。';
  if (account?.setupRequired) {
    return '已开启指纹锁；请先在下方“账号与登录安全”完成验证器或通行密钥设置，之后将自动开启指纹登录。';
  }
  return '已开启指纹锁，尚未绑定本机指纹登录。点击“绑定指纹登录”后，下次重新登录无需密码和验证器。';
}

/** Used by SettingsPanel: the Android app to download or, inside it, its updates, fingerprint lock and 指纹登录. */
export function AndroidSection({ portalApi, onNotify }: AndroidSectionProps) {
  const login = androidBiometricLogin(portalApi);
  const snapshot = useSyncExternalStore(login.subscribe, login.getSnapshot, login.getSnapshot);
  const { account, binding, error, revision } = snapshot;
  // The phone itself says nothing when it changes; `revision` does.
  const phone = useMemo(() => {
    void revision;
    return readPhone(account?.userId);
  }, [account?.userId, revision]);
  const inApp = phone !== null;

  useEffect(() => {
    if (!inApp) return undefined;
    void login.refreshAccount();
    return login.start(onNotify);
  }, [inApp, login, onNotify]);

  const canBind = Boolean(
    phone?.available && phone.enabled && phone.loginSupported && !phone.bound
    && account?.multiUser && !account.restricted && !account.setupRequired,
  );

  return (
    <section className="rounded-xl border border-border bg-card p-5 shadow-sm" aria-labelledby="settings-android-heading" data-testid="settings-android-section">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Smartphone className="size-4 text-muted-foreground" aria-hidden="true" />
          <h2 id="settings-android-heading" className="text-base font-semibold text-foreground">Android 客户端</h2>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {phone ? (
            <>
              {phone.available && (
                <Button type="button" variant="outline" size="sm" onClick={() => toggleAndroidBiometricLock()} data-testid="android-lock-button">
                  {phone.enabled ? '指纹锁：已开启' : '指纹锁：已关闭'}
                </Button>
              )}
              {canBind && (
                <Button type="button" variant="outline" size="sm" disabled={binding} onClick={() => void login.bind()} data-testid="android-bind-button">
                  {binding ? '正在绑定指纹登录…' : '绑定指纹登录'}
                </Button>
              )}
              <Button type="button" variant="outline" size="sm" onClick={() => void checkAndroidAppUpdate()}>检查更新</Button>
            </>
          ) : (
            <a
              href="/downloads/codey-android.apk"
              download="codey-android.apk"
              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
            >
              <Download className="size-3.5" aria-hidden="true" />
              下载 APK
            </a>
          )}
        </div>
      </div>

      <p className="mt-2.5 text-xs text-muted-foreground">
        {phone
          ? `当前版本：${phone.version}。${lockHint(phone, snapshot)}`
          : '下载并安装 Codey Android 客户端（APK）。安装后支持指纹解锁、指纹免密登录与应用内一键更新。'}
      </p>
      {error && phone?.enabled && !phone.bound && (
        <p className="mt-1 text-xs text-destructive" role="alert">指纹登录绑定失败：{error}</p>
      )}
    </section>
  );
}

import { useCallback, useContext, useEffect, useMemo, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  KeyRound,
  Loader2,
  Lock,
  Pencil,
  RefreshCw,
  Shield,
  ShieldAlert,
  Smartphone,
  Trash2,
} from 'lucide-react';

import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import { errorMessage } from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import type { NotifyFn } from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import {
  checkAndroidAppUpdate,
  getAndroidBridge,
  markAndroidExplicitLogout,
  readAndroidBiometricState,
  toggleAndroidBiometricLock,
} from '@/modules/workbench-shell/platform';
import { WorkbenchStoreContext, pushWorkbenchToast } from '@/modules/workbench-shell/store';
import { Badge, Button, Dialog, DialogContent, DialogTitle, Input } from '@/shared/ui';
import { cn } from '@/shared/utils';

export type SecurityPasskey = {
  id: string;
  name: string;
  addedAt?: string | number | null;
  lastUsedAt?: string | number | null;
  backedUp?: boolean;
};

export type SecurityToken = {
  id: string;
  name: string;
  createdAt?: string | number | null;
  expiresAt?: string | number | null;
};

export type SecurityStateData = {
  factor: string;
  restricted: boolean;
  requiredFrom?: string | number | null;
  rpId?: string | null;
  passkeys: SecurityPasskey[];
  totp: { addedAt?: string | number | null } | null;
  tokens: SecurityToken[];
};

export type SecurityPrincipalSummary = {
  id?: string;
  username?: string;
  displayName?: string;
  role?: string;
  restricted?: boolean;
};

export type SecuritySectionProps = {
  /** Unified Portal API client. */
  portalApi: PortalApiClient;
  /** Optional logged-in account principal summary from Portal auth session. */
  principal?: SecurityPrincipalSummary | null;
  /** Explicit URL for the Legacy Workbench fallback (default `'/workbench?legacy=1'`). */
  legacyFallbackUrl?: string;
  /** Optional global toast notifier. */
  onNotify?: NotifyFn;
  className?: string;
};

type TotpSetupPayload = {
  token: string;
  qr: boolean[][];
  secret: string;
};

type SecurityFetchState = {
  loadedKey: string;
  data: SecurityStateData | null;
  error: string;
};

type ConfirmAction =
  | { kind: 'delete-passkey'; id: string; name: string }
  | { kind: 'disable-totp' }
  | { kind: 'revoke-token'; id: string; name: string };

const FACTOR_LABELS: Readonly<Record<string, string>> = Object.freeze({
  passkey: '通行密钥',
  totp: '验证器 App',
  password: '仅密码',
});

function formatSecurityTime(value: string | number | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('zh-CN', { hour12: false });
}

function parseSecurityPayload(raw: unknown): SecurityStateData {
  const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const rawPasskeys = Array.isArray(record.passkeys) ? record.passkeys : [];
  const passkeys: SecurityPasskey[] = rawPasskeys
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item) => ({
      id: typeof item.id === 'string' ? item.id : '',
      name: typeof item.name === 'string' && item.name ? item.name : '通行密钥',
      addedAt:
        typeof item.addedAt === 'string' || typeof item.addedAt === 'number' ? item.addedAt : null,
      lastUsedAt:
        typeof item.lastUsedAt === 'string' || typeof item.lastUsedAt === 'number'
          ? item.lastUsedAt
          : null,
      backedUp: Boolean(item.backedUp),
    }))
    .filter((item) => Boolean(item.id));

  const rawTokens = Array.isArray(record.tokens) ? record.tokens : [];
  const tokens: SecurityToken[] = rawTokens
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item) => ({
      id: typeof item.id === 'string' ? item.id : '',
      name: typeof item.name === 'string' && item.name ? item.name : 'API 令牌',
      createdAt:
        typeof item.createdAt === 'string' || typeof item.createdAt === 'number'
          ? item.createdAt
          : null,
      expiresAt:
        typeof item.expiresAt === 'string' || typeof item.expiresAt === 'number'
          ? item.expiresAt
          : null,
    }))
    .filter((item) => Boolean(item.id));

  const rawTotp = record.totp && typeof record.totp === 'object' ? (record.totp as Record<string, unknown>) : null;
  const totp = rawTotp
    ? {
        addedAt:
          typeof rawTotp.addedAt === 'string' || typeof rawTotp.addedAt === 'number'
            ? rawTotp.addedAt
            : null,
      }
    : null;

  return {
    factor: typeof record.factor === 'string' ? record.factor : 'password',
    restricted: Boolean(record.restricted),
    requiredFrom:
      typeof record.requiredFrom === 'string' || typeof record.requiredFrom === 'number'
        ? record.requiredFrom
        : null,
    rpId: typeof record.rpId === 'string' ? record.rpId : null,
    passkeys,
    totp,
    tokens,
  };
}

function QrCodeMatrix({ matrix }: { matrix: boolean[][] }) {
  const size = matrix.length + 8;
  const pathData = useMemo(() => {
    let d = '';
    matrix.forEach((row, y) => {
      row.forEach((dark, x) => {
        if (dark) {
          d += `M${x + 4} ${y + 4}h1v1h-1z`;
        }
      });
    });
    return d;
  }, [matrix]);

  return (
    <svg
      viewBox={`0 0 ${size} ${size}`}
      shapeRendering="crispEdges"
      className="size-40 rounded-md border border-border bg-white p-1"
      role="img"
      aria-label="验证器二维码"
    >
      <rect width={size} height={size} fill="#ffffff" />
      <path d={pathData} fill="#000000" />
    </svg>
  );
}

function readAndroidSnapshot() {
  const bridge = getAndroidBridge();
  if (!bridge || typeof bridge.checkForUpdate !== 'function') {
    return null;
  }
  let versionLabel = '已安装';
  let biometricAvailable = false;
  let biometricEnabled = false;
  const bioState = readAndroidBiometricState();
  try {
    const name = typeof bridge.getVersionName === 'function' ? bridge.getVersionName() : '';
    const code = typeof bridge.getVersionCode === 'function' ? bridge.getVersionCode() : '';
    if (name) versionLabel = code ? `v${name} (${code})` : `v${name}`;
    if (bioState && typeof bioState.available === 'boolean') {
      biometricAvailable = Boolean(bioState.available);
      biometricEnabled = Boolean(bioState.enabled);
    } else {
      if (typeof bridge.isBiometricAvailable === 'function') {
        biometricAvailable = Boolean(bridge.isBiometricAvailable());
      }
      if (biometricAvailable && typeof bridge.isBiometricEnabled === 'function') {
        biometricEnabled = Boolean(bridge.isBiometricEnabled());
      }
    }
  } catch {
    // Ignore bridge read failures on older Android builds.
  }
  return { versionLabel, biometricAvailable, biometricEnabled };
}

export function SecuritySection({
  portalApi,
  principal,
  legacyFallbackUrl = '/workbench?legacy=1',
  onNotify,
  className,
}: SecuritySectionProps) {
  const store = useContext(WorkbenchStoreContext);
  const notify = useCallback<NotifyFn>(
    (message, tone = 'info') => {
      if (onNotify) {
        onNotify(message, tone);
        return;
      }
      if (store) {
        pushWorkbenchToast(store, message, tone);
      }
    },
    [onNotify, store],
  );

  // ── Android client state ──
  const [androidInfo, setAndroidInfo] = useState(() => readAndroidSnapshot());

  // ── Security data fetch ──
  const [refreshNonce, setRefreshNonce] = useState(0);
  const requestKey = String(refreshNonce);
  const [fetchState, setFetchState] = useState<SecurityFetchState>({
    loadedKey: '',
    data: null,
    error: '',
  });
  const loading = fetchState.loadedKey !== requestKey;

  useEffect(() => {
    const controller = new AbortController();
    let active = true;

    async function loadSecurity() {
      try {
        const res = await portalApi.settings.security.get(controller.signal);
        if (!active || controller.signal.aborted) return;
        setFetchState({
          loadedKey: requestKey,
          data: parseSecurityPayload(res),
          error: '',
        });
      } catch (err) {
        if (!active || controller.signal.aborted) return;
        setFetchState((prev) => ({
          ...prev,
          loadedKey: requestKey,
          error: errorMessage(err, '读取登录安全配置失败'),
        }));
      }
    }

    void loadSecurity();
    return () => {
      active = false;
      controller.abort();
    };
  }, [portalApi, requestKey]);

  const [busy, setBusy] = useState(false);
  const [statusMessage, setStatusMessage] = useState<{ text: string; isError: boolean } | null>(null);

  // Passkey rename dialog state
  const [renamingPasskey, setRenamingPasskey] = useState<{ id: string; name: string } | null>(null);
  const [renameDraft, setRenameDraft] = useState('');

  // TOTP enrollment state
  const [totpSetup, setTotpSetup] = useState<TotpSetupPayload | null>(null);
  const [totpCode, setTotpCode] = useState('');

  // Token creation state
  const [tokenName, setTokenName] = useState('');
  const [tokenDays, setTokenDays] = useState('7');
  const [createdToken, setCreatedToken] = useState('');
  const [copiedToken, setCopiedToken] = useState(false);

  // Change password state
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');

  // Confirmation modal state
  const [confirmAction, setConfirmAction] = useState<ConfirmAction | null>(null);

  const reportStatus = useCallback(
    (text: string, isError = false) => {
      setStatusMessage({ text, isError });
      notify(text, isError ? 'error' : 'success');
    },
    [notify],
  );

  const applySecurityResponse = useCallback(
    (raw: unknown, successText: string) => {
      const parsed = parseSecurityPayload(raw);
      setFetchState({
        loadedKey: requestKey,
        data: parsed,
        error: '',
      });
      if (successText) {
        reportStatus(successText, false);
      }
    },
    [reportStatus, requestKey],
  );

  const runBusy = useCallback(
    async (task: () => Promise<void>) => {
      if (busy) return;
      setBusy(true);
      try {
        await task();
      } catch (err) {
        reportStatus(errorMessage(err, '操作失败'), true);
      } finally {
        setBusy(false);
      }
    },
    [busy, reportStatus],
  );

  const handleRenamePasskey = useCallback(async () => {
    if (!renamingPasskey) return;
    const trimmed = renameDraft.trim();
    if (!trimmed || trimmed === renamingPasskey.name) {
      setRenamingPasskey(null);
      return;
    }
    await runBusy(async () => {
      const res = await portalApi.settings.security.renamePasskey(renamingPasskey.id, trimmed);
      setRenamingPasskey(null);
      applySecurityResponse(res, '通行密钥名称已更新。');
    });
  }, [applySecurityResponse, portalApi, renameDraft, renamingPasskey, runBusy]);

  const handleStartTotp = useCallback(async () => {
    await runBusy(async () => {
      const res = await portalApi.settings.security.setupTotp();
      const token = typeof res?.token === 'string' ? res.token : '';
      const secret = typeof res?.secret === 'string' ? res.secret : '';
      const qr = Array.isArray(res?.qr) ? (res.qr as boolean[][]) : [];
      setTotpSetup({ token, qr, secret });
      setTotpCode('');
      setStatusMessage(null);
    });
  }, [portalApi, runBusy]);

  const handleConfirmTotp = useCallback(async () => {
    if (!totpSetup) return;
    const code = totpCode.trim();
    if (!code) return;
    await runBusy(async () => {
      const res = await portalApi.settings.security.enableTotp({
        token: totpSetup.token,
        code,
      });
      setTotpSetup(null);
      setTotpCode('');
      applySecurityResponse(res, '验证器已启用。下次登录输入密码后，再输入验证器验证码。');
    });
  }, [applySecurityResponse, portalApi, runBusy, totpCode, totpSetup]);

  const handleCreateToken = useCallback(async () => {
    const trimmed = tokenName.trim();
    if (!trimmed) return;
    const days = Number(tokenDays) || 7;
    await runBusy(async () => {
      const created = await portalApi.settings.security.createToken(trimmed, days);
      const tokenValue = typeof created?.token === 'string' ? created.token : '';
      setCreatedToken(tokenValue);
      setCopiedToken(false);
      setTokenName('');
      const refreshed = await portalApi.settings.security.get();
      applySecurityResponse(refreshed, '访问令牌已创建，请立即复制保存。');
    });
  }, [applySecurityResponse, portalApi, runBusy, tokenDays, tokenName]);

  const handleCopyToken = useCallback(async () => {
    if (!createdToken) return;
    try {
      await navigator.clipboard.writeText(createdToken);
      setCopiedToken(true);
      notify('访问令牌已复制', 'success');
    } catch {
      reportStatus('复制失败，请手动复制令牌。', true);
    }
  }, [createdToken, notify, reportStatus]);

  const handleConfirmDestructive = useCallback(async () => {
    if (!confirmAction) return;
    const action = confirmAction;
    setConfirmAction(null);
    await runBusy(async () => {
      if (action.kind === 'delete-passkey') {
        const res = await portalApi.settings.security.deletePasskey(action.id);
        applySecurityResponse(res, '通行密钥已删除。');
      } else if (action.kind === 'disable-totp') {
        const res = await portalApi.settings.security.disableTotp();
        applySecurityResponse(res, '验证器已删除。');
      } else if (action.kind === 'revoke-token') {
        const res = await portalApi.settings.security.deleteToken(action.id);
        applySecurityResponse(res, '访问令牌已撤销。');
      }
    });
  }, [applySecurityResponse, confirmAction, portalApi, runBusy]);

  const handleChangePassword = useCallback(async () => {
    if (newPassword !== confirmPassword) {
      reportStatus('两次输入的新密码不一致。', true);
      return;
    }
    if (newPassword.length < 12) {
      reportStatus('新密码长度至少需要 12 位。', true);
      return;
    }
    await runBusy(async () => {
      await portalApi.settings.security.changePassword(currentPassword, newPassword);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      markAndroidExplicitLogout();
      if (typeof BroadcastChannel === 'function') {
        try {
          const channel = new BroadcastChannel('codey-auth');
          channel.postMessage('logout');
          channel.close();
        } catch {
          // Ignore environments without BroadcastChannel support.
        }
      }
      reportStatus('密码已更新，所有登录会话已失效，请重新登录。', false);
    });
  }, [confirmPassword, currentPassword, newPassword, portalApi, reportStatus, runBusy]);

  const security = fetchState.data;
  const removable = Boolean(
    security && security.passkeys.length + (security.totp ? 1 : 0) > 1,
  );
  const canCreateTokens = Boolean(
    security && (security.factor === 'passkey' || security.factor === 'totp'),
  );
  const showSecurityBanner = Boolean(
    security && (security.restricted || security.factor === 'password'),
  );
  const bannerText = security?.restricted
    ? '你正在通过一次性设置链接登录。添加通行密钥或验证器后，即可正常使用 Codey。'
    : `你的账号还没有设置通行密钥或验证器。${security?.requiredFrom ? `${formatSecurityTime(security.requiredFrom)} 起只凭密码将不能登录，` : ''}请现在设置。`;

  return (
    <div className={cn('space-y-6', className)} data-testid="settings-security-section">
      {/* ── Android Client Card ── */}
      <section className="rounded-xl border border-border bg-card p-5 shadow-sm" aria-labelledby="settings-android-heading">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Smartphone className="size-4 text-muted-foreground" aria-hidden="true" />
            <h2 id="settings-android-heading" className="text-base font-semibold text-foreground">
              Android 客户端
            </h2>
            {androidInfo && (
              <Badge variant="secondary" className="font-mono text-xs">
                {androidInfo.versionLabel}
              </Badge>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {androidInfo ? (
              <>
                {androidInfo.biometricAvailable && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      const toggled = toggleAndroidBiometricLock();
                      setAndroidInfo(readAndroidSnapshot());
                      notify(toggled ? '指纹锁已开启' : '指纹锁已关闭', 'info');
                    }}
                  >
                    {androidInfo.biometricEnabled ? '指纹锁：已开启' : '指纹锁：已关闭'}
                  </Button>
                )}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    void checkAndroidAppUpdate();
                    notify('已触发 Android 客户端更新检查', 'info');
                  }}
                >
                  检查更新
                </Button>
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
          {androidInfo
            ? androidInfo.biometricAvailable
              ? androidInfo.biometricEnabled
                ? '已开启设备指纹/锁屏验证保护，支持应用内一键更新。'
                : '未开启指纹锁，开启后可保护应用访问并支持免密指纹登录。'
              : '设备未设置指纹或锁屏密码，支持应用内一键更新。'
            : '下载并安装 Codey Android 客户端（APK）。安装后支持指纹解锁、指纹免密登录与应用内一键更新。'}
        </p>
      </section>

      {/* ── Account & Login Security Card ── */}
      <section className="rounded-xl border border-border bg-card p-5 shadow-sm" aria-labelledby="settings-security-heading">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Shield className="size-4 text-muted-foreground" aria-hidden="true" />
            <h2 id="settings-security-heading" className="text-base font-semibold text-foreground">
              账号与登录安全
            </h2>
            {principal && (principal.displayName || principal.username) && (
              <Badge variant="outline" className="text-xs">
                {principal.displayName || principal.username}
                {principal.role ? ` · ${principal.role}` : ''}
              </Badge>
            )}
            {security && (
              <Badge
                variant={security.factor === 'password' ? 'destructive' : 'secondary'}
                className="text-xs"
                data-testid="security-factor-badge"
              >
                当前验证：{FACTOR_LABELS[security.factor] ?? security.factor}
              </Badge>
            )}
          </div>

          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={loading || busy}
            onClick={() => setRefreshNonce((count) => count + 1)}
            data-testid="security-refresh-button"
          >
            <RefreshCw
              className={cn('mr-1.5 size-3.5', loading && 'animate-spin')}
              aria-hidden="true"
            />
            {loading ? '正在读取…' : '刷新'}
          </Button>
        </div>

        <p className="mt-2 text-xs text-muted-foreground">
          防止密码泄露：设置通行密钥或验证器后，只凭密码不能登录。至少保留一种；每次添加或删除，本账号其他登录会话都会失效。
        </p>

        {fetchState.error && !security && (
          <p className="mt-3 text-sm text-destructive" role="alert">
            读取失败：{fetchState.error}
          </p>
        )}

        {!security && !fetchState.error && (
          <div className="mt-4 flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            正在读取登录安全配置…
          </div>
        )}

        {showSecurityBanner && (
          <div
            className="mt-3 flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-800 dark:text-amber-200"
            role="status"
          >
            <ShieldAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <span>{bannerText}</span>
          </div>
        )}

        {statusMessage && (
          <p
            className={cn(
              'mt-3 rounded-md border px-3 py-2 text-xs',
              statusMessage.isError
                ? 'border-destructive/40 bg-destructive/5 text-destructive'
                : 'border-border bg-muted/40 text-foreground',
            )}
            role="status"
            data-testid="security-status-message"
          >
            {statusMessage.text}
          </p>
        )}

        {security && (
          <div className="mt-4 space-y-4">
            {/* ── Passkeys ── */}
            <div className="rounded-lg border border-border/80 bg-background/60 p-4" data-testid="security-passkeys-card">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <KeyRound className="size-4 text-muted-foreground" aria-hidden="true" />
                  <h3 className="text-sm font-semibold text-foreground">通行密钥</h3>
                  <Badge variant={security.passkeys.length > 0 ? 'default' : 'secondary'} className="text-[11px]">
                    {security.passkeys.length > 0 ? `${security.passkeys.length} 个` : '未设置'}
                  </Badge>
                </div>
                <a
                  href={legacyFallbackUrl}
                  className="inline-flex items-center gap-1 text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                >
                  在旧版安全页添加通行密钥
                  <ExternalLink className="size-3" aria-hidden="true" />
                </a>
              </div>
              <p className="mt-1.5 text-xs text-muted-foreground">
                用指纹、面容或设备 PIN 直接登录，无需输入密码。建议手机和电脑各添加一个。
              </p>

              {security.passkeys.length > 0 && (
                <div className="mt-3 divide-y divide-border/70 rounded-md border border-border/70">
                  {security.passkeys.map((passkey) => (
                    <div
                      key={passkey.id}
                      className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5"
                      data-testid={`security-passkey-${passkey.id}`}
                    >
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium text-foreground">{passkey.name}</p>
                        <p className="text-xs text-muted-foreground">
                          添加于 {formatSecurityTime(passkey.addedAt)} · 上次使用{' '}
                          {formatSecurityTime(passkey.lastUsedAt)}
                          {passkey.backedUp ? ' · 已同步' : ''}
                        </p>
                      </div>
                      {!security.restricted && (
                        <div className="flex items-center gap-1.5">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-7 px-2 text-xs"
                            disabled={busy}
                            onClick={() => {
                              setRenamingPasskey({ id: passkey.id, name: passkey.name });
                              setRenameDraft(passkey.name);
                            }}
                          >
                            <Pencil className="mr-1 size-3" aria-hidden="true" />
                            改名
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-7 px-2 text-xs text-destructive hover:text-destructive"
                            disabled={busy || !removable}
                            title={removable ? '删除通行密钥' : '至少保留一种：通行密钥或验证器'}
                            onClick={() =>
                              setConfirmAction({
                                kind: 'delete-passkey',
                                id: passkey.id,
                                name: passkey.name,
                              })
                            }
                          >
                            <Trash2 className="mr-1 size-3" aria-hidden="true" />
                            删除
                          </Button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* ── TOTP Authenticator App ── */}
            <div className="rounded-lg border border-border/80 bg-background/60 p-4" data-testid="security-totp-card">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Lock className="size-4 text-muted-foreground" aria-hidden="true" />
                  <h3 className="text-sm font-semibold text-foreground">验证器 App</h3>
                  <Badge variant={security.totp ? 'default' : 'secondary'} className="text-[11px]">
                    {security.totp
                      ? `已设置 · ${formatSecurityTime(security.totp.addedAt)}`
                      : '未设置'}
                  </Badge>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 px-2.5 text-xs"
                    disabled={busy}
                    onClick={() => {
                      void handleStartTotp();
                    }}
                    data-testid="security-totp-setup-button"
                  >
                    {security.totp ? '重新设置验证器' : '设置验证器'}
                  </Button>
                  {security.totp && !security.restricted && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-7 px-2.5 text-xs text-destructive hover:text-destructive"
                      disabled={busy || !removable}
                      title={removable ? '删除验证器' : '至少保留一种：通行密钥或验证器'}
                      onClick={() => setConfirmAction({ kind: 'disable-totp' })}
                      data-testid="security-totp-disable-button"
                    >
                      删除验证器
                    </Button>
                  )}
                </div>
              </div>

              <p className="mt-1.5 text-xs text-muted-foreground">
                登录时先输入密码，再输入 Microsoft Authenticator、Google Authenticator 等 App 里的 6 位验证码。
              </p>

              {totpSetup && (
                <div
                  className="mt-3 space-y-3 rounded-lg border border-border bg-muted/25 p-3.5"
                  data-testid="security-totp-enroll"
                >
                  <p className="text-xs font-medium text-foreground">
                    1. 在验证器 App 里选择“添加账户”→“其他账户”，扫描二维码：
                  </p>
                  {totpSetup.qr.length > 0 && <QrCodeMatrix matrix={totpSetup.qr} />}
                  <p className="text-xs text-muted-foreground">
                    无法扫码时，手动输入密钥：
                    <code className="ml-1 rounded bg-background px-1.5 py-0.5 font-mono text-foreground">
                      {totpSetup.secret.replace(/(.{4})/g, '$1 ').trim()}
                    </code>
                  </p>
                  <form
                    className="flex flex-wrap items-end gap-2"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void handleConfirmTotp();
                    }}
                  >
                    <label className="flex flex-col gap-1 text-xs">
                      <span className="text-muted-foreground">2. 输入 App 显示的 6 位验证码</span>
                      <Input
                        value={totpCode}
                        onChange={(event) => setTotpCode(event.target.value)}
                        inputMode="numeric"
                        autoComplete="one-time-code"
                        maxLength={7}
                        placeholder="000000"
                        className="h-8 w-36 font-mono text-sm"
                        required
                        data-testid="security-totp-code-input"
                      />
                    </label>
                    <Button
                      type="submit"
                      size="sm"
                      disabled={busy || totpCode.trim().length < 6}
                      data-testid="security-totp-confirm-button"
                    >
                      确认并启用
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setTotpSetup(null);
                        setTotpCode('');
                      }}
                    >
                      取消
                    </Button>
                  </form>
                </div>
              )}
            </div>

            {/* ── API Access Tokens ── */}
            {!security.restricted && (
              <div className="rounded-lg border border-border/80 bg-background/60 p-4" data-testid="security-tokens-card">
                <div className="flex items-center gap-2">
                  <h3 className="text-sm font-semibold text-foreground">访问令牌</h3>
                  <Badge variant="secondary" className="text-[11px]">
                    {security.tokens.length} 个
                  </Badge>
                </div>
                <p className="mt-1.5 text-xs text-muted-foreground">
                  给脚本调用 API：
                  <code className="mx-1 rounded bg-muted px-1 py-0.5 font-mono">
                    Authorization: Bearer cdy_…
                  </code>
                  ，最长 30 天，只显示一次；不能修改登录安全或密码。
                </p>

                {createdToken && (
                  <div
                    className="mt-3 space-y-2 rounded-md border border-emerald-500/40 bg-emerald-500/5 p-3"
                    data-testid="security-created-token"
                  >
                    <p className="text-xs font-medium text-foreground">
                      新访问令牌（只显示这一次）：
                    </p>
                    <pre className="overflow-x-auto rounded border border-border bg-background px-2.5 py-2 font-mono text-xs text-foreground">
                      <code>{createdToken}</code>
                    </pre>
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        size="sm"
                        className="h-7 px-2.5 text-xs"
                        onClick={() => {
                          void handleCopyToken();
                        }}
                      >
                        {copiedToken ? (
                          <>
                            <Check className="mr-1 size-3.5" aria-hidden="true" />
                            已复制
                          </>
                        ) : (
                          <>
                            <Copy className="mr-1 size-3.5" aria-hidden="true" />
                            复制令牌
                          </>
                        )}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2.5 text-xs"
                        onClick={() => {
                          setCreatedToken('');
                          setCopiedToken(false);
                        }}
                      >
                        隐藏
                      </Button>
                    </div>
                  </div>
                )}

                {security.tokens.length > 0 && (
                  <div className="mt-3 divide-y divide-border/70 rounded-md border border-border/70">
                    {security.tokens.map((token) => (
                      <div
                        key={token.id}
                        className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5"
                        data-testid={`security-token-${token.id}`}
                      >
                        <div className="min-w-0">
                          <p className="truncate text-sm font-medium text-foreground">{token.name}</p>
                          <p className="text-xs text-muted-foreground">
                            <code className="font-mono">cdy_{token.id}_…</code> · 创建于{' '}
                            {formatSecurityTime(token.createdAt)} · {formatSecurityTime(token.expiresAt)}{' '}
                            过期
                          </p>
                        </div>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-7 px-2.5 text-xs text-destructive hover:text-destructive"
                          disabled={busy}
                          onClick={() =>
                            setConfirmAction({
                              kind: 'revoke-token',
                              id: token.id,
                              name: token.name,
                            })
                          }
                          data-testid={`security-token-revoke-${token.id}`}
                        >
                          撤销
                        </Button>
                      </div>
                    ))}
                  </div>
                )}

                <form
                  className="mt-3 flex flex-wrap items-end gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void handleCreateToken();
                  }}
                >
                  <label className="flex min-w-[180px] flex-1 flex-col gap-1 text-xs">
                    <span className="text-muted-foreground">名称</span>
                    <Input
                      value={tokenName}
                      onChange={(event) => setTokenName(event.target.value)}
                      maxLength={60}
                      placeholder="例如：备份脚本"
                      className="h-8 text-sm"
                      required
                      data-testid="security-token-name-input"
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-xs">
                    <span className="text-muted-foreground">有效期</span>
                    <select
                      value={tokenDays}
                      onChange={(event) => setTokenDays(event.target.value)}
                      className="h-8 rounded-md border border-input bg-background px-2.5 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                      data-testid="security-token-days-select"
                    >
                      <option value="1">1 天</option>
                      <option value="7">7 天</option>
                      <option value="30">30 天</option>
                    </select>
                  </label>
                  <Button
                    type="submit"
                    size="sm"
                    disabled={busy || !canCreateTokens || !tokenName.trim()}
                    title={canCreateTokens ? undefined : '先设置通行密钥或验证器，并用它登录'}
                    data-testid="security-token-create-button"
                  >
                    创建令牌
                  </Button>
                </form>
              </div>
            )}

            {/* ── Change Password (Collapsible) ── */}
            {!security.restricted && (
              <div className="rounded-lg border border-border/80 bg-background/60">
                <button
                  type="button"
                  className="flex w-full items-center justify-between gap-2 px-4 py-3 text-left text-sm font-semibold text-foreground hover:bg-muted/30"
                  aria-expanded={passwordOpen}
                  onClick={() => setPasswordOpen((prev) => !prev)}
                  data-testid="security-password-toggle"
                >
                  <span className="flex items-center gap-2">
                    {passwordOpen ? (
                      <ChevronDown className="size-4 text-muted-foreground" aria-hidden="true" />
                    ) : (
                      <ChevronRight className="size-4 text-muted-foreground" aria-hidden="true" />
                    )}
                    修改密码
                  </span>
                  <span className="text-xs font-normal text-muted-foreground">
                    修改后将登出所有会话
                  </span>
                </button>

                {passwordOpen && (
                  <form
                    className="space-y-3 border-t border-border/70 px-4 py-3.5"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void handleChangePassword();
                    }}
                  >
                    <p className="text-xs text-muted-foreground">
                      修改密码后，本账号的所有登录会话都会失效，需要重新登录。新密码至少 12 位。
                    </p>
                    <div className="grid gap-3 sm:grid-cols-3">
                      <label className="flex flex-col gap-1 text-xs">
                        <span className="text-muted-foreground">当前密码</span>
                        <Input
                          type="password"
                          value={currentPassword}
                          onChange={(event) => setCurrentPassword(event.target.value)}
                          autoComplete="current-password"
                          className="h-8 text-sm"
                          required
                        />
                      </label>
                      <label className="flex flex-col gap-1 text-xs">
                        <span className="text-muted-foreground">新密码</span>
                        <Input
                          type="password"
                          value={newPassword}
                          onChange={(event) => setNewPassword(event.target.value)}
                          autoComplete="new-password"
                          minLength={12}
                          className="h-8 text-sm"
                          required
                        />
                      </label>
                      <label className="flex flex-col gap-1 text-xs">
                        <span className="text-muted-foreground">确认新密码</span>
                        <Input
                          type="password"
                          value={confirmPassword}
                          onChange={(event) => setConfirmPassword(event.target.value)}
                          autoComplete="new-password"
                          minLength={12}
                          className="h-8 text-sm"
                          required
                        />
                      </label>
                    </div>
                    <div className="flex justify-end">
                      <Button type="submit" size="sm" disabled={busy}>
                        更新密码
                      </Button>
                    </div>
                  </form>
                )}
              </div>
            )}
          </div>
        )}
      </section>

      {/* Rename Passkey Dialog */}
      <Dialog
        open={Boolean(renamingPasskey)}
        onOpenChange={(open) => {
          if (!open) setRenamingPasskey(null);
        }}
      >
        <DialogContent className="max-w-sm">
          <DialogTitle>重命名通行密钥</DialogTitle>
          <form
            className="mt-3 space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              void handleRenamePasskey();
            }}
          >
            <Input
              value={renameDraft}
              onChange={(event) => setRenameDraft(event.target.value)}
              maxLength={60}
              placeholder="通行密钥名称"
              required
            />
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setRenamingPasskey(null)}
              >
                取消
              </Button>
              <Button type="submit" size="sm" disabled={busy || !renameDraft.trim()}>
                保存
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Destructive Security Action Confirmation Dialog */}
      <Dialog
        open={Boolean(confirmAction)}
        onOpenChange={(open) => {
          if (!open) setConfirmAction(null);
        }}
      >
        <DialogContent className="max-w-md">
          <DialogTitle>
            {confirmAction?.kind === 'delete-passkey'
              ? '删除通行密钥'
              : confirmAction?.kind === 'disable-totp'
                ? '删除验证器'
                : '撤销访问令牌'}
          </DialogTitle>
          <p className="mt-2 text-sm text-muted-foreground">
            {confirmAction?.kind === 'delete-passkey'
              ? `确定删除通行密钥“${confirmAction.name}”吗？本账号其他登录会话将会失效。`
              : confirmAction?.kind === 'disable-totp'
                ? '确定删除验证器吗？之后只能用通行密钥登录，本账号其他登录会话将会失效。'
                : confirmAction?.kind === 'revoke-token'
                  ? `确定撤销访问令牌“${confirmAction.name}”吗？使用它的脚本会立即失去访问权限。`
                  : ''}
          </p>
          <div className="mt-4 flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setConfirmAction(null)}
            >
              取消
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={busy}
              onClick={() => {
                void handleConfirmDestructive();
              }}
              data-testid="security-confirm-destructive"
            >
              确认
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

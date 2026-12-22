import { useState } from 'react';
import { Ban, CheckCircle2, KeyRound, MoreHorizontal, UserPlus } from 'lucide-react';

import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import { AdminBlock } from '@/modules/workbench-shell/panels/admin/AdminBlock';
import type { AdminUser } from '@/modules/workbench-shell/panels/admin/adminModel';
import type { AdminResource } from '@/modules/workbench-shell/panels/admin/useAdminResource';
import {
  SettingsDialog,
  SettingsField,
  SettingsFormDialog,
} from '@/modules/workbench-shell/panels/settings/SettingsDialog';
import { formatFullTime } from '@/modules/workbench-shell/panels/settings/settingsUtils';
import type { NotifyFn } from '@/modules/workbench-shell/store';
import { ActionMenu, Badge, Button, Input } from '@/shared/ui';
import { cn } from '@/shared/utils';

type AdminUsersBlockProps = {
  portalApi: PortalApiClient;
  resource: AdminResource<AdminUser[]>;
  isSelf: (user: AdminUser) => boolean;
  /** A disabled account's machines show as such, so they are read again. */
  onUserEnabledChanged: () => void;
  onNotify: NotifyFn;
};

type RecoveryLink = { username: string; link: string; expiresAt: number };

type UserDialog =
  | { kind: 'create' }
  | { kind: 'enable' | 'disable' | 'reset'; user: AdminUser }
  | ({ kind: 'link' } & RecoveryLink)
  | null;

function securityText({ security }: AdminUser): string {
  const factors = [security?.passkeys ? `通行密钥 ${security.passkeys}` : '', security?.totp ? '验证器' : ''].filter(Boolean);
  const link = security?.recoveryExpiresAt ? ` · 设置链接 ${formatFullTime(security.recoveryExpiresAt)} 前有效` : '';
  return `${factors.join(' · ') || '还没设置安全验证'}${link}`;
}

type CreateUserDialogProps = {
  onCreate: (username: string, password: string) => Promise<void>;
  onClose: () => void;
};

function CreateUserDialog({ onCreate, onClose }: CreateUserDialogProps) {
  // What is typed; the Portal checks both again.
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  return (
    <SettingsFormDialog title="创建用户" submitLabel="创建" onClose={onClose} onSubmit={() => onCreate(username.trim(), password)}>
      <SettingsField label="用户名">
        <Input
          value={username}
          onChange={(event) => setUsername(event.target.value)}
          autoComplete="off"
          minLength={3}
          maxLength={32}
          pattern="[a-z][a-z0-9_\-]{2,31}"
          placeholder="alice"
          required
          data-testid="admin-user-name"
        />
      </SettingsField>
      <SettingsField label="初始密码">
        <Input
          type="password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          autoComplete="new-password"
          minLength={12}
          maxLength={1024}
          required
          data-testid="admin-user-password"
        />
      </SettingsField>
      <p className="text-xs text-muted-foreground">
        用户名 3–32 位，小写字母开头，可含数字、下划线和连字符；密码至少 12 个字符。新账号没有机器，也看不到你的机器和会话。
      </p>
    </SettingsFormDialog>
  );
}

function RecoveryLinkDialog({ username, link, expiresAt, onClose }: RecoveryLink & { onClose: () => void }) {
  // Says on the button itself whether the link reached the clipboard.
  const [copyLabel, setCopyLabel] = useState('复制链接');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
      setCopyLabel('已复制');
    } catch {
      setCopyLabel('请手动复制');
    }
  };
  return (
    <SettingsDialog title={`${username} 的设置链接`} onClose={onClose}>
      <div className="space-y-3">
        <p className="text-sm text-muted-foreground">
          {formatFullTime(expiresAt)} 前有效，只能用一次。请通过可信渠道发给本人；对方打开后输入用户名和密码，再添加通行密钥或验证器。
        </p>
        <Input
          readOnly
          value={link}
          aria-label="一次性设置链接"
          onFocus={(event) => event.target.select()}
          data-testid="admin-recovery-link"
        />
        <div className="flex justify-between gap-2">
          <Button type="button" variant="outline" size="sm" onClick={() => void copy()}>{copyLabel}</Button>
          <Button type="button" variant="outline" size="sm" onClick={onClose}>关闭</Button>
        </div>
      </div>
    </SettingsDialog>
  );
}

/** Used by AdminPanel: the Portal's accounts. An administrator can only be reset, and nobody changes their own account here. */
export function AdminUsersBlock({ portalApi, resource, isSelf, onUserEnabledChanged, onNotify }: AdminUsersBlockProps) {
  // The open dialog: a change to one account, a new one, or the link a reset gave.
  const [dialog, setDialog] = useState<UserDialog>(null);
  const { data: users, reload } = resource;
  const close = () => setDialog(null);
  const userPath = (user: AdminUser) => `/users/${encodeURIComponent(user.id)}`;

  const create = async (username: string, password: string) => {
    const { user } = await portalApi.admin.request<{ user: AdminUser }>('/users', { method: 'POST', body: { username, password } });
    onNotify(`已创建用户 ${user.username}`, 'success');
    reload();
  };
  const setEnabled = async (user: AdminUser, enabled: boolean) => {
    await portalApi.admin.request(userPath(user), { method: 'PATCH', body: { enabled } });
    onNotify(`已${enabled ? '启用' : '停用'}账号 ${user.username}`, 'success');
    reload();
    onUserEnabledChanged();
  };
  // For an account that lost its device. The link is shown only this once.
  const resetSecurity = async (user: AdminUser) => {
    const { link, expiresAt } = await portalApi.admin.request<{ link: string; expiresAt: number }>(
      `${userPath(user)}/security/reset`,
      { method: 'POST', body: {} },
    );
    reload();
    setDialog({ kind: 'link', username: user.username, link, expiresAt });
    return false as const;
  };

  return (
    <AdminBlock
      title={`用户${users ? `（${users.length}）` : ''}`}
      subject="用户"
      resource={resource}
      testId="admin-users"
      actions={
        <Button type="button" variant="outline" size="sm" onClick={() => setDialog({ kind: 'create' })} data-testid="admin-user-new">
          <UserPlus className="mr-1.5 size-3.5" aria-hidden="true" />
          创建用户…
        </Button>
      }
    >
      <ul className="divide-y divide-border/70 rounded-lg border border-border/80">
        {users?.map((user) => {
          const items = isSelf(user) ? [] : [
            ...(user.enabled ? [{
              key: 'reset',
              label: '重置安全验证…',
              description: '删掉通行密钥、验证器和令牌，给一次性设置链接',
              icon: KeyRound,
              onSelect: () => setDialog({ kind: 'reset', user }),
            }] : []),
            ...(user.role === 'admin' ? [] : [user.enabled ? {
              key: 'disable',
              label: '停用…',
              description: '撤销这个账号的访问',
              icon: Ban,
              isDanger: true,
              onSelect: () => setDialog({ kind: 'disable', user }),
            } : {
              key: 'enable',
              label: '启用…',
              icon: CheckCircle2,
              onSelect: () => setDialog({ kind: 'enable', user }),
            }]),
          ];
          return (
            <li key={user.id} className="flex items-center justify-between gap-2 px-3 py-2.5" data-testid={`admin-user-${user.username}`}>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className={cn('text-sm font-medium', user.enabled ? 'text-foreground' : 'text-muted-foreground')}>{user.username}</span>
                  <Badge variant="secondary" className="text-[11px]">{user.role === 'admin' ? '管理员' : '用户'}</Badge>
                  {!user.enabled && <Badge variant="destructive" className="text-[11px]">已停用</Badge>}
                  {isSelf(user) && <Badge variant="outline" className="text-[11px]">你</Badge>}
                </div>
                <p className="text-xs text-muted-foreground">{securityText(user)}</p>
              </div>
              {items.length > 0 && (
                <ActionMenu
                  label="更多操作"
                  ariaLabel={`${user.username}：更多操作`}
                  icon={MoreHorizontal}
                  iconOnly
                  portal
                  variant="ghost"
                  size="icon"
                  triggerClassName="size-7"
                  items={items}
                />
              )}
            </li>
          );
        })}
      </ul>

      {dialog?.kind === 'create' && <CreateUserDialog onCreate={create} onClose={close} />}
      {(dialog?.kind === 'enable' || dialog?.kind === 'disable') && (
        <SettingsFormDialog
          title={dialog.kind === 'enable' ? '启用账号' : '停用账号'}
          submitLabel={dialog.kind === 'enable' ? '启用' : '停用'}
          isDanger={dialog.kind === 'disable'}
          onClose={close}
          onSubmit={() => setEnabled(dialog.user, dialog.kind === 'enable')}
        >
          <p className="text-sm text-muted-foreground">
            {dialog.kind === 'enable' ? '启用' : '停用'}账号 {dialog.user.username}？这个账号的旧登录会话会失效。
          </p>
        </SettingsFormDialog>
      )}
      {dialog?.kind === 'reset' && (
        <SettingsFormDialog
          title={`重置 ${dialog.user.username} 的安全验证`}
          submitLabel="重置"
          isDanger
          onClose={close}
          onSubmit={() => resetSecurity(dialog.user)}
        >
          <p className="text-sm text-muted-foreground">
            会删除其全部通行密钥、验证器和访问令牌，并让其所有登录会话失效。之后生成一次性设置链接（24 小时内有效），请通过可信渠道发给本人。
          </p>
        </SettingsFormDialog>
      )}
      {dialog?.kind === 'link' && (
        <RecoveryLinkDialog username={dialog.username} link={dialog.link} expiresAt={dialog.expiresAt} onClose={close} />
      )}
    </AdminBlock>
  );
}

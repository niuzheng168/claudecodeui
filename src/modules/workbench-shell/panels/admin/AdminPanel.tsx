import { useCallback, useEffect, useRef } from 'react';

import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import { AdminActivityBlock } from '@/modules/workbench-shell/panels/admin/AdminActivityBlock';
import type {
  ActivitySettings,
  AdminNodes,
  AdminUser,
} from '@/modules/workbench-shell/panels/admin/adminModel';
import { AdminNodesBlock } from '@/modules/workbench-shell/panels/admin/AdminNodesBlock';
import { AdminUsersBlock } from '@/modules/workbench-shell/panels/admin/AdminUsersBlock';
import { useAdminResource } from '@/modules/workbench-shell/panels/admin/useAdminResource';
import { useNodeUpdates } from '@/modules/workbench-shell/panels/settings/nodeUpdates';
import { useVisibleInterval } from '@/modules/workbench-shell/panels/settings/useVisibleInterval';
import type { NotifyFn } from '@/modules/workbench-shell/store';

const NODES_REFRESH_MS = 30_000;
/** The Portal checks every account's machines before it answers. */
const NODES_TIMEOUT_MS = 90_000;

export type AdminPanelProps = {
  portalApi: PortalApiClient;
  /** The signed-in administrator, whose own account cannot be changed here. */
  principal?: { id?: string; username?: string } | null;
  onNotify: NotifyFn;
};

/** Used by SettingsPanel as its 管理 tab, for administrators: all machines, the accounts, and session activity's parameters. */
export function AdminPanel({ portalApi, principal, onNotify }: AdminPanelProps) {
  const nodes = useAdminResource(
    useCallback(() => portalApi.admin.request<AdminNodes>('/nodes', { timeoutMs: NODES_TIMEOUT_MS }), [portalApi]),
  );
  const users = useAdminResource(
    useCallback(async () => (await portalApi.admin.request<{ users?: AdminUser[] }>('/users')).users ?? [], [portalApi]),
  );
  const activity = useAdminResource(
    useCallback(async () => (await portalApi.activity.getSettings()) as ActivitySettings, [portalApi]),
  );

  const { reload: reloadNodes } = nodes;
  useVisibleInterval(() => {
    if (nodes.data && !nodes.loading) reloadNodes();
  }, NODES_REFRESH_MS);

  // A machine that got its new version shows it.
  const { finished } = useNodeUpdates(portalApi);
  const finishedRef = useRef(finished);
  useEffect(() => {
    if (finishedRef.current === finished) return;
    finishedRef.current = finished;
    reloadNodes();
  }, [finished, reloadNodes]);

  const isSelf = (user: AdminUser) =>
    principal?.id ? user.id === principal.id : user.username === principal?.username;

  return (
    <div className="space-y-6" data-testid="admin-panel">
      <AdminNodesBlock portalApi={portalApi} resource={nodes} />
      <AdminUsersBlock
        portalApi={portalApi}
        resource={users}
        isSelf={isSelf}
        onUserEnabledChanged={reloadNodes}
        onNotify={onNotify}
      />
      <AdminActivityBlock portalApi={portalApi} resource={activity} />
    </div>
  );
}

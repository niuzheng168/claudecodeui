import { useCallback, useState } from 'react';
import { ArrowUpCircle, Loader2 } from 'lucide-react';

import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import { AdminBlock } from '@/modules/workbench-shell/panels/admin/AdminBlock';
import {
  ADMIN_NODES_PAGE_SIZE,
  ADMIN_NODE_FILTERS,
  adminNodeOwners,
  adminNodeStatus,
  filterAdminNodes,
  runningCodey,
} from '@/modules/workbench-shell/panels/admin/adminModel';
import type {
  AdminNode,
  AdminNodeFilter,
  AdminNodes,
} from '@/modules/workbench-shell/panels/admin/adminModel';
import type { AdminResource } from '@/modules/workbench-shell/panels/admin/useAdminResource';
import { useNowMs } from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import {
  nodeUpdateFailed,
  nodeUpdateLabel,
  useNodeUpdates,
} from '@/modules/workbench-shell/panels/settings/nodeUpdates';
import type { NodeUpdateRecord } from '@/modules/workbench-shell/panels/settings/nodeUpdates';
import { SettingsFormDialog } from '@/modules/workbench-shell/panels/settings/SettingsDialog';
import { formatFullTime, relativeTime } from '@/modules/workbench-shell/panels/settings/settingsUtils';
import { Badge, Button, Input } from '@/shared/ui';
import { cn } from '@/shared/utils';

const STATUS_DOTS = Object.freeze({ online: 'bg-emerald-500', stale: 'bg-destructive', unknown: 'bg-amber-400' });

type AdminNodesBlockProps = {
  portalApi: PortalApiClient;
  resource: AdminResource<AdminNodes>;
};

type AdminNodeRowProps = {
  node: AdminNode;
  latestVersion: string | null;
  update: NodeUpdateRecord | null;
  now: number;
  onUpdate: (nodeId: string) => void;
};

function AdminNodeRow({ node, latestVersion, update, now, onUpdate }: AdminNodeRowProps) {
  const { group, label } = adminNodeStatus(node);
  const codey = runningCodey(node);
  const online = node.status === 'workspace_online';
  const canUpdate = Boolean(latestVersion && online && codey?.version !== latestVersion && !update?.active);
  const checked = relativeTime(node.workspaceHealth?.checkedAt, now);
  const cell = 'px-2 py-2 align-top';
  const muted = 'block text-[11px] text-muted-foreground';
  return (
    <tr className="hover:bg-muted/20" data-testid={`admin-node-${node.id}`}>
      <td className={cn(cell, 'pl-0')}>
        <span className="font-medium text-foreground">{node.name || node.id}</span>
        <span className={cn(muted, 'break-all')}>{[node.region, node.id].filter(Boolean).join(' · ')}</span>
      </td>
      <td className={cell}>
        {node.owner.username || node.owner.id}
        {!node.owner.username
          ? <span className={muted}>账号不可用</span>
          : !node.owner.enabled && <span className={muted}>已停用</span>}
      </td>
      <td className={cell}>
        <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
          <span className={cn('size-2 shrink-0 rounded-full', STATUS_DOTS[group])} aria-hidden="true" />
          {label}
        </span>
        <span className={muted}>{checked ? `${checked}检查` : '还没有检查结果'}</span>
      </td>
      <td
        className={cell}
        title={[codey?.commit && `Commit ${codey.commit}`, codey?.releaseId && `发行版 ${codey.releaseId}`].filter(Boolean).join('\n') || undefined}
      >
        {codey ? (
          <>
            <span className="font-medium text-foreground">{codey.version}</span>
            <span className={muted}>
              {[codey.commit?.slice(0, 8), codey.nodeMajor && `Node ${codey.nodeMajor}`].filter(Boolean).join(' · ')}
            </span>
          </>
        ) : (
          <span className="text-muted-foreground">版本未知</span>
        )}
      </td>
      <td className={cn(cell, 'pr-0')}>
        <div className="flex flex-wrap items-center gap-1.5">
          {update && (
            <Badge
              variant={nodeUpdateFailed(update) ? 'destructive' : 'outline'}
              className="text-[11px]"
              title={update.message || undefined}
              data-testid={`admin-node-update-status-${node.id}`}
            >
              {update.active && <Loader2 className="mr-1 size-3 animate-spin" aria-hidden="true" />}
              {nodeUpdateLabel(update)}
            </Badge>
          )}
          {canUpdate ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 px-2.5 text-xs"
              onClick={() => onUpdate(node.id)}
              data-testid={`admin-node-update-${node.id}`}
            >
              {update ? '重试' : '更新'}
            </Button>
          ) : (
            !update && (
              <span className="text-muted-foreground">
                {latestVersion && online && codey?.version === latestVersion ? '已是最新' : '—'}
              </span>
            )
          )}
        </div>
        {update && nodeUpdateFailed(update) && update.message && (
          <span className="mt-1 block max-w-64 text-[11px] text-destructive">{update.message}</span>
        )}
      </td>
    </tr>
  );
}

/** Used by AdminPanel: every account's machines, and updating them. */
export function AdminNodesBlock({ portalApi, resource }: AdminNodesBlockProps) {
  const now = useNowMs(30_000);
  const { updates, batches, update, updateAll } = useNodeUpdates(portalApi);
  // Which machines the table lists; batch updates touch only these.
  const [filter, setFilter] = useState<AdminNodeFilter>({ status: 'all', owner: '', query: '' });
  // The page of the table, from 1.
  const [page, setPage] = useState(1);
  // Updating many machines at once is asked about first.
  const [confirming, setConfirming] = useState(false);
  const { data } = resource;

  const nodes = data?.nodes ?? [];
  const latestVersion = data?.latestRelease?.version ?? null;
  const owners = adminNodeOwners(nodes);
  // An account that lost its last machine no longer filters.
  const owner = owners.some((item) => item.id === filter.owner) ? filter.owner : '';
  const shown = filterAdminNodes(nodes, { ...filter, owner });
  const online = shown.filter((node) => node.status === 'workspace_online');
  const outdated = latestVersion ? online.filter((node) => runningCodey(node)?.version !== latestVersion) : [];
  const pages = Math.max(1, Math.ceil(shown.length / ADMIN_NODES_PAGE_SIZE));
  const currentPage = Math.min(page, pages);
  const start = (currentPage - 1) * ADMIN_NODES_PAGE_SIZE;
  const rows = shown.slice(start, start + ADMIN_NODES_PAGE_SIZE);

  const changeFilter = (patch: Partial<AdminNodeFilter>) => {
    setFilter((prev) => ({ ...prev, ...patch }));
    setPage(1);
  };
  const updateNode = useCallback(
    (nodeId: string) => void update(nodeId, { admin: true, targetVersion: latestVersion }),
    [latestVersion, update],
  );

  return (
    <AdminBlock
      title="全部机器"
      subject="全部机器"
      resource={resource}
      testId="admin-nodes"
      actions={
        <>
          {latestVersion && <Badge variant="outline" className="font-mono text-xs">最新 {latestVersion}</Badge>}
          {latestVersion && online.length > 0 && (
            <Button
              type="button"
              size="sm"
              disabled={batches.admin.running || outdated.length === 0}
              onClick={() => setConfirming(true)}
              data-testid="admin-nodes-update-all"
            >
              {batches.admin.running
                ? <Loader2 className="mr-1.5 size-3.5 animate-spin" aria-hidden="true" />
                : outdated.length > 0 && <ArrowUpCircle className="mr-1.5 size-3.5" aria-hidden="true" />}
              {batches.admin.running
                ? '正在批量更新…'
                : outdated.length > 0 ? `一键更新全部 (${outdated.length})` : '全部已是最新'}
            </Button>
          )}
          {data && <span className="text-xs text-muted-foreground">快照于 {formatFullTime(data.generatedAt)}</span>}
        </>
      }
    >
      {batches.admin.message && (
        <p className={cn('text-xs', batches.admin.isError ? 'text-destructive' : 'text-muted-foreground')} role="status">
          {batches.admin.message}
        </p>
      )}
      {data && (
        <p className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground" data-testid="admin-nodes-summary">
          {([
            ['台机器', data.summary.total],
            ['个账号', data.summary.owners],
            ['台在线', data.summary.online],
            ['台暂未连通', data.summary.stale],
            ['台未知', data.summary.unknown],
          ] as const).map(([label, count]) => (
            <span key={label}><strong className="text-sm text-foreground">{count}</strong> {label}</span>
          ))}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <div role="group" aria-label="按状态筛选机器" className="inline-flex rounded-md border border-border bg-muted/30 p-0.5">
          {ADMIN_NODE_FILTERS.map(([value, label]) => (
            <button
              key={value}
              type="button"
              aria-pressed={filter.status === value}
              onClick={() => changeFilter({ status: value })}
              className={cn(
                'rounded px-2.5 py-1 text-xs font-medium transition-colors',
                filter.status === value ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground',
              )}
            >
              {label}
            </button>
          ))}
        </div>
        {owners.length > 1 && (
          <select
            aria-label="按账号筛选机器"
            value={owner}
            onChange={(event) => changeFilter({ owner: event.target.value })}
            className="h-8 max-w-56 rounded-md border border-input bg-background px-2.5 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
            data-testid="admin-node-owner"
          >
            <option value="">全部账号</option>
            {owners.map((item) => (
              <option key={item.id} value={item.id}>
                {item.username || item.id}{!item.username ? '（账号不可用）' : item.enabled ? '' : '（已停用）'}
              </option>
            ))}
          </select>
        )}
        <Input
          type="search"
          value={filter.query}
          onChange={(event) => changeFilter({ query: event.target.value })}
          placeholder="搜索机器、ID、区域、账号或版本"
          aria-label="搜索机器"
          className="h-8 min-w-48 flex-1 text-xs"
          data-testid="admin-node-search"
        />
      </div>

      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">{nodes.length ? '没有符合筛选的机器' : '还没有人添加机器'}</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[42rem] border-collapse text-left text-xs text-foreground">
            <thead>
              <tr className="border-b border-border text-[11px] text-muted-foreground">
                {['机器', '账号', '状态', 'Codey', '操作'].map((title, index) => (
                  <th key={title} className={cn('px-2 py-2 font-medium', index === 0 && 'pl-0')}>{title}</th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border/60">
              {rows.map((node) => (
                <AdminNodeRow
                  key={node.id}
                  node={node}
                  latestVersion={latestVersion}
                  update={updates[node.id] ?? null}
                  now={now}
                  onUpdate={updateNode}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
      {pages > 1 && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>
            显示第 {start + 1}–{start + rows.length} 台，共 {shown.length} 台（第 {currentPage} / {pages} 页）
          </span>
          <span className="flex gap-2">
            <Button type="button" variant="outline" size="sm" disabled={currentPage <= 1} onClick={() => setPage(currentPage - 1)}>
              上一页
            </Button>
            <Button type="button" variant="outline" size="sm" disabled={currentPage >= pages} onClick={() => setPage(currentPage + 1)}>
              下一页
            </Button>
          </span>
        </div>
      )}
      <p className="text-xs text-muted-foreground">
        版本来自机器的 HTTPS 健康检查；管理员可批量或单台远程更新所有在线节点，更新时节点会短暂重启。
      </p>

      {confirming && latestVersion && (
        <SettingsFormDialog
          title="批量更新机器"
          submitLabel="更新"
          onClose={() => setConfirming(false)}
          onSubmit={async () => {
            void updateAll(outdated.map((node) => node.id), { admin: true, targetVersion: latestVersion });
          }}
        >
          <p className="text-sm text-muted-foreground">
            确定批量更新 {outdated.length} 台机器（所有筛选出的在线过期机器）到 Codey {latestVersion} 吗？更新期间各机器的 Workspace 会短暂重启。
          </p>
        </SettingsFormDialog>
      )}
    </AdminBlock>
  );
}

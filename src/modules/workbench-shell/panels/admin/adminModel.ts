import type {
  CodeyComponentInfo,
  SettingsNodeRecord,
} from '@/modules/workbench-shell/panels/settings/settingsUtils';

/** Rules of the 管理 tab, apart from React: which machines a filter lets through, and parameters in words. */

export type AdminNodeStatus = 'workspace_online' | 'workspace_unreachable' | 'owner_disabled' | 'unknown';

export type AdminNodeOwner = { id: string; username: string | null; enabled: boolean };

export type AdminNode = Pick<SettingsNodeRecord, 'workspaceHealth' | 'components'> & {
  id: string;
  name: string;
  region?: string;
  owner: AdminNodeOwner;
  status: AdminNodeStatus;
};

/** `GET /api/admin/nodes` */
export type AdminNodes = {
  generatedAt: number;
  latestRelease: { version: string } | null;
  summary: { total: number; owners: number; online: number; stale: number; unknown: number };
  nodes: AdminNode[];
};

/** An account in `GET /api/admin/users`. */
export type AdminUser = {
  id: string;
  username: string;
  role: string;
  enabled: boolean;
  security?: { passkeys?: number; totp?: boolean; recoveryExpiresAt?: number | null };
};

/** `/api/workbench/activity-settings` */
export type ActivitySettings = {
  values: Record<string, number>;
  specs: Record<string, { scope: 'node' | 'portal'; default: number; min: number; max: number }>;
};

export type AdminNodeGroup = 'online' | 'stale' | 'unknown';
export type AdminNodeFilter = { status: 'all' | AdminNodeGroup; owner: string; query: string };

export const ADMIN_NODES_PAGE_SIZE = 20;

export const ADMIN_NODE_FILTERS: ReadonlyArray<readonly [AdminNodeFilter['status'], string]> = [
  ['all', '全部'],
  ['online', '在线'],
  ['stale', '暂未连通'],
  ['unknown', '未知'],
];

const NODE_STATUS: Readonly<Record<AdminNodeStatus, { group: AdminNodeGroup; label: string }>> = Object.freeze({
  workspace_online: { group: 'online', label: 'Workspace 在线' },
  workspace_unreachable: { group: 'stale', label: 'Workspace 暂未连通' },
  owner_disabled: { group: 'unknown', label: '账号已停用' },
  unknown: { group: 'unknown', label: '状态未知' },
});

export const adminNodeStatus = (node: AdminNode) => NODE_STATUS[node.status] ?? NODE_STATUS.unknown;

/** What each activity parameter does. */
export const ACTIVITY_PARAMETERS: Readonly<Record<string, string>> = Object.freeze({
  urgentMergeMs: '等你、出错的变化合并多久再发',
  batchMs: '其他变化攒多久发一次',
  batchSessions: '攒够多少个会话就发',
  heartbeatMs: '没有变化时多久报一次平安',
  scanMs: '机器多久检查一次会话状态',
  settleMs: '一轮结束后多久没新一轮算停下来',
  summaryTurns: '连续运行时每几轮写一次摘要',
  summaryMs: '连续运行时最长多久写一次摘要',
  summaryMinIntervalMs: '同一会话两次摘要至少隔多久',
  summaryConcurrency: '每台机器同时写几个摘要',
  offlineMs: '多久没上报算机器离线',
  notifyWaitingMs: '等你多久后才推送',
  idleDays: '空闲会话在概览里留几天',
  retentionDays: '摘要保留几天',
});

/** A parameter's value in words: milliseconds as seconds, minutes or hours. */
export function parameterText(key: string, value: number): string {
  if (key.endsWith('Days')) return `${value} 天`;
  if (!key.endsWith('Ms')) return String(value);
  if (value && value % 3_600_000 === 0) return `${value / 3_600_000} 小时`;
  if (value && value % 60_000 === 0) return `${value / 60_000} 分钟`;
  return value % 1_000 === 0 ? `${value / 1_000} 秒` : `${value} 毫秒`;
}

/** The Codey the machine's health check saw running; a component's version alone does not say what runs. */
export function runningCodey(node: AdminNode): CodeyComponentInfo | null {
  const component = node.components?.codey;
  return node.workspaceHealth?.reachable
    && component?.source === 'workspace_health'
    && component.version === node.workspaceHealth.version
    ? component
    : null;
}

const ownerName = (owner: AdminNodeOwner): string => owner.username || owner.id;

/** The machines the filter lets through, by account and then name. */
export function filterAdminNodes(nodes: readonly AdminNode[], { status, owner, query }: AdminNodeFilter): AdminNode[] {
  const needle = query.trim().toLowerCase();
  return nodes
    .filter((node) => {
      if (status !== 'all' && adminNodeStatus(node).group !== status) return false;
      if (owner && node.owner.id !== owner) return false;
      if (!needle) return true;
      const codey = runningCodey(node);
      return [
        node.name, node.id, node.region, node.owner.username, node.owner.id, codey?.version, codey?.commit, codey?.releaseId,
      ].filter(Boolean).join(' ').toLowerCase().includes(needle);
    })
    .sort((left, right) =>
      ownerName(left.owner).localeCompare(ownerName(right.owner))
      || (left.name || left.id).localeCompare(right.name || right.id)
      || left.id.localeCompare(right.id));
}

/** The accounts that have machines, for the account filter. */
export function adminNodeOwners(nodes: readonly AdminNode[]): AdminNodeOwner[] {
  return [...new Map(nodes.map((node) => [node.owner.id, node.owner])).values()]
    .sort((left, right) => ownerName(left).localeCompare(ownerName(right)));
}

import { ArrowUpCircle, Crown, Loader2, MoreHorizontal, Palette, Trash2 } from 'lucide-react';

import {
  nodeUpdateFailed,
  nodeUpdateLabel,
} from '@/modules/workbench-shell/panels/settings/nodeUpdates';
import type { NodeUpdateRecord } from '@/modules/workbench-shell/panels/settings/nodeUpdates';
import {
  NETWORK_LABELS,
  relativeTime,
  verifiedCodey,
} from '@/modules/workbench-shell/panels/settings/settingsUtils';
import type { SettingsNodeRecord } from '@/modules/workbench-shell/panels/settings/settingsUtils';
import { ActionMenu, Badge, Button } from '@/shared/ui';
import { cn } from '@/shared/utils';

type MachineCardProps = {
  node: SettingsNodeRecord;
  isMain: boolean;
  /** The published Codey version; null when nothing is published. */
  latestVersion: string | null;
  update: NodeUpdateRecord | null;
  now: number;
  onUpdate: () => void;
  onEdit: () => void;
  onSetMain: () => void;
  onRemove: () => void;
};

/** What the Portal knows about reaching the machine's Workspace. */
function reachability(node: SettingsNodeRecord): { dot: string; text: string } {
  const health = node.workspaceHealth;
  if (!node.workspaceAvailable) {
    return { dot: 'bg-amber-400', text: NETWORK_LABELS[node.networkMode ?? ''] ? '待检查' : '需要重新接入' };
  }
  if (!Number.isFinite(health?.checkedAt)) return { dot: 'bg-amber-400', text: '待检查' };
  return health?.reachable
    ? { dot: 'bg-emerald-500', text: 'Workspace 可达' }
    : { dot: 'bg-destructive', text: 'Workspace 暂不可达' };
}

/** Used by MachinesSection for one machine of the account. */
export function MachineCard({
  node,
  isMain,
  latestVersion,
  update,
  now,
  onUpdate,
  onEdit,
  onSetMain,
  onRemove,
}: MachineCardProps) {
  const name = node.name || node.id;
  const { dot, text } = reachability(node);
  const codey = verifiedCodey(node);
  const canUpdate = Boolean(
    latestVersion && node.workspaceHealth?.reachable && codey?.version !== latestVersion && !update?.active,
  );
  const checked = relativeTime(node.workspaceHealth?.checkedAt, now);
  const details = [
    text,
    codey?.version ? `Codey ${codey.version}` : 'Codey 版本未知',
    codey?.commit ? `源码 ${codey.commit.slice(0, 8)}` : '',
    codey?.nodeMajor ? `Node ${codey.nodeMajor}` : '',
    node.platform ?? '',
    node.region || '未设置区域',
    checked ? `${checked}检查` : '',
  ].filter(Boolean);

  return (
    <article
      className="rounded-lg border border-border/80 bg-background/60 p-3.5 transition-colors hover:border-border"
      data-testid={`machine-card-${node.id}`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span
            className="size-2.5 shrink-0 rounded-full bg-primary/60"
            style={/^#[0-9a-f]{6}$/i.test(node.accent ?? '') ? { backgroundColor: node.accent } : undefined}
            aria-hidden="true"
          />
          <h3 className="truncate text-sm font-semibold text-foreground" title={node.id}>{name}</h3>
          {isMain && <Badge variant="default" className="text-[11px]">主节点</Badge>}
          {NETWORK_LABELS[node.networkMode ?? ''] && (
            <Badge variant="secondary" className="text-[11px]">{NETWORK_LABELS[node.networkMode ?? '']}</Badge>
          )}
          {update && (
            <Badge
              variant={nodeUpdateFailed(update) ? 'destructive' : 'outline'}
              className="text-[11px]"
              title={update.message || undefined}
              data-testid={`machine-update-status-${node.id}`}
            >
              {update.active && <Loader2 className="mr-1 size-3 animate-spin" aria-hidden="true" />}
              {nodeUpdateLabel(update)}
            </Badge>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {canUpdate && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 px-2.5 text-xs"
              onClick={onUpdate}
              data-testid={`machine-update-${node.id}`}
            >
              <ArrowUpCircle className="mr-1 size-3.5" aria-hidden="true" />
              更新到 {latestVersion}
            </Button>
          )}
          <ActionMenu
            label="更多操作"
            ariaLabel={`${name}：更多操作`}
            icon={MoreHorizontal}
            iconOnly
            portal
            variant="ghost"
            size="icon"
            triggerClassName="size-7"
            items={[
              { key: 'edit', label: '名称、区域和颜色…', icon: Palette, onSelect: onEdit },
              ...(isMain
                ? []
                : [{ key: 'main', label: '设为主节点', description: '所有项目共用这台机器', icon: Crown, onSelect: onSetMain }]),
              {
                key: 'remove',
                label: '移除…',
                description: '撤销这台机器的门户访问',
                icon: Trash2,
                isDanger: true,
                showDividerBefore: true,
                onSelect: onRemove,
              },
            ]}
          />
        </div>
      </div>

      <div className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
        <span className={cn('size-2 shrink-0 rounded-full', dot)} aria-hidden="true" />
        <span className="min-w-0 break-words">{details.join(' · ')}</span>
      </div>

      {update?.message && nodeUpdateFailed(update) && (
        <p className="mt-2 text-xs text-destructive" role="alert">{update.message}</p>
      )}
    </article>
  );
}

import { useState } from 'react';
import { Crown } from 'lucide-react';

import { SettingsFormDialog } from '@/modules/workbench-shell/panels/settings/SettingsDialog';
import { Button } from '@/shared/ui';
import { cn } from '@/shared/utils';

export type MainNodeState = { loaded: boolean; nodeId: string | null; error: string };

/** `online` is null while nothing is known about the machine yet. */
export type MainNodeChoice = { id: string; name: string; online: boolean | null };

type MainNodeCardProps = {
  mainNode: MainNodeState;
  choices: readonly MainNodeChoice[];
  onSave: (nodeId: string | null) => Promise<void>;
};

const onlineText = (online: boolean | null) => (online === null ? '' : online ? '在线' : '离线');

/** Used by MachinesSection: which of the user's machines is the account's main node, and changing it. */
export function MainNodeCard({ mainNode, choices, onSave }: MainNodeCardProps) {
  // The machine chosen in the open dialog ('' for none); null while the dialog is closed.
  const [draft, setDraft] = useState<string | null>(null);
  const { nodeId } = mainNode;
  const current = choices.find((choice) => choice.id === nodeId) ?? null;
  // What was not read must not be saved over.
  const known = mainNode.loaded && !mainNode.error;
  const options: MainNodeChoice[] = [
    ...(nodeId && !current ? [{ id: nodeId, name: nodeId, online: null }] : []),
    ...choices,
    { id: '', name: '不指定', online: null },
  ];

  return (
    <section className="rounded-xl border border-border bg-card p-5 shadow-sm" aria-labelledby="settings-main-node-heading">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Crown className="size-4 text-amber-500" aria-hidden="true" />
          <h2 id="settings-main-node-heading" className="text-base font-semibold text-foreground">主节点</h2>
        </div>
        {known && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setDraft(nodeId ?? '')}
            data-testid="main-node-edit-button"
          >
            {nodeId ? '更换…' : '指定…'}
          </Button>
        )}
      </div>

      <div className="mt-3">
        {mainNode.error ? (
          <p className="text-sm text-destructive" role="alert">读取失败：{mainNode.error}</p>
        ) : !mainNode.loaded ? (
          <p className="text-sm text-muted-foreground">正在读取…</p>
        ) : !nodeId ? (
          <p className="text-sm text-muted-foreground" data-testid="main-node-empty">还没有指定主节点</p>
        ) : (
          <div
            className="flex flex-wrap items-center gap-2 rounded-lg border border-border/70 bg-muted/25 px-3.5 py-2.5"
            data-testid="main-node-current"
          >
            <span
              className={cn(
                'size-2 shrink-0 rounded-full',
                !current || current.online === false ? 'bg-destructive' : current.online ? 'bg-emerald-500' : 'bg-amber-400',
              )}
              aria-hidden="true"
            />
            <span className="text-sm font-medium text-foreground">{current?.name ?? nodeId}</span>
            <span className="text-xs text-muted-foreground">
              {current ? onlineText(current.online) : '已不在你的机器里'}
            </span>
          </div>
        )}
      </div>

      <p className="mt-2.5 text-xs text-muted-foreground">
        每个账号一台，所有项目共用。项目记忆存在这台机器上，Azure DevOps 工作项也由它读取；上面已有项目记忆时不能直接更换。
      </p>

      {draft !== null && (
        <SettingsFormDialog
          title="主节点"
          submitLabel="保存"
          onClose={() => setDraft(null)}
          onSubmit={() => onSave(draft || null)}
        >
          <div className="space-y-1" role="radiogroup" aria-label="主节点">
            {options.map((option) => (
              <label
                key={option.id || 'none'}
                className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm text-foreground hover:bg-accent"
              >
                <input
                  type="radio"
                  name="main-node"
                  value={option.id}
                  checked={draft === option.id}
                  onChange={() => setDraft(option.id)}
                />
                <span className="min-w-0 truncate">
                  {option.id && option.id === nodeId ? `${option.name}（现在）` : option.name}
                </span>
                <span className="text-xs text-muted-foreground">{onlineText(option.online)}</span>
              </label>
            ))}
          </div>
        </SettingsFormDialog>
      )}
    </section>
  );
}

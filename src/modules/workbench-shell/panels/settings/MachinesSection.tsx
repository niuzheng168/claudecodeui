import { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowUpCircle, Loader2, Plus, RefreshCw, Server } from 'lucide-react';

import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import {
  errorMessage,
  machineOnlineOf,
  useNowMs,
} from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import { MachineCard } from '@/modules/workbench-shell/panels/settings/MachineCard';
import {
  AddMachineDialog,
  EditMachineDialog,
  RemoveMachineDialog,
} from '@/modules/workbench-shell/panels/settings/MachineDialogs';
import { MachinePackagePanel } from '@/modules/workbench-shell/panels/settings/MachinePackagePanel';
import { MainNodeCard } from '@/modules/workbench-shell/panels/settings/MainNodeCard';
import type {
  MainNodeChoice,
  MainNodeState,
} from '@/modules/workbench-shell/panels/settings/MainNodeCard';
import { useNodeUpdates } from '@/modules/workbench-shell/panels/settings/nodeUpdates';
import { SettingsFormDialog } from '@/modules/workbench-shell/panels/settings/SettingsDialog';
import {
  describeMachineSetup,
  mergeNodeStatus,
  readSettingsNodes,
  verifiedCodey,
} from '@/modules/workbench-shell/panels/settings/settingsUtils';
import type { SettingsNodeRecord } from '@/modules/workbench-shell/panels/settings/settingsUtils';
import { useVisibleInterval } from '@/modules/workbench-shell/panels/settings/useVisibleInterval';
import type { NotifyFn, WorkbenchMachineSummary } from '@/modules/workbench-shell/store';
import { Button } from '@/shared/ui';
import { cn } from '@/shared/utils';

const STATUS_REFRESH_MS = 30_000;
/** The Portal checks every machine before it answers. */
const SETTINGS_TIMEOUT_MS = 90_000;
/** `/workbench?tab=settings#add-node` opens the wizard at once. */
const ADD_MACHINE_HASH = '#add-node';
const NO_MACHINES: readonly WorkbenchMachineSummary[] = [];

export type MachinesSectionProps = {
  portalApi: PortalApiClient;
  /** The machines the shell already knows, for the main node's choices while settings load. */
  machines?: readonly WorkbenchMachineSummary[];
  onMainNodeChange?: (nodeId: string | null) => void;
  /** Reads the shell's machines again after one was added, renamed or removed. */
  onRefreshMachines?: () => Promise<void> | void;
  onNotify: NotifyFn;
};

type MachinesState = {
  /** The read this is from. */
  doneKey: string;
  nodes: SettingsNodeRecord[] | null;
  setup: Record<string, unknown> | null;
  error: string;
};

type MachineDialog =
  | { kind: 'edit' | 'remove'; node: SettingsNodeRecord }
  | { kind: 'update-all' }
  | null;

/** Used by SettingsPanel: the account's main node, its machines, and adding one. */
export function MachinesSection({
  portalApi,
  machines = NO_MACHINES,
  onMainNodeChange,
  onRefreshMachines,
  onNotify,
}: MachinesSectionProps) {
  const now = useNowMs(STATUS_REFRESH_MS);
  const { updates, batches, finished, update, updateAll } = useNodeUpdates(portalApi);
  // Each 刷新状态 is a new run.
  const [run, setRun] = useState(0);
  // The last answer of `/api/settings`, kept when a refresh fails.
  const [state, setState] = useState<MachinesState>({ doneKey: '', nodes: null, setup: null, error: '' });
  // Read here rather than taken from the shell: until it is read, nothing may be saved over it.
  const [mainNode, setMainNode] = useState<MainNodeState>({ loaded: false, nodeId: null, error: '' });
  // The open dialog about one machine, or about updating all of them.
  const [dialog, setDialog] = useState<MachineDialog>(null);
  // The wizard is separate: a link may ask for it before the package it offers is known.
  const [adding, setAdding] = useState(() => window.location.hash === ADD_MACHINE_HASH);
  const { nodes } = state;
  // Also read again after an update brought a machine to its new version.
  const requestKey = `${run}:${finished}`;
  const loading = state.doneKey !== requestKey;

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const answer = await portalApi.request<{ machineSetup?: Record<string, unknown> }>('/api/settings', {
          timeoutMs: SETTINGS_TIMEOUT_MS,
        });
        if (!active) return;
        setState((prev) => ({
          doneKey: requestKey,
          nodes: readSettingsNodes(answer),
          setup: answer?.machineSetup ?? prev.setup,
          error: '',
        }));
      } catch (error) {
        if (active) setState((prev) => ({ ...prev, doneKey: requestKey, error: errorMessage(error, '读取机器状态失败') }));
      }
    })();
    return () => {
      active = false;
    };
  }, [portalApi, requestKey]);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const { nodeId } = await portalApi.mainNode.get();
        if (active) setMainNode({ loaded: true, nodeId: nodeId ?? null, error: '' });
      } catch (error) {
        if (active) setMainNode((prev) => ({ ...prev, loaded: true, error: errorMessage(error, '读取主节点失败') }));
      }
    })();
    return () => {
      active = false;
    };
  }, [portalApi, run]);

  useEffect(() => {
    if (window.location.hash !== ADD_MACHINE_HASH) return;
    window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}`);
  }, []);

  // Keeps the last known state when it fails: nobody asked for this one.
  const refreshStatus = useCallback(async () => {
    if (!nodes || loading) return;
    try {
      const answer = await portalApi.settings.nodeStatus();
      setState((prev) => (prev.doneKey !== requestKey ? prev : {
        ...prev,
        nodes: prev.nodes && mergeNodeStatus(prev.nodes, readSettingsNodes(answer)),
        setup: (answer.machineSetup as Record<string, unknown> | undefined) ?? prev.setup,
      }));
    } catch {
      // The next one may work.
    }
  }, [loading, nodes, portalApi, requestKey]);
  useVisibleInterval(() => void refreshStatus(), STATUS_REFRESH_MS);

  const reload = () => {
    setRun((prev) => prev + 1);
    void onRefreshMachines?.();
  };

  const saveMainNode = async (nodeId: string | null) => {
    const saved = await portalApi.mainNode.set(nodeId);
    setMainNode({ loaded: true, nodeId: saved.nodeId ?? null, error: '' });
    onMainNodeChange?.(saved.nodeId ?? null);
  };

  const setMainFromCard = async (node: SettingsNodeRecord) => {
    try {
      await saveMainNode(node.id);
      onNotify(`主节点换成了「${node.name || node.id}」`, 'success');
    } catch (error) {
      onNotify(`没有更换主节点：${errorMessage(error)}`, 'error');
    }
  };

  const setup = useMemo(() => describeMachineSetup(state.setup), [state.setup]);
  const latestVersion = setup.enabled ? setup.version : null;
  const online = (nodes ?? []).filter((node) => node.workspaceHealth?.reachable);
  const outdated = latestVersion ? online.filter((node) => verifiedCodey(node)?.version !== latestVersion) : [];

  const mainNodeChoices = useMemo<MainNodeChoice[]>(() => {
    const known = new Map(machines.map((machine) => [machine.id, machine]));
    const choices = new Map<string, MainNodeChoice>(
      machines.map((machine) => [machine.id, { id: machine.id, name: machine.name || machine.id, online: machineOnlineOf(machine) }]),
    );
    for (const node of nodes ?? []) {
      const machine = known.get(node.id);
      choices.set(node.id, {
        id: node.id,
        name: node.name || node.id,
        online: node.workspaceHealth?.reachable ?? (machine ? machineOnlineOf(machine) : null),
      });
    }
    return [...choices.values()];
  }, [machines, nodes]);

  return (
    <div className="space-y-6" data-testid="settings-machines-section">
      <MainNodeCard mainNode={mainNode} choices={mainNodeChoices} onSave={saveMainNode} />

      <section className="rounded-xl border border-border bg-card p-5 shadow-sm" aria-labelledby="settings-machines-heading">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Server className="size-4 text-muted-foreground" aria-hidden="true" />
            <h2 id="settings-machines-heading" className="text-base font-semibold text-foreground">
              我的机器{nodes ? `（${nodes.length}）` : ''}
            </h2>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {latestVersion && online.length > 0 && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={batches.own.running || outdated.length === 0}
                onClick={() => setDialog({ kind: 'update-all' })}
                data-testid="machines-update-all-button"
              >
                {batches.own.running
                  ? <Loader2 className="mr-1.5 size-3.5 animate-spin" aria-hidden="true" />
                  : outdated.length > 0 && <ArrowUpCircle className="mr-1.5 size-3.5" aria-hidden="true" />}
                {batches.own.running
                  ? '正在批量更新…'
                  : outdated.length > 0 ? `一键更新全部 (${outdated.length})` : '全部已是最新'}
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={loading}
              onClick={reload}
              data-testid="machines-refresh-button"
            >
              <RefreshCw className={cn('mr-1.5 size-3.5', loading && 'animate-spin')} aria-hidden="true" />
              {loading ? '正在检查…' : '刷新状态'}
            </Button>
            <Button type="button" size="sm" onClick={() => setAdding(true)} data-testid="machine-add-button">
              <Plus className="mr-1 size-3.5" aria-hidden="true" />
              添加机器
            </Button>
          </div>
        </div>

        {state.error && nodes && (
          <p className="mt-3 text-xs text-destructive" role="alert">刷新失败，显示的是上次读到的：{state.error}</p>
        )}
        {batches.own.message && (
          <p
            className={cn(
              'mt-3 rounded-md border px-3 py-2 text-xs',
              batches.own.isError
                ? 'border-destructive/40 bg-destructive/5 text-destructive'
                : 'border-border bg-muted/40 text-foreground',
            )}
            role="status"
            data-testid="machines-batch-status"
          >
            {batches.own.message}
          </p>
        )}

        {nodes && <MachinePackagePanel setup={setup} onNotify={onNotify} />}

        <div className="mt-4 space-y-2.5">
          {!nodes ? (
            state.error ? (
              <p className="text-sm text-destructive" role="alert">读取失败：{state.error}</p>
            ) : (
              <p className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
                <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                正在读取机器和它们的状态…
              </p>
            )
          ) : nodes.length === 0 ? (
            <p className="py-4 text-sm text-muted-foreground">还没有机器。点“添加机器”，按步骤在机器上安装 Codey。</p>
          ) : (
            nodes.map((node) => (
              <MachineCard
                key={node.id}
                node={node}
                isMain={mainNode.nodeId === node.id}
                latestVersion={latestVersion}
                update={updates[node.id] ?? null}
                now={now}
                onUpdate={() => void update(node.id, { admin: false, targetVersion: latestVersion })}
                onEdit={() => setDialog({ kind: 'edit', node })}
                onSetMain={() => void setMainFromCard(node)}
                onRemove={() => setDialog({ kind: 'remove', node })}
              />
            ))
          )}
        </div>

        <p className="mt-3 text-xs text-muted-foreground">
          仅显示你的节点，归属由服务端隔离。移除只撤销门户访问，不会关机或删除机器上的文件。
        </p>
      </section>

      {dialog?.kind === 'edit' && (
        <EditMachineDialog
          portalApi={portalApi}
          node={dialog.node}
          onClose={() => setDialog(null)}
          onSaved={(changes) => {
            setState((prev) => ({
              ...prev,
              nodes: prev.nodes?.map((node) => (node.id === dialog.node.id ? { ...node, ...changes } : node)) ?? null,
            }));
            void onRefreshMachines?.();
          }}
        />
      )}
      {dialog?.kind === 'remove' && (
        <RemoveMachineDialog
          portalApi={portalApi}
          node={dialog.node}
          onClose={() => setDialog(null)}
          onRemoved={() => {
            onNotify(`已移除「${dialog.node.name || dialog.node.id}」`, 'success');
            setState((prev) => ({ ...prev, nodes: prev.nodes?.filter((node) => node.id !== dialog.node.id) ?? null }));
            void onRefreshMachines?.();
          }}
        />
      )}
      {dialog?.kind === 'update-all' && latestVersion && (
        <SettingsFormDialog
          title="批量更新机器"
          submitLabel="更新"
          onClose={() => setDialog(null)}
          onSubmit={async () => {
            void updateAll(outdated.map((node) => node.id), { admin: false, targetVersion: latestVersion });
          }}
        >
          <p className="text-sm text-muted-foreground">
            确定批量更新 {outdated.length} 台机器（你的在线过期机器）到 Codey {latestVersion} 吗？更新期间各机器的 Workspace 会短暂重启。
          </p>
        </SettingsFormDialog>
      )}
      {adding && (nodes || state.error) && (
        <AddMachineDialog
          portalApi={portalApi}
          setup={setup}
          onClose={() => setAdding(false)}
          onAdded={(notice) => {
            onNotify(notice, 'success');
            reload();
          }}
        />
      )}
    </div>
  );
}

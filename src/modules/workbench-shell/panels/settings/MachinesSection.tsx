import { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  ArrowUpCircle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Crown,
  Loader2,
  Package,
  RefreshCw,
  Server,
} from 'lucide-react';

import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import { compactTime } from '@/modules/workbench-shell/model';
import {
  errorMessage,
  machineOnlineOf,
  useNowMs,
} from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import type { NotifyFn } from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import {
  NETWORK_LABELS,
  describeMachineSetup,
} from '@/modules/workbench-shell/panels/settings/settingsUtils';
import { WorkbenchStoreContext, pushWorkbenchToast } from '@/modules/workbench-shell/store';
import type {
  WorkbenchMachineSummary,
  WorkbenchStoreState,
} from '@/modules/workbench-shell/store';
import { Badge, Button, Dialog, DialogContent, DialogTitle } from '@/shared/ui';
import { cn } from '@/shared/utils';

const UPDATE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  submitting: '正在发起更新…',
  queued: '已排队…',
  preparing: '准备新版本…',
  ready: '即将切换…',
  switching: '切换重启中…',
  verifying: '验证新版本…',
  reconnecting: '重启重连中…',
  completed: '已更新',
  up_to_date: '已是最新',
  unsupported: '旧版需手动更新',
  'needs-review': '需检查',
  failed: '更新失败',
  unreachable: '暂不可达',
});

const ACTIVE_UPDATE_STATES = new Set([
  'submitting',
  'queued',
  'preparing',
  'ready',
  'switching',
  'verifying',
  'reconnecting',
]);

const FAILED_UPDATE_STATES = new Set(['failed', 'needs-review', 'unsupported', 'unreachable']);

const NODE_UPDATE_POLL_MS = 4_000;
const NODE_UPDATE_RECONNECT_WINDOW_MS = 90_000;

export type CodeyComponentInfo = {
  source?: string;
  version?: string;
  commit?: string;
  nodeMajor?: number | string;
};

export type SettingsNodeHealth = {
  reachable?: boolean;
  version?: string;
  checkedAt?: number;
  codey?: CodeyComponentInfo;
};

export type SettingsNodeRecord = {
  id: string;
  name?: string;
  accent?: string;
  networkMode?: string;
  platform?: string;
  region?: string;
  workspaceAvailable?: boolean;
  workspaceHealth?: SettingsNodeHealth | null;
  components?: {
    codey?: CodeyComponentInfo | null;
  } | null;
  [key: string]: unknown;
};

export type NodeUpdateRecord = {
  nodeId: string;
  jobId: string | null;
  state: string;
  version: string | null;
  from: string | null;
  message: string;
  active: boolean;
  startedAt: number;
  updatedAt: number;
};

type SettingsFetchState = {
  loadedKey: string;
  nodes: SettingsNodeRecord[] | null;
  machineSetup: Record<string, unknown> | null;
  error: string;
};

type MainNodeFetchState = {
  loaded: boolean;
  nodeId: string | null;
  error: string;
};

export type MachinesSectionProps = {
  /** Unified Portal API client. */
  portalApi: PortalApiClient;
  /** Optional account machines from shell store; falls back to `WorkbenchStoreContext`. */
  machines?: readonly WorkbenchMachineSummary[];
  /** Optional controlled primary node ID; falls back to store / `/api/workbench/main-node`. */
  mainNodeId?: string | null;
  /** Invoked after the primary node is updated via `PUT /api/workbench/main-node`. */
  onMainNodeChange?: (nodeId: string | null) => void;
  /** Invoked when the user refreshes machine status so the outer shell can sync live node data. */
  onRefreshMachines?: () => Promise<void> | void;
  /** Optional global toast notifier. */
  onNotify?: NotifyFn;
  className?: string;
};

const NOOP = () => {};
const SUBSCRIBE_NONE = () => NOOP;

function useOptionalStoreField<K extends keyof WorkbenchStoreState>(
  key: K,
): WorkbenchStoreState[K] | undefined {
  const store = useContext(WorkbenchStoreContext);
  const subscribe = useCallback(
    (listener: () => void) => (store ? store.subscribeKeys([key], listener) : SUBSCRIBE_NONE()),
    [key, store],
  );
  const getSnapshot = useCallback(
    () => (store ? store.getState()[key] : undefined),
    [key, store],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function readMainNodeResponse(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as Record<string, unknown>;
  const candidate = record.mainNodeId ?? record.nodeId;
  return typeof candidate === 'string' && candidate.trim() ? candidate.trim() : null;
}

function parseSettingsPayload(payload: unknown): {
  nodes: SettingsNodeRecord[];
  machineSetup: Record<string, unknown> | null;
} {
  if (!payload || typeof payload !== 'object') {
    return { nodes: [], machineSetup: null };
  }
  const record = payload as Record<string, unknown>;
  const rawNodes = Array.isArray(record.nodes) ? record.nodes : [];
  const nodes: SettingsNodeRecord[] = rawNodes
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item) => ({
      ...item,
      id: typeof item.id === 'string' ? item.id : '',
    }))
    .filter((item) => Boolean(item.id));
  const machineSetup =
    record.machineSetup && typeof record.machineSetup === 'object'
      ? (record.machineSetup as Record<string, unknown>)
      : null;
  return { nodes, machineSetup };
}

function verifiedCodey(node: SettingsNodeRecord): CodeyComponentInfo | null {
  const health = node.workspaceHealth;
  const component = node.components?.codey;
  if (
    health?.reachable &&
    component?.source === 'workspace_health' &&
    component.version &&
    component.version === health.version
  ) {
    return component;
  }
  if (health?.codey?.version) return health.codey;
  if (component?.version) return component;
  if (health?.version) return { version: health.version };
  return null;
}

function machineReachability(node: SettingsNodeRecord): {
  tone: 'ready' | 'error' | 'pending';
  text: string;
} {
  const health = node.workspaceHealth;
  if (!node.workspaceAvailable) {
    return {
      tone: 'pending',
      text: node.networkMode && NETWORK_LABELS[node.networkMode] ? '待检查' : '需要重新接入',
    };
  }
  if (typeof health?.checkedAt !== 'number' || !Number.isFinite(health.checkedAt)) {
    return { tone: 'pending', text: '待检查' };
  }
  return health.reachable
    ? { tone: 'ready', text: 'Workspace 可达' }
    : { tone: 'error', text: 'Workspace 暂不可达' };
}

function mergeUpdateOutcome(
  prev: NodeUpdateRecord | undefined,
  nodeId: string,
  result: Record<string, unknown>,
  targetVersion: string | null,
  nowMs: number,
): NodeUpdateRecord {
  const outcome = typeof result.outcome === 'string' ? result.outcome : '';
  const rawState = typeof result.state === 'string' ? result.state : '';
  const stateName =
    outcome === 'queued'
      ? rawState || 'queued'
      : rawState || outcome || (result.ok ? 'completed' : 'failed');
  const active = ACTIVE_UPDATE_STATES.has(stateName);
  const message =
    (typeof result.error === 'string' && result.error) ||
    (typeof result.message === 'string' && result.message) ||
    (typeof result.warning === 'string' && result.warning) ||
    '';
  const version =
    (typeof result.version === 'string' && result.version) ||
    (typeof result.currentVersion === 'string' && result.currentVersion) ||
    targetVersion ||
    prev?.version ||
    null;

  return {
    nodeId,
    jobId: typeof result.jobId === 'string' ? result.jobId : prev?.jobId ?? null,
    state: stateName,
    version,
    from: typeof result.from === 'string' ? result.from : prev?.from ?? null,
    message,
    active,
    startedAt: prev?.startedAt ?? nowMs,
    updatedAt: nowMs,
  };
}

export function MachinesSection({
  portalApi,
  machines: machinesProp,
  mainNodeId: mainNodeIdProp,
  onMainNodeChange,
  onRefreshMachines,
  onNotify,
  className,
}: MachinesSectionProps) {
  const store = useContext(WorkbenchStoreContext);
  const storeNodesById = useOptionalStoreField('nodesById');
  const storeNodeIds = useOptionalStoreField('nodeIds');
  const storeMainNodeId = useOptionalStoreField('mainNodeId');
  const nowMs = useNowMs(30_000);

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

  const storeMachines = useMemo<readonly WorkbenchMachineSummary[]>(() => {
    if (machinesProp) return machinesProp;
    if (!storeNodesById || !storeNodeIds) return [];
    return storeNodeIds
      .map((id) => storeNodesById[id])
      .filter((item): item is WorkbenchMachineSummary => Boolean(item));
  }, [machinesProp, storeNodeIds, storeNodesById]);

  // ── Settings + node status fetch ──
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [useStatusEndpoint, setUseStatusEndpoint] = useState(false);
  const requestKey = `${refreshNonce}:${useStatusEndpoint ? 'status' : 'settings'}`;
  const [settingsFetch, setSettingsFetch] = useState<SettingsFetchState>({
    loadedKey: '',
    nodes: null,
    machineSetup: null,
    error: '',
  });
  const loadingSettings = settingsFetch.loadedKey !== requestKey;

  useEffect(() => {
    const controller = new AbortController();
    let active = true;

    async function loadSettings() {
      try {
        let raw: Record<string, unknown>;
        if (useStatusEndpoint) {
          try {
            raw = await portalApi.settings.nodeStatus(controller.signal);
          } catch (statusError) {
            if (controller.signal.aborted) return;
            const status = (statusError as { status?: unknown } | null)?.status;
            if (status === 404) {
              raw = await portalApi.settings.get(controller.signal);
            } else {
              throw statusError;
            }
          }
        } else {
          raw = await portalApi.settings.get(controller.signal);
        }
        if (!active || controller.signal.aborted) return;
        const parsed = parseSettingsPayload(raw);
        setSettingsFetch({
          loadedKey: requestKey,
          nodes: parsed.nodes,
          machineSetup: parsed.machineSetup,
          error: '',
        });
      } catch (err) {
        if (!active || controller.signal.aborted) return;
        setSettingsFetch((prev) => ({
          ...prev,
          loadedKey: requestKey,
          error: errorMessage(err, '读取机器状态失败'),
        }));
      }
    }

    void loadSettings();
    return () => {
      active = false;
      controller.abort();
    };
  }, [portalApi, requestKey, useStatusEndpoint]);

  // ── Primary node fetch & state ──
  const hasControlledMainNode = mainNodeIdProp !== undefined;
  const [mainNodeState, setMainNodeState] = useState<MainNodeFetchState>({
    loaded: hasControlledMainNode,
    nodeId: mainNodeIdProp ?? storeMainNodeId ?? null,
    error: '',
  });
  const [savingMainNode, setSavingMainNode] = useState(false);
  const [editingMainNode, setEditingMainNode] = useState(false);
  const [draftMainNodeId, setDraftMainNodeId] = useState('');

  useEffect(() => {
    if (hasControlledMainNode) return;
    const controller = new AbortController();
    let active = true;

    async function loadMainNode() {
      try {
        const res = await portalApi.mainNode.get(controller.signal);
        if (!active || controller.signal.aborted) return;
        const resolved = readMainNodeResponse(res);
        setMainNodeState({ loaded: true, nodeId: resolved, error: '' });
      } catch (err) {
        if (!active || controller.signal.aborted) return;
        setMainNodeState((prev) => ({
          ...prev,
          loaded: true,
          error: errorMessage(err, '读取主节点失败'),
        }));
      }
    }

    void loadMainNode();
    return () => {
      active = false;
      controller.abort();
    };
  }, [hasControlledMainNode, portalApi]);

  const effectiveMainNodeId = hasControlledMainNode
    ? (mainNodeIdProp ?? null)
    : mainNodeState.loaded
      ? mainNodeState.nodeId
      : (storeMainNodeId ?? null);

  const settingsNodes = settingsFetch.nodes;
  const resolvedNodes = useMemo<SettingsNodeRecord[]>(() => {
    if (settingsNodes) return settingsNodes;
    if (storeMachines.length > 0 && settingsFetch.error) {
      return storeMachines.map((machine) => ({
        id: machine.id,
        name: machine.name,
        accent: machine.accent,
        workspaceAvailable: true,
        workspaceHealth: {
          reachable: machineOnlineOf(machine),
          version: machine.version,
          checkedAt: typeof machine.lastSeenAt === 'number' ? machine.lastSeenAt : undefined,
        },
      }));
    }
    return [];
  }, [settingsFetch.error, settingsNodes, storeMachines]);

  const setupInfo = useMemo(
    () => describeMachineSetup(settingsFetch.machineSetup),
    [settingsFetch.machineSetup],
  );
  const latestVersion = setupInfo.enabled ? setupInfo.version : null;

  // ── Node remote updates + polling ──
  const [nodeUpdates, setNodeUpdates] = useState<Record<string, NodeUpdateRecord>>({});
  const [updatingAll, setUpdatingAll] = useState(false);
  const [batchMessage, setBatchMessage] = useState<{ text: string; isError: boolean } | null>(null);
  const [batchConfirmOpen, setBatchConfirmOpen] = useState(false);
  const [packageOpen, setPackageOpen] = useState(false);
  const [copiedCommand, setCopiedCommand] = useState(false);

  const nodeUpdatesRef = useRef(nodeUpdates);
  useEffect(() => {
    nodeUpdatesRef.current = nodeUpdates;
  }, [nodeUpdates]);

  const hasPollableUpdates = useMemo(
    () => Object.values(nodeUpdates).some((entry) => entry.active && entry.state !== 'submitting'),
    [nodeUpdates],
  );

  useEffect(() => {
    if (!hasPollableUpdates) return;
    let cancelled = false;
    let timerId: ReturnType<typeof setTimeout> | null = null;

    const pollOnce = async () => {
      const activeEntries = Object.values(nodeUpdatesRef.current).filter(
        (entry) => entry.active && entry.state !== 'submitting',
      );
      if (activeEntries.length === 0 || cancelled) return;

      let anyCompleted = false;
      const nextPatch: Record<string, NodeUpdateRecord> = {};
      const now = Date.now();

      await Promise.all(
        activeEntries.map(async (entry) => {
          try {
            const data = await portalApi.request<Record<string, unknown>>(
              `/api/settings/nodes/${encodeURIComponent(entry.nodeId)}/update`,
              { method: 'GET' },
            );
            const rawState =
              typeof data?.state === 'string' && data.state
                ? data.state
                : data?.ok
                  ? 'completed'
                  : 'failed';
            if (rawState === 'unreachable' && now - entry.startedAt < NODE_UPDATE_RECONNECT_WINDOW_MS) {
              nextPatch[entry.nodeId] = {
                ...entry,
                state: 'reconnecting',
                message: '节点正在重启切换版本，等待自动重连…',
                active: true,
                updatedAt: now,
              };
              return;
            }
            const active = ACTIVE_UPDATE_STATES.has(rawState);
            nextPatch[entry.nodeId] = {
              ...entry,
              jobId: typeof data?.jobId === 'string' ? data.jobId : entry.jobId,
              state: rawState,
              version:
                (typeof data?.version === 'string' && data.version) ||
                (typeof data?.currentVersion === 'string' && data.currentVersion) ||
                entry.version,
              from: typeof data?.from === 'string' ? data.from : entry.from,
              message:
                (typeof data?.warning === 'string' && data.warning) ||
                (typeof data?.message === 'string' && data.message) ||
                '',
              active,
              updatedAt: now,
            };
            if (!active && (rawState === 'completed' || rawState === 'up_to_date')) {
              anyCompleted = true;
            }
          } catch {
            if (now - entry.startedAt < NODE_UPDATE_RECONNECT_WINDOW_MS) {
              nextPatch[entry.nodeId] = {
                ...entry,
                state: 'reconnecting',
                message: '节点正在重启切换版本，等待自动重连…',
                active: true,
                updatedAt: now,
              };
            } else {
              nextPatch[entry.nodeId] = {
                ...entry,
                state: 'unreachable',
                message: '等待节点重连超时，请刷新状态或在机器上运行 codey update --status 检查',
                active: false,
                updatedAt: now,
              };
            }
          }
        }),
      );

      if (cancelled) return;
      setNodeUpdates((prev) => ({ ...prev, ...nextPatch }));
      if (anyCompleted) {
        setUseStatusEndpoint(true);
        setRefreshNonce((count) => count + 1);
      }

      const stillActive = Object.values({ ...nodeUpdatesRef.current, ...nextPatch }).some(
        (entry) => entry.active && entry.state !== 'submitting',
      );
      if (stillActive && !cancelled) {
        timerId = setTimeout(() => {
          void pollOnce();
        }, NODE_UPDATE_POLL_MS);
      }
    };

    timerId = setTimeout(() => {
      void pollOnce();
    }, NODE_UPDATE_POLL_MS);

    return () => {
      cancelled = true;
      if (timerId !== null) clearTimeout(timerId);
    };
  }, [hasPollableUpdates, portalApi]);

  const handleRefresh = useCallback(() => {
    setUseStatusEndpoint(true);
    setRefreshNonce((count) => count + 1);
    if (onRefreshMachines) {
      void onRefreshMachines();
    }
  }, [onRefreshMachines]);

  const handleSetMainNode = useCallback(
    async (nextNodeId: string | null) => {
      if (savingMainNode) return;
      setSavingMainNode(true);
      try {
        const res = await portalApi.mainNode.set(nextNodeId);
        const resolved = readMainNodeResponse(res) ?? nextNodeId;
        setMainNodeState({ loaded: true, nodeId: resolved, error: '' });
        if (store) {
          store.setState({ mainNodeId: resolved });
        }
        onMainNodeChange?.(resolved);
        setEditingMainNode(false);
        notify(resolved ? '主节点已更新' : '已清除主节点', 'success');
      } catch (err) {
        const msg = errorMessage(err, '更新主节点失败');
        setMainNodeState((prev) => ({ ...prev, error: msg }));
        notify(msg, 'error');
      } finally {
        setSavingMainNode(false);
      }
    },
    [notify, onMainNodeChange, portalApi, savingMainNode, store],
  );

  const handleSingleNodeUpdate = useCallback(
    async (nodeId: string) => {
      const existing = nodeUpdatesRef.current[nodeId];
      if (existing?.active) return;

      const startedAt = Date.now();
      setNodeUpdates((prev) => ({
        ...prev,
        [nodeId]: {
          nodeId,
          jobId: null,
          state: 'submitting',
          version: latestVersion,
          from: null,
          message: '',
          active: true,
          startedAt,
          updatedAt: startedAt,
        },
      }));

      try {
        const result = await portalApi.request<Record<string, unknown>>(
          `/api/settings/nodes/${encodeURIComponent(nodeId)}/update`,
          { method: 'POST', body: {} },
        );
        const now = Date.now();
        setNodeUpdates((prev) => ({
          ...prev,
          [nodeId]: mergeUpdateOutcome(prev[nodeId], nodeId, result ?? {}, latestVersion, now),
        }));
        const outcome = typeof result?.outcome === 'string' ? result.outcome : '';
        if (outcome === 'up_to_date' || outcome === 'completed') {
          setUseStatusEndpoint(true);
          setRefreshNonce((count) => count + 1);
          notify('节点已是最新版本', 'success');
        } else {
          notify('已下发节点更新任务', 'info');
        }
      } catch (err) {
        const msg = errorMessage(err, '发起更新失败');
        const now = Date.now();
        setNodeUpdates((prev) => ({
          ...prev,
          [nodeId]: {
            nodeId,
            jobId: null,
            state: 'failed',
            version: latestVersion,
            from: null,
            message: msg,
            active: false,
            startedAt,
            updatedAt: now,
          },
        }));
        notify(msg, 'error');
      }
    },
    [latestVersion, notify, portalApi],
  );

  const onlineNodes = useMemo(
    () => resolvedNodes.filter((node) => node.workspaceHealth?.reachable),
    [resolvedNodes],
  );

  const outdatedNodes = useMemo(
    () =>
      latestVersion
        ? onlineNodes.filter((node) => verifiedCodey(node)?.version !== latestVersion)
        : [],
    [latestVersion, onlineNodes],
  );

  const handleBatchUpdate = useCallback(async () => {
    setBatchConfirmOpen(false);
    if (updatingAll || !latestVersion) return;
    const candidateIds = outdatedNodes.map((node) => node.id);
    if (candidateIds.length === 0) {
      setBatchMessage({ text: '所有在线节点都已是最新版本。', isError: false });
      return;
    }

    setUpdatingAll(true);
    setBatchMessage({
      text: `正在向 ${candidateIds.length} 台机器批量下发 Codey ${latestVersion} 更新…`,
      isError: false,
    });
    const startedAt = Date.now();
    setNodeUpdates((prev) => {
      const next = { ...prev };
      for (const nodeId of candidateIds) {
        next[nodeId] = {
          nodeId,
          jobId: null,
          state: 'submitting',
          version: latestVersion,
          from: null,
          message: '',
          active: true,
          startedAt,
          updatedAt: startedAt,
        };
      }
      return next;
    });

    try {
      const response = await portalApi.request<{
        targetVersion?: string;
        results?: Array<Record<string, unknown> & { nodeId?: string }>;
        summary?: Record<string, number>;
      }>('/api/settings/nodes/update-all', {
        method: 'POST',
        body: { nodeIds: candidateIds },
      });
      const resolvedTarget = response?.targetVersion ?? latestVersion;
      const now = Date.now();
      setNodeUpdates((prev) => {
        const next = { ...prev };
        for (const item of response?.results ?? []) {
          if (typeof item.nodeId === 'string' && item.nodeId) {
            next[item.nodeId] = mergeUpdateOutcome(
              prev[item.nodeId],
              item.nodeId,
              item,
              resolvedTarget,
              now,
            );
          }
        }
        return next;
      });

      const summary = response?.summary ?? {};
      const parts: string[] = [];
      if (summary.queued) parts.push(`${summary.queued} 台已开始更新`);
      if (summary.upToDate) parts.push(`${summary.upToDate} 台已是最新`);
      if (summary.unsupported) parts.push(`${summary.unsupported} 台旧版需手动升级`);
      if (summary.unreachable) parts.push(`${summary.unreachable} 台暂不可达`);
      if (summary.failed) parts.push(`${summary.failed} 台失败`);
      const text = `批量更新已下发（目标 ${resolvedTarget}）：${parts.join('，') || '完成'}。`;
      const isError = Boolean(
        (summary.failed || summary.unreachable || summary.unsupported) &&
          !summary.queued &&
          !summary.upToDate,
      );
      setBatchMessage({ text, isError });
      notify(text, isError ? 'error' : 'success');
    } catch (err) {
      const msg = errorMessage(err, '批量更新失败');
      setBatchMessage({ text: `批量更新失败：${msg}`, isError: true });
      const now = Date.now();
      setNodeUpdates((prev) => {
        const next = { ...prev };
        for (const nodeId of candidateIds) {
          if (next[nodeId]?.state === 'submitting') {
            next[nodeId] = {
              ...next[nodeId],
              state: 'failed',
              message: msg,
              active: false,
              updatedAt: now,
            };
          }
        }
        return next;
      });
      notify(msg, 'error');
    } finally {
      setUpdatingAll(false);
    }
  }, [latestVersion, notify, outdatedNodes, portalApi, updatingAll]);

  const updateCommand = useMemo(() => {
    if (!setupInfo.runtimePackage) {
      return 'codey update --latest';
    }
    return [
      '# 推荐：直接从门户拉取并更新到最新包（支持全平台）',
      'codey update --latest',
      '',
      '# 或手动校验离线包后更新：',
      `codey update ${setupInfo.runtimePackage.filename} --sha256 ${setupInfo.runtimePackage.sha256} --check`,
      `codey update ${setupInfo.runtimePackage.filename} --sha256 ${setupInfo.runtimePackage.sha256}`,
    ].join('\n');
  }, [setupInfo.runtimePackage]);

  const handleCopyCommand = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(updateCommand);
      setCopiedCommand(true);
      notify('更新命令已复制', 'success');
      setTimeout(() => setCopiedCommand(false), 2000);
    } catch {
      notify('复制失败，请手动复制命令', 'error');
    }
  }, [notify, updateCommand]);

  // Available choices for primary node dropdown (union of settings nodes and store machines)
  const mainNodeOptions = useMemo(() => {
    const map = new Map<string, { id: string; name: string; online: boolean | null }>();
    for (const node of resolvedNodes) {
      const reachable =
        typeof node.workspaceHealth?.reachable === 'boolean' ? node.workspaceHealth.reachable : null;
      map.set(node.id, {
        id: node.id,
        name: node.name || node.id,
        online: reachable,
      });
    }
    for (const machine of storeMachines) {
      const existing = map.get(machine.id);
      if (!existing) {
        map.set(machine.id, {
          id: machine.id,
          name: machine.name || machine.id,
          online: machineOnlineOf(machine),
        });
      } else if (existing.online === null) {
        existing.online = machineOnlineOf(machine);
      }
    }
    return [...map.values()];
  }, [resolvedNodes, storeMachines]);

  const currentMainNodeInfo = useMemo(() => {
    if (!effectiveMainNodeId) return null;
    return mainNodeOptions.find((option) => option.id === effectiveMainNodeId) ?? null;
  }, [effectiveMainNodeId, mainNodeOptions]);

  return (
    <div className={cn('space-y-6', className)} data-testid="settings-machines-section">
      {/* ── Primary Node ("主节点") Card ── */}
      <section className="rounded-xl border border-border bg-card p-5 shadow-sm" aria-labelledby="settings-main-node-heading">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Crown className="size-4 text-amber-500" aria-hidden="true" />
            <h2 id="settings-main-node-heading" className="text-base font-semibold text-foreground">
              主节点
            </h2>
          </div>

          {!editingMainNode && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={savingMainNode || (!hasControlledMainNode && !mainNodeState.loaded)}
              onClick={() => {
                setDraftMainNodeId(effectiveMainNodeId ?? '');
                setEditingMainNode(true);
              }}
              data-testid="main-node-edit-button"
            >
              {effectiveMainNodeId ? '更换主节点…' : '指定主节点…'}
            </Button>
          )}
        </div>

        <div className="mt-3">
          {mainNodeState.error && (
            <p className="mb-2 text-xs text-destructive" role="alert">
              读取或保存主节点失败：{mainNodeState.error}
            </p>
          )}

          {editingMainNode ? (
            <form
              className="flex flex-wrap items-center gap-2 rounded-lg border border-border/80 bg-muted/30 p-3"
              onSubmit={(event) => {
                event.preventDefault();
                void handleSetMainNode(draftMainNodeId || null);
              }}
            >
              <label htmlFor="settings-main-node-select" className="sr-only">
                选择主节点
              </label>
              <select
                id="settings-main-node-select"
                value={draftMainNodeId}
                onChange={(event) => setDraftMainNodeId(event.target.value)}
                disabled={savingMainNode}
                className="h-8 min-w-[200px] rounded-md border border-input bg-background px-2.5 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                data-testid="main-node-select"
              >
                <option value="">暂不指定主节点</option>
                {mainNodeOptions.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.name}
                    {option.online === true ? '（在线）' : option.online === false ? '（离线）' : ''}
                  </option>
                ))}
              </select>
              <Button
                type="submit"
                size="sm"
                disabled={savingMainNode}
                data-testid="main-node-save-button"
              >
                {savingMainNode ? (
                  <>
                    <Loader2 className="mr-1.5 size-3.5 animate-spin" aria-hidden="true" />
                    保存中…
                  </>
                ) : (
                  '保存'
                )}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={savingMainNode}
                onClick={() => setEditingMainNode(false)}
              >
                取消
              </Button>
            </form>
          ) : !hasControlledMainNode && !mainNodeState.loaded ? (
            <p className="text-sm text-muted-foreground">正在读取主节点配置…</p>
          ) : !effectiveMainNodeId ? (
            <p className="text-sm text-muted-foreground" data-testid="main-node-empty">
              还没有指定主节点
            </p>
          ) : (
            <div
              className="flex flex-wrap items-center gap-2 rounded-lg border border-border/70 bg-muted/25 px-3.5 py-2.5"
              data-testid="main-node-current"
            >
              <span
                className={cn(
                  'size-2 shrink-0 rounded-full',
                  !currentMainNodeInfo
                    ? 'bg-destructive'
                    : currentMainNodeInfo.online === true
                      ? 'bg-emerald-500'
                      : currentMainNodeInfo.online === false
                        ? 'bg-destructive'
                        : 'bg-amber-400',
                )}
                aria-hidden="true"
              />
              <span className="text-sm font-medium text-foreground">
                {currentMainNodeInfo?.name ?? effectiveMainNodeId}
              </span>
              <Badge variant="secondary" className="text-xs">
                主节点
              </Badge>
              <span className="text-xs text-muted-foreground">
                {!currentMainNodeInfo
                  ? '已不在你的机器列表里'
                  : currentMainNodeInfo.online === true
                    ? '在线'
                    : currentMainNodeInfo.online === false
                      ? '离线'
                      : '状态待检查'}
              </span>
            </div>
          )}
        </div>

        <p className="mt-2.5 text-xs text-muted-foreground">
          每个账号一台，所有项目共用，可以随时更换。用于协调跨机器调度与项目级自动化任务。
        </p>
      </section>

      {/* ── Machines Inventory ("我的机器") Section ── */}
      <section className="rounded-xl border border-border bg-card p-5 shadow-sm" aria-labelledby="settings-machines-heading">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Server className="size-4 text-muted-foreground" aria-hidden="true" />
            <h2 id="settings-machines-heading" className="text-base font-semibold text-foreground">
              我的机器{settingsNodes ? `（${settingsNodes.length}）` : ''}
            </h2>
            {latestVersion && (
              <Badge variant="outline" className="font-mono text-xs">
                最新 Codey {latestVersion}
              </Badge>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {latestVersion && onlineNodes.length > 0 && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={updatingAll || outdatedNodes.length === 0}
                onClick={() => setBatchConfirmOpen(true)}
                data-testid="machines-update-all-button"
              >
                {updatingAll ? (
                  <>
                    <Loader2 className="mr-1.5 size-3.5 animate-spin" aria-hidden="true" />
                    正在批量更新…
                  </>
                ) : outdatedNodes.length > 0 ? (
                  <>
                    <ArrowUpCircle className="mr-1.5 size-3.5" aria-hidden="true" />
                    一键更新全部 ({outdatedNodes.length})
                  </>
                ) : (
                  '全部已是最新'
                )}
              </Button>
            )}

            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={loadingSettings}
              onClick={handleRefresh}
              data-testid="machines-refresh-button"
            >
              <RefreshCw
                className={cn('mr-1.5 size-3.5', loadingSettings && 'animate-spin')}
                aria-hidden="true"
              />
              {loadingSettings ? '正在检查…' : '刷新状态'}
            </Button>
          </div>
        </div>

        {settingsFetch.error && settingsNodes && (
          <p className="mt-3 text-xs text-destructive" role="alert">
            刷新失败，显示的是上次读到的状态：{settingsFetch.error}
          </p>
        )}

        {batchMessage && (
          <p
            className={cn(
              'mt-3 rounded-md border px-3 py-2 text-xs',
              batchMessage.isError
                ? 'border-destructive/40 bg-destructive/5 text-destructive'
                : 'border-border bg-muted/40 text-foreground',
            )}
            role="status"
            data-testid="machines-batch-status"
          >
            {batchMessage.text}
          </p>
        )}

        {/* Collapsible Runtime Package & Local Update Instructions */}
        {settingsNodes !== null && (
          <div className="mt-4 rounded-lg border border-border/80 bg-muted/20">
            <button
              type="button"
              className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-sm font-medium text-foreground hover:bg-muted/40"
              aria-expanded={packageOpen}
              onClick={() => setPackageOpen((prev) => !prev)}
              data-testid="machines-package-toggle"
            >
              <span className="flex items-center gap-2">
                {packageOpen ? (
                  <ChevronDown className="size-4 text-muted-foreground" aria-hidden="true" />
                ) : (
                  <ChevronRight className="size-4 text-muted-foreground" aria-hidden="true" />
                )}
                <Package className="size-4 text-muted-foreground" aria-hidden="true" />
                安装包与本机更新
              </span>
              <Badge variant="secondary" className="font-mono text-xs">
                {setupInfo.enabled && setupInfo.version
                  ? `已发布 Codey ${setupInfo.version}`
                  : '暂无可用发行包'}
              </Badge>
            </button>

            {packageOpen && (
              <div className="space-y-3 border-t border-border/70 px-3.5 py-3 text-xs">
                {setupInfo.runtimePlatforms && (
                  <p className="text-muted-foreground">支持平台：{setupInfo.runtimePlatforms}</p>
                )}
                <p className="text-muted-foreground">
                  可以直接点击下方节点卡片按钮远程一键更新，也可以在目标机器终端运行以下命令：
                </p>
                <div className="relative">
                  <pre className="overflow-x-auto rounded-md border border-border bg-background p-3 font-mono text-xs text-foreground">
                    <code>{updateCommand}</code>
                  </pre>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="absolute right-1.5 top-1.5 h-7 px-2 text-xs"
                    onClick={() => {
                      void handleCopyCommand();
                    }}
                  >
                    {copiedCommand ? (
                      <>
                        <Check className="mr-1 size-3.5 text-emerald-500" aria-hidden="true" />
                        已复制
                      </>
                    ) : (
                      <>
                        <Copy className="mr-1 size-3.5" aria-hidden="true" />
                        复制
                      </>
                    )}
                  </Button>
                </div>
                <p className="text-muted-foreground">
                  状态与诊断：<code className="rounded bg-muted px-1 py-0.5 font-mono">codey status</code> ·{' '}
                  <code className="rounded bg-muted px-1 py-0.5 font-mono">codey doctor</code>
                  。发行包版本不代表节点已更新，当前版本见下方节点卡片。
                </p>
              </div>
            )}
          </div>
        )}

        {/* Machine Cards List */}
        <div className="mt-4 space-y-2.5">
          {settingsFetch.error && !settingsNodes && resolvedNodes.length === 0 ? (
            <p className="text-sm text-destructive" role="alert">
              读取机器列表失败：{settingsFetch.error}
            </p>
          ) : loadingSettings && resolvedNodes.length === 0 ? (
            <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" aria-hidden="true" />
              正在读取机器和它们的状态…
            </div>
          ) : resolvedNodes.length === 0 ? (
            <p className="py-4 text-sm text-muted-foreground">
              还没有机器。请在目标机器安装并接入 Codey，或在旧版工作台中使用“添加机器”向导。
            </p>
          ) : (
            resolvedNodes.map((node) => {
              const reachability = machineReachability(node);
              const codey = verifiedCodey(node);
              const isMain = effectiveMainNodeId === node.id;
              const update = nodeUpdates[node.id] ?? null;
              const canUpdate = Boolean(
                latestVersion &&
                  node.workspaceHealth?.reachable &&
                  codey?.version !== latestVersion &&
                  !update?.active,
              );
              const updateLabel = update
                ? update.state === 'completed' && update.version
                  ? `已更新到 ${update.version}`
                  : (UPDATE_LABELS[update.state] ?? update.state)
                : null;
              const updateFailed = Boolean(update && FAILED_UPDATE_STATES.has(update.state));
              const checkedAt = node.workspaceHealth?.checkedAt;
              const hasValidAccent =
                typeof node.accent === 'string' && /^#[0-9a-f]{6}$/i.test(node.accent);

              const metaParts = [
                reachability.text,
                codey?.version ? `Codey ${codey.version}` : 'Codey 版本未知',
                codey?.commit ? `源码 ${codey.commit.slice(0, 8)}` : '',
                codey?.nodeMajor ? `Node ${codey.nodeMajor}` : '',
                node.platform || '',
                node.region || '未设置区域',
                typeof checkedAt === 'number' && Number.isFinite(checkedAt)
                  ? `${compactTime(checkedAt, nowMs)}检查`
                  : '',
              ].filter(Boolean);

              return (
                <article
                  key={node.id}
                  className="rounded-lg border border-border/80 bg-background/60 p-3.5 transition-colors hover:border-border"
                  data-testid={`machine-card-${node.id}`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <span
                        className="size-2.5 shrink-0 rounded-full bg-primary/60"
                        style={hasValidAccent ? { backgroundColor: node.accent } : undefined}
                        aria-hidden="true"
                      />
                      <h3 className="truncate text-sm font-semibold text-foreground">
                        {node.name || node.id}
                      </h3>
                      {isMain && (
                        <Badge variant="default" className="text-[11px]">
                          主节点
                        </Badge>
                      )}
                      {node.networkMode && NETWORK_LABELS[node.networkMode] && (
                        <Badge variant="secondary" className="text-[11px]">
                          {NETWORK_LABELS[node.networkMode]}
                        </Badge>
                      )}
                      {update && updateLabel && (
                        <Badge
                          variant={updateFailed ? 'destructive' : 'outline'}
                          className="text-[11px]"
                          title={update.message || undefined}
                          data-testid={`machine-update-status-${node.id}`}
                        >
                          {update.active && (
                            <Loader2 className="mr-1 size-3 animate-spin" aria-hidden="true" />
                          )}
                          {updateLabel}
                        </Badge>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {!isMain && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-7 px-2 text-xs"
                          disabled={savingMainNode}
                          onClick={() => {
                            void handleSetMainNode(node.id);
                          }}
                          data-testid={`machine-set-main-${node.id}`}
                        >
                          设为主节点
                        </Button>
                      )}
                      {canUpdate && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-7 px-2.5 text-xs"
                          onClick={() => {
                            void handleSingleNodeUpdate(node.id);
                          }}
                          data-testid={`machine-update-${node.id}`}
                        >
                          <ArrowUpCircle className="mr-1 size-3.5" aria-hidden="true" />
                          更新到 {latestVersion}
                        </Button>
                      )}
                    </div>
                  </div>

                  <div className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
                    <span
                      className={cn(
                        'size-2 shrink-0 rounded-full',
                        reachability.tone === 'ready'
                          ? 'bg-emerald-500'
                          : reachability.tone === 'error'
                            ? 'bg-destructive'
                            : 'bg-amber-400',
                      )}
                      aria-hidden="true"
                    />
                    <span className="break-words">{metaParts.join(' · ')}</span>
                  </div>

                  {update?.message && updateFailed && (
                    <p className="mt-2 text-xs text-destructive" role="alert">
                      {update.message}
                    </p>
                  )}
                </article>
              );
            })
          )}
        </div>

        <p className="mt-3 text-xs text-muted-foreground">
          仅显示你的节点，归属由服务端隔离。移除节点只撤销门户访问，不会关机或删除机器上的文件。
        </p>
      </section>

      {/* Batch Update Confirmation Dialog */}
      <Dialog open={batchConfirmOpen} onOpenChange={setBatchConfirmOpen}>
        <DialogContent className="max-w-md">
          <DialogTitle>批量更新机器</DialogTitle>
          <p className="mt-2 text-sm text-muted-foreground">
            确定批量更新 {outdatedNodes.length} 台在线过期机器到{' '}
            <span className="font-mono font-medium text-foreground">Codey {latestVersion}</span>{' '}
            吗？更新期间各机器的 Workspace 会短暂重启。
          </p>
          <div className="mt-4 flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setBatchConfirmOpen(false)}
            >
              取消
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={() => {
                void handleBatchUpdate();
              }}
              data-testid="machines-update-all-confirm"
            >
              确认更新
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

import { useMemo, useSyncExternalStore } from 'react';

import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import { errorMessage } from '@/modules/workbench-shell/panels/project/projectPanelUtils';

/**
 * Remote Codey updates of machines. They go on while the user looks at another
 * page, and 设置 and 管理 show the same ones, so they live beside the page's
 * Portal client instead of in a component.
 */

export type NodeUpdateRecord = {
  nodeId: string;
  /** Started from 管理, which may update other accounts' machines. */
  admin: boolean;
  jobId: string | null;
  state: string;
  version: string | null;
  from: string | null;
  message: string;
  active: boolean;
  startedAt: number;
  updatedAt: number;
};

export type NodeUpdateBatch = { running: boolean; message: string; isError: boolean };

export type NodeUpdatesSnapshot = {
  updates: Readonly<Record<string, NodeUpdateRecord>>;
  /** 一键更新全部 in 设置 and in 管理. */
  batches: Readonly<{ own: NodeUpdateBatch; admin: NodeUpdateBatch }>;
  /** Grows whenever a machine got its new version, so the lists read their versions again. */
  finished: number;
};

type UpdateAnswer = Record<string, unknown> & { nodeId?: string };

type BatchAnswer = {
  targetVersion?: string;
  results?: UpdateAnswer[];
  summary?: Partial<Record<'queued' | 'upToDate' | 'unsupported' | 'unreachable' | 'failed', number>>;
};

export type NodeUpdates = {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => NodeUpdatesSnapshot;
  update: (nodeId: string, options: { admin: boolean; targetVersion: string | null }) => Promise<void>;
  updateAll: (nodeIds: readonly string[], options: { admin: boolean; targetVersion: string }) => Promise<void>;
};

export const NODE_UPDATE_LABELS: Readonly<Record<string, string>> = Object.freeze({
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

const ACTIVE_STATES = new Set(['submitting', 'queued', 'preparing', 'ready', 'switching', 'verifying', 'reconnecting']);
const FAILED_STATES = new Set(['failed', 'needs-review', 'unsupported', 'unreachable']);
const DONE_STATES = new Set(['completed', 'up_to_date']);

const POLL_MS = 4_000;
/** A machine that restarts into its new version may be gone this long. */
const RECONNECT_WINDOW_MS = 5 * 60_000;
/** The Portal waits up to two minutes for one machine to answer. */
const UPDATE_TIMEOUT_MS = 125_000;
const UPDATE_ALL_TIMEOUT_MS = 180_000;

const IDLE_BATCH: NodeUpdateBatch = Object.freeze({ running: false, message: '', isError: false });

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

export function nodeUpdateLabel(update: NodeUpdateRecord): string {
  return update.state === 'completed' && update.version
    ? `已更新到 ${update.version}`
    : NODE_UPDATE_LABELS[update.state] ?? update.state;
}

export function nodeUpdateFailed(update: NodeUpdateRecord): boolean {
  return FAILED_STATES.has(update.state);
}

function batchSummary(summary: BatchAnswer['summary'], targetVersion: string): NodeUpdateBatch {
  const { queued = 0, upToDate = 0, unsupported = 0, unreachable = 0, failed = 0 } = summary ?? {};
  const parts = [
    queued ? `${queued} 台已开始更新` : '',
    upToDate ? `${upToDate} 台已是最新` : '',
    unsupported ? `${unsupported} 台旧版需手动升级` : '',
    unreachable ? `${unreachable} 台暂不可达` : '',
    failed ? `${failed} 台失败` : '',
  ].filter(Boolean);
  return {
    running: false,
    message: `批量更新已下发（目标 ${targetVersion}）：${parts.join('，') || '完成'}。`,
    isError: Boolean((failed || unreachable || unsupported) && !queued && !upToDate),
  };
}

export function createNodeUpdates(portalApi: PortalApiClient): NodeUpdates {
  const listeners = new Set<() => void>();
  let snapshot: NodeUpdatesSnapshot = {
    updates: {},
    batches: { own: IDLE_BATCH, admin: IDLE_BATCH },
    finished: 0,
  };
  let timer: ReturnType<typeof setTimeout> | null = null;

  const set = (patch: Partial<NodeUpdatesSnapshot>) => {
    snapshot = { ...snapshot, ...patch };
    for (const listener of [...listeners]) listener();
  };
  const put = (records: readonly NodeUpdateRecord[]) =>
    set({ updates: { ...snapshot.updates, ...Object.fromEntries(records.map((record) => [record.nodeId, record])) } });
  const setBatch = (admin: boolean, batch: NodeUpdateBatch) =>
    set({ batches: { ...snapshot.batches, [admin ? 'admin' : 'own']: batch } });

  const baseUrl = (admin: boolean) => (admin ? '/api/admin/nodes' : '/api/settings/nodes');
  const updateUrl = (nodeId: string, admin: boolean) => `${baseUrl(admin)}/${encodeURIComponent(nodeId)}/update`;

  const submitting = (nodeId: string, admin: boolean, version: string | null): NodeUpdateRecord => {
    const now = Date.now();
    return {
      nodeId, admin, jobId: null, state: 'submitting', version, from: null, message: '', active: true, startedAt: now, updatedAt: now,
    };
  };

  /** What the Portal says about a request to update: it answers 200 also when the machine refused or is away. */
  const answered = (record: NodeUpdateRecord, answer: UpdateAnswer): NodeUpdateRecord => {
    const outcome = text(answer.outcome);
    const state = outcome === 'queued'
      ? text(answer.state) || 'queued'
      : text(answer.state) || outcome || (answer.ok ? 'completed' : 'failed');
    return {
      ...record,
      jobId: text(answer.jobId) || record.jobId,
      state,
      version: text(answer.version) || record.version,
      from: text(answer.from) || record.from,
      message: text(answer.error) || text(answer.message) || text(answer.warning),
      active: ACTIVE_STATES.has(state),
      updatedAt: Date.now(),
    };
  };

  const polled = async (record: NodeUpdateRecord): Promise<NodeUpdateRecord> => {
    const reconnecting = (): NodeUpdateRecord => ({
      ...record,
      state: 'reconnecting',
      message: '节点正在重启切换版本，等待自动重连…',
      updatedAt: Date.now(),
    });
    const waiting = () => Date.now() - record.startedAt < RECONNECT_WINDOW_MS;
    try {
      const answer = await portalApi.request<UpdateAnswer>(updateUrl(record.nodeId, record.admin));
      const state = text(answer?.state) || (answer?.ok ? 'completed' : 'failed');
      if (state === 'unreachable' && waiting()) return reconnecting();
      return {
        ...record,
        jobId: text(answer.jobId) || record.jobId,
        state,
        version: text(answer.version) || text(answer.currentVersion) || record.version,
        from: text(answer.from) || record.from,
        message: text(answer.warning) || text(answer.message),
        active: ACTIVE_STATES.has(state),
        updatedAt: Date.now(),
      };
    } catch {
      if (waiting()) return reconnecting();
      return {
        ...record,
        state: 'unreachable',
        message: '等待节点重连超时，请刷新状态或在机器上运行 codey update --status 检查',
        active: false,
        updatedAt: Date.now(),
      };
    }
  };

  const underWay = () =>
    Object.values(snapshot.updates).filter((record) => record.active && record.state !== 'submitting');

  const poll = async () => {
    timer = null;
    const records = await Promise.all(underWay().map(polled));
    put(records);
    if (records.some((record) => DONE_STATES.has(record.state))) set({ finished: snapshot.finished + 1 });
    schedulePoll();
  };

  function schedulePoll() {
    if (timer !== null || underWay().length === 0) return;
    timer = setTimeout(() => void poll(), POLL_MS);
  }

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => snapshot,

    async update(nodeId, { admin, targetVersion }) {
      if (snapshot.updates[nodeId]?.active) return;
      const record = submitting(nodeId, admin, targetVersion);
      put([record]);
      let result: NodeUpdateRecord;
      try {
        result = answered(record, await portalApi.request<UpdateAnswer>(updateUrl(nodeId, admin), {
          method: 'POST',
          body: {},
          timeoutMs: UPDATE_TIMEOUT_MS,
        }));
      } catch (error) {
        result = { ...record, state: 'failed', message: errorMessage(error, '发起更新失败'), active: false, updatedAt: Date.now() };
      }
      put([result]);
      if (DONE_STATES.has(result.state)) set({ finished: snapshot.finished + 1 });
      schedulePoll();
    },

    async updateAll(nodeIds, { admin, targetVersion }) {
      if (snapshot.batches[admin ? 'admin' : 'own'].running) return;
      if (nodeIds.length === 0) {
        setBatch(admin, { running: false, message: '所有在线节点都已是最新版本。', isError: false });
        return;
      }
      const records = new Map(nodeIds.map((nodeId) => [nodeId, submitting(nodeId, admin, targetVersion)]));
      setBatch(admin, {
        running: true,
        message: `正在向 ${nodeIds.length} 台机器批量下发 Codey ${targetVersion} 更新…`,
        isError: false,
      });
      put([...records.values()]);
      try {
        const answer = await portalApi.request<BatchAnswer>(`${baseUrl(admin)}/update-all`, {
          method: 'POST',
          body: { nodeIds },
          timeoutMs: UPDATE_ALL_TIMEOUT_MS,
        });
        const answers = new Map((answer?.results ?? []).map((item) => [text(item.nodeId), item]));
        const results = [...records.values()].map((record) => answered(record, answers.get(record.nodeId) ?? {
          outcome: 'failed',
          error: '门户没有更新这台机器，请刷新状态后重试',
        }));
        put(results);
        setBatch(admin, batchSummary(answer?.summary, text(answer?.targetVersion) || targetVersion));
        if (results.some((record) => DONE_STATES.has(record.state))) set({ finished: snapshot.finished + 1 });
      } catch (error) {
        const message = errorMessage(error, '请稍后重试');
        put([...records.values()].map((record) => ({ ...record, state: 'failed', message, active: false, updatedAt: Date.now() })));
        setBatch(admin, { running: false, message: `批量更新失败：${message}`, isError: true });
      }
      schedulePoll();
    },
  };
}

const updatesByClient = new WeakMap<PortalApiClient, NodeUpdates>();

/** The page's updates, for the lists of machines in 设置 and 管理. */
export function useNodeUpdates(portalApi: PortalApiClient): NodeUpdatesSnapshot & Pick<NodeUpdates, 'update' | 'updateAll'> {
  let nodeUpdates = updatesByClient.get(portalApi);
  if (!nodeUpdates) {
    nodeUpdates = createNodeUpdates(portalApi);
    updatesByClient.set(portalApi, nodeUpdates);
  }
  const { subscribe, getSnapshot, update, updateAll } = nodeUpdates;
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return useMemo(() => ({ ...snapshot, update, updateAll }), [snapshot, update, updateAll]);
}

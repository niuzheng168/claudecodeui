import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import { readEvents, readMachineUsage, readQuota, readUsageOwners } from '@/modules/workbench-shell/model';
import type { UsageMachineRecord, UsagePeriod } from '@/modules/workbench-shell/model';
import type { WorkbenchMachineSummary } from '@/modules/workbench-shell/store';

export type UsageMachineEntry = UsageMachineRecord & {
  accent?: string;
  latencyMs?: number | null;
};

type UsageState = {
  /** The period `byId` is about; numbers of another one are never shown under it. */
  period: UsagePeriod | null;
  byId: Readonly<Record<string, UsageMachineEntry>>;
  /** The run that asked every machine. */
  doneKey: string;
  updatedAt: number | null;
};

const EVENTS_PER_NODE = 40;
/** Machines asked at a time: each takes six requests, and the Portal relays only so many. */
const CONCURRENCY = 4;

function failure(result: PromiseSettledResult<unknown>, ignoreMissing = false): string {
  if (result.status !== 'rejected') return '';
  const reason = result.reason as { status?: unknown; message?: unknown } | null;
  // Machines too old for a part answer 404.
  if (ignoreMissing && reason?.status === 404) return '';
  return typeof reason?.message === 'string' && reason.message.trim() ? reason.message.trim() : '读取失败';
}

const answer = <T>(result: PromiseSettledResult<T>): T | null => (result.status === 'fulfilled' ? result.value : null);

/** What one machine recorded in the period. What it cannot answer now stays as `previous` had it. */
async function readMachine(
  portalApi: PortalApiClient,
  machine: WorkbenchMachineSummary,
  period: UsagePeriod,
  signal: AbortSignal,
): Promise<(previous: UsageMachineEntry | undefined) => UsageMachineEntry> {
  const started = performance.now();
  const read = (path: string) => portalApi.nodeData.get(machine.id, path, signal);
  const sessionsRead = read(`/token-usage/sessions?period=${period}`);
  const readOwners = async () => {
    const list = (await sessionsRead.catch(() => null))?.sessions;
    const ids = (Array.isArray(list) ? list as Array<{ session_id?: unknown } | null> : []).flatMap((entry) =>
      (typeof entry?.session_id === 'string' && entry.session_id ? [entry.session_id] : []));
    if (!ids.length) return null;
    const basePath = (machine.basePath || `/cloudcli/${encodeURIComponent(machine.id)}`).replace(/\/*$/, '/');
    return readUsageOwners(await portalApi.nodeData.usageOwners(basePath, ids, signal));
  };
  const [totals, daily, sessions, quota, events, owners] = await Promise.allSettled([
    read(`/token-usage?period=${period}`),
    read(`/token-usage/daily?period=${period}`),
    sessionsRead,
    read('/usage'),
    read(`/token-usage/events?period=${period}&page=1&page_size=${EVENTS_PER_NODE}`),
    readOwners(),
  ]);
  const latencyMs = Math.max(0, Math.round(performance.now() - started));
  const scopeErrors = {
    summary: failure(totals),
    daily: failure(daily),
    sessions: failure(sessions, true),
    owners: failure(owners, true),
    quota: failure(quota, true),
    events: failure(events, true),
  };
  const name = machine.name || machine.id;
  const accent = machine.accent || '';
  const usage = answer(totals) || answer(daily)
    ? readMachineUsage({ usage: answer(totals), daily: answer(daily), sessions: answer(sessions) })
    : null;
  const nextQuota = answer(quota) ? readQuota(answer(quota)) : null;
  const nextEvents = answer(events) ? readEvents(answer(events), { nodeId: machine.id, name, accent }) : null;
  const silent = !usage && !nextQuota && !nextEvents;
  return (previous) => ({
    nodeId: machine.id,
    name,
    accent,
    usage: usage ? { ...usage, owners: answer(owners) ?? previous?.usage?.owners ?? null } : previous?.usage ?? null,
    quota: nextQuota ?? previous?.quota ?? null,
    events: nextEvents ?? previous?.events ?? [],
    latencyMs,
    scopeErrors,
    error: silent ? scopeErrors.summary || scopeErrors.daily || '无法连接节点' : '',
    loading: false,
  });
}

async function runLimited<T>(items: readonly T[], limit: number, task: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await task(item);
  }));
}

/**
 * Used by UsagePanel: what every machine's model gateway recorded in the
 * period, each machine as soon as it answers.
 */
export function useUsageData(
  portalApi: PortalApiClient,
  machines: readonly WorkbenchMachineSummary[],
  period: UsagePeriod,
): {
  machines: UsageMachineEntry[];
  loading: boolean;
  updatedAt: number | null;
  reload: () => void;
} {
  // The machines' answers for one period, kept through a refresh of the same one.
  const [state, setState] = useState<UsageState>({ period: null, byId: {}, doneKey: '', updatedAt: null });
  // Each refresh is a new run.
  const [run, setRun] = useState(0);

  // The shell's list is a new array whenever anything about a machine changes; only which machines there are matters here.
  const machineIds = machines.map((machine) => machine.id).join('|');
  const machinesRef = useRef(machines);
  useEffect(() => {
    machinesRef.current = machines;
  }, [machines]);

  const requestKey = `${period}|${run}|${machineIds}`;
  useEffect(() => {
    if (!machineIds) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    void (async () => {
      await runLimited(machinesRef.current, CONCURRENCY, async (machine) => {
        if (signal.aborted) return;
        const entryAfter = await readMachine(portalApi, machine, period, signal);
        if (signal.aborted) return;
        setState((prev) => {
          const byId = prev.period === period ? prev.byId : {};
          return { ...prev, period, byId: { ...byId, [machine.id]: entryAfter(byId[machine.id]) } };
        });
      });
      if (!signal.aborted) setState((prev) => ({ ...prev, doneKey: requestKey, updatedAt: Date.now() }));
    })();
    return () => controller.abort();
  }, [machineIds, period, portalApi, requestKey]);

  const { byId, period: readPeriod } = state;
  const entries = useMemo(
    () => machines.map((machine): UsageMachineEntry => {
      const name = machine.name || machine.id;
      const entry = readPeriod === period ? byId[machine.id] : undefined;
      return entry
        ? { ...entry, name }
        : { nodeId: machine.id, name, accent: machine.accent || '', usage: null, quota: null, events: [], error: '', scopeErrors: {}, latencyMs: null, loading: true };
    }),
    [byId, machines, period, readPeriod],
  );

  return {
    machines: entries,
    loading: machineIds !== '' && state.doneKey !== requestKey,
    updatedAt: readPeriod === period ? state.updatedAt : null,
    reload: useCallback(() => setRun((prev) => prev + 1), []),
  };
}

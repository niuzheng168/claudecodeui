import { useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import {
  Activity,
  AlertTriangle,
  BarChart3,
  Clock,
  Cpu,
  Loader2,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';

import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import {
  QUOTA_LABELS,
  SCOPE_LABELS,
  USAGE_GROUPS,
  USAGE_PERIODS,
  filterUsageMachines,
  formatCompact,
  formatCosts,
  formatDateTime,
  formatEffort,
  formatExact,
  formatPercent,
  machineUsageStatus,
  mergeEvents,
  mergeUsage,
  quotaAccounts,
  readEvents,
  readMachineUsage,
  readQuota,
  sessionKey,
  toggleSelectedNode,
  usageRows,
} from '@/modules/workbench-shell/model';
import type {
  UsageGroup,
  UsageMachineRecord,
  UsagePeriod,
} from '@/modules/workbench-shell/model';
import type { NotifyFn } from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import { WorkbenchStoreContext } from '@/modules/workbench-shell/store';
import type {
  WorkbenchMachineSummary,
  WorkbenchProject,
  WorkbenchSessionSummary,
  WorkbenchStoreState,
} from '@/modules/workbench-shell/store';
import { Badge, Button } from '@/shared/ui';
import { cn } from '@/shared/utils';

type UsageMachineEntry = UsageMachineRecord & {
  accent?: string;
  latencyMs?: number | null;
};

type UsageFetchState = {
  loadedKey: string;
  machines: UsageMachineEntry[];
  lastUpdatedAt: number | null;
};

export type UsagePanelProps = {
  /** Unified Portal API client used to query `/api/node-data/:nodeId/*`. */
  portalApi: PortalApiClient;
  /** Account machines; falls back to `WorkbenchStoreContext` when omitted. */
  machines?: readonly WorkbenchMachineSummary[];
  /** Account projects for project-level breakdown; falls back to `WorkbenchStoreContext` when omitted. */
  projects?: readonly WorkbenchProject[];
  /** Known sessions for session/project attribution; falls back to `WorkbenchStoreContext` when omitted. */
  sessions?: readonly WorkbenchSessionSummary[];
  /** Initial time window (`'day' | 'week' | 'month'`). Defaults to `'week'`. */
  initialPeriod?: UsagePeriod;
  /** Initial grouping dimension (`'machine' | 'project' | 'session' | 'model'`). Defaults to `'machine'`. */
  initialGroup?: UsageGroup;
  /** Initial selected node IDs (`null` or empty means all machines). */
  initialSelectedNodes?: readonly string[] | null;
  /** Invoked when period or selected nodes change so the shell router can sync `?period=...&nodes=...`. */
  onFilterChange?: (filters: { period: UsagePeriod; selectedNodes: string[] | null }) => void;
  /** Optional handler to jump into a session from the session breakdown view. */
  onOpenSession?: (nodeId: string, sessionId: string) => void;
  /** Optional global toast notifier. */
  onNotify?: NotifyFn;
  /** When true, omits outer page padding and duplicate H1 header (used inside SettingsPanel). */
  embedded?: boolean;
  className?: string;
};

const RANKED_LIMIT = 12;
const DEFAULT_EVENTS_LIMIT = 20;
const EVENTS_PER_NODE = 50;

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

function settledError(result: PromiseSettledResult<unknown>, ignore404 = false): string {
  if (result.status !== 'rejected') return '';
  const reason = result.reason as { status?: unknown; statusCode?: unknown; message?: unknown } | null;
  const status =
    typeof reason?.status === 'number'
      ? reason.status
      : typeof reason?.statusCode === 'number'
        ? reason.statusCode
        : undefined;
  if (ignore404 && status === 404) return '';
  if (typeof reason?.message === 'string' && reason.message.trim()) return reason.message.trim();
  return '读取失败';
}

function formatResetAt(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function effortBadgeClass(effort: string | null): string {
  switch (effort) {
    case 'high':
    case 'xhigh':
    case 'max':
    case 'ultra':
      return 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300';
    case 'medium':
      return 'border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-300';
    default:
      return 'border-border bg-muted/60 text-muted-foreground';
  }
}

function AccentDot({ color }: { color?: string }) {
  const validHex = typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color) ? color : undefined;
  return (
    <span
      className={cn('inline-block size-2 shrink-0 rounded-full', !validHex && 'bg-primary/60')}
      style={validHex ? { backgroundColor: validHex } : undefined}
      aria-hidden="true"
    />
  );
}

/**
 * Unified React Shell Usage Panel:
 * Aggregates multi-machine token usage, estimated costs, cache hit ratios,
 * daily timeline, Copilot account quotas, machine/project/session/model rankings,
 * and recent gateway request events using `usageModel.ts` & `portalApi.nodeData`.
 */
export function UsagePanel({
  portalApi,
  machines: machinesProp,
  projects: projectsProp,
  sessions: sessionsProp,
  initialPeriod = 'week',
  initialGroup = 'machine',
  initialSelectedNodes = null,
  onFilterChange,
  onOpenSession,
  embedded = false,
  className,
}: UsagePanelProps) {
  // Optional store fallback when props are not explicitly provided
  const storeNodeIds = useOptionalStoreField('nodeIds');
  const storeNodesById = useOptionalStoreField('nodesById');
  const storeProjectIds = useOptionalStoreField('projectIds');
  const storeProjectsById = useOptionalStoreField('projectsById');
  const storeSessionKeys = useOptionalStoreField('sessionKeys');
  const storeSessionsByKey = useOptionalStoreField('sessionsByKey');

  const machines = useMemo<readonly WorkbenchMachineSummary[]>(() => {
    if (machinesProp) return machinesProp;
    if (!storeNodeIds || !storeNodesById) return [];
    return storeNodeIds
      .map((id) => storeNodesById[id])
      .filter((node): node is WorkbenchMachineSummary => Boolean(node));
  }, [machinesProp, storeNodeIds, storeNodesById]);

  const projects = useMemo<readonly WorkbenchProject[]>(() => {
    if (projectsProp) return projectsProp;
    if (!storeProjectIds || !storeProjectsById) return [];
    return storeProjectIds
      .map((id) => storeProjectsById[id])
      .filter((project): project is WorkbenchProject => Boolean(project));
  }, [projectsProp, storeProjectIds, storeProjectsById]);

  const sessions = useMemo<readonly WorkbenchSessionSummary[]>(() => {
    if (sessionsProp) return sessionsProp;
    if (!storeSessionKeys || !storeSessionsByKey) return [];
    return storeSessionKeys
      .map((key) => storeSessionsByKey[key])
      .filter((session): session is WorkbenchSessionSummary => Boolean(session));
  }, [sessionsProp, storeSessionKeys, storeSessionsByKey]);

  const [period, setPeriod] = useState<UsagePeriod>(initialPeriod);
  const [group, setGroup] = useState<UsageGroup>(initialGroup);
  const [selectedNodes, setSelectedNodes] = useState<string[] | null>(() =>
    initialSelectedNodes && initialSelectedNodes.length > 0 ? [...initialSelectedNodes] : null,
  );
  const [eventsLimit, setEventsLimit] = useState(DEFAULT_EVENTS_LIMIT);
  const [refreshNonce, setRefreshNonce] = useState(0);

  const [fetchState, setFetchState] = useState<UsageFetchState>({
    loadedKey: '',
    machines: [],
    lastUpdatedAt: null,
  });

  const machineSignature = useMemo(
    () => machines.map((m) => `${m.id}:${m.name}`).join('|'),
    [machines],
  );
  const requestKey = `${period}|${machineSignature}|${refreshNonce}`;
  const loading = machines.length > 0 && fetchState.loadedKey !== requestKey;

  useEffect(() => {
    if (machines.length === 0) return;
    const controller = new AbortController();
    let cancelled = false;

    async function loadAllMachines() {
      const results = await Promise.all(
        machines.map(async (node): Promise<UsageMachineEntry> => {
          const started = typeof performance !== 'undefined' ? performance.now() : 0;
          const settled = await Promise.allSettled([
            portalApi.nodeData.get(node.id, `/token-usage?period=${period}`, controller.signal),
            portalApi.nodeData.get(node.id, `/token-usage/daily?period=${period}`, controller.signal),
            portalApi.nodeData.get(node.id, `/token-usage/sessions?period=${period}`, controller.signal),
            portalApi.nodeData.get(node.id, '/usage', controller.signal),
            portalApi.nodeData.get(
              node.id,
              `/token-usage/events?period=${period}&page=1&page_size=${EVENTS_PER_NODE}`,
              controller.signal,
            ),
          ]);
          const latencyMs =
            typeof performance !== 'undefined'
              ? Math.max(0, Math.round(performance.now() - started))
              : null;

          const [totalsRes, dailyRes, sessionsRes, quotaRes, eventsRes] = settled;
          const scopeErrors: Record<string, string> = {};
          const summaryErr = settledError(totalsRes);
          const dailyErr = settledError(dailyRes);
          const sessionsErr = settledError(sessionsRes, true);
          const quotaErr = settledError(quotaRes, true);
          const eventsErr = settledError(eventsRes, true);

          if (summaryErr) scopeErrors.summary = summaryErr;
          if (dailyErr) scopeErrors.daily = dailyErr;
          if (sessionsErr) scopeErrors.sessions = sessionsErr;
          if (quotaErr) scopeErrors.quota = quotaErr;
          if (eventsErr) scopeErrors.events = eventsErr;

          const totals = totalsRes.status === 'fulfilled' ? totalsRes.value : null;
          const daily = dailyRes.status === 'fulfilled' ? dailyRes.value : null;
          const sessionsRaw = sessionsRes.status === 'fulfilled' ? sessionsRes.value : null;
          const quotaRaw = quotaRes.status === 'fulfilled' ? quotaRes.value : null;
          const eventsRaw = eventsRes.status === 'fulfilled' ? eventsRes.value : null;

          const hasUsage = Boolean(totals || daily);
          const usage = hasUsage
            ? readMachineUsage({ usage: totals, daily, sessions: sessionsRaw })
            : null;
          const quota = quotaRaw ? readQuota(quotaRaw) : null;
          const events = eventsRaw
            ? readEvents(eventsRaw, {
                nodeId: node.id,
                name: node.name || node.id,
                accent: node.accent || '',
              })
            : [];

          return {
            nodeId: node.id,
            name: node.name || node.id,
            accent: node.accent || '',
            usage,
            quota,
            events,
            latencyMs,
            scopeErrors,
            error:
              !hasUsage && !quota && events.length === 0
                ? summaryErr || dailyErr || '无法连接节点'
                : '',
            loading: false,
          };
        }),
      );

      if (cancelled || controller.signal.aborted) return;
      setFetchState({
        loadedKey: requestKey,
        machines: results,
        lastUpdatedAt: Date.now(),
      });
    }

    void loadAllMachines();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [machines, period, portalApi.nodeData, requestKey]);

  const machineEntries = useMemo<UsageMachineEntry[]>(() => {
    if (machines.length === 0) return [];
    const byId = new Map(fetchState.machines.map((entry) => [entry.nodeId, entry]));
    return machines.map((node) => {
      const existing = byId.get(node.id);
      if (existing) return existing;
      return {
        nodeId: node.id,
        name: node.name || node.id,
        accent: node.accent || '',
        usage: null,
        quota: null,
        events: [],
        error: '',
        scopeErrors: {},
        latencyMs: null,
        loading: true,
      };
    });
  }, [fetchState.machines, machines]);

  const allNodeIds = useMemo(() => machineEntries.map((entry) => entry.nodeId), [machineEntries]);

  const activeMachines = useMemo(
    () => filterUsageMachines(machineEntries, selectedNodes),
    [machineEntries, selectedNodes],
  );

  const activeMachineMap = useMemo(
    () => new Map(activeMachines.map((entry) => [entry.nodeId, entry])),
    [activeMachines],
  );

  const projectNames = useMemo(
    () => new Map(projects.map((project) => [project.id, project.name])),
    [projects],
  );

  const sessionLookupMap = useMemo(() => {
    const map = new Map<string, { key: string; title: string; projectId: string | null }>();
    for (const item of sessions) {
      const key = sessionKey(item.nodeId, item.sessionId);
      map.set(key, {
        key,
        title: item.title || `会话 ${item.sessionId.slice(0, 8)}`,
        projectId: item.projectId ?? null,
      });
    }
    return map;
  }, [sessions]);

  const lookupSession = useCallback(
    (nodeId: string, gatewaySessionId: string) =>
      sessionLookupMap.get(sessionKey(nodeId, gatewaySessionId)) ?? null,
    [sessionLookupMap],
  );

  const resolveProjectName = useCallback(
    (projectId: string) => projectNames.get(projectId) ?? projectId,
    [projectNames],
  );

  const merged = useMemo(() => mergeUsage(activeMachines), [activeMachines]);
  const rows = useMemo(
    () =>
      usageRows(activeMachines, group, {
        lookup: lookupSession,
        projectName: resolveProjectName,
      }),
    [activeMachines, group, lookupSession, resolveProjectName],
  );
  const accounts = useMemo(() => quotaAccounts(activeMachines), [activeMachines]);
  const events = useMemo(() => mergeEvents(activeMachines), [activeMachines]);

  const diagnostics = useMemo(
    () => activeMachines.map((machine) => ({ machine, diag: machineUsageStatus(machine) })),
    [activeMachines],
  );
  const answeredCount = useMemo(
    () => activeMachines.filter((machine) => Boolean(machine.usage)).length,
    [activeMachines],
  );
  const onlineCount = diagnostics.filter(({ diag }) => diag.status === 'online').length;
  const partialCount = diagnostics.filter(({ diag }) => diag.status === 'partial').length;
  const offlineCount = diagnostics.filter(({ diag }) => diag.status === 'offline').length;
  const affected = diagnostics.filter(
    ({ machine, diag }) => Boolean(machine.error) || diag.scopeErrors.length > 0,
  );

  const handleSelectPeriod = (nextPeriod: UsagePeriod) => {
    setPeriod(nextPeriod);
    setEventsLimit(DEFAULT_EVENTS_LIMIT);
    onFilterChange?.({ period: nextPeriod, selectedNodes });
  };

  const handleToggleNode = (nodeId: string) => {
    const next = toggleSelectedNode(allNodeIds, selectedNodes, nodeId);
    setSelectedNodes(next);
    onFilterChange?.({ period, selectedNodes: next });
  };

  const handleSelectAllNodes = () => {
    setSelectedNodes(null);
    onFilterChange?.({ period, selectedNodes: null });
  };

  const { totals } = merged;
  const cacheHitRatio = totals.total_tokens
    ? (totals.cache_read_input_tokens / totals.total_tokens) * 100
    : 0;
  const maxDayTokens = Math.max(1, ...merged.days.map((day) => day.totals.total_tokens));
  const maxRowTokens = Math.max(1, ...rows.map((row) => row.totals.total_tokens));
  const visibleEvents = events.slice(0, eventsLimit);

  return (
    <div
      className={cn(
        embedded
          ? 'flex w-full flex-col gap-5'
          : 'mx-auto flex w-full max-w-6xl flex-col gap-5 px-4 py-4 sm:px-6',
        className,
      )}
      data-testid="usage-panel"
    >
      {/* Header */}
      {!embedded && (
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
          <div className="space-y-0.5">
            <div className="flex items-center gap-2">
              <BarChart3 className="size-5 text-muted-foreground" />
              <h1 className="text-lg font-semibold tracking-tight text-foreground">用量</h1>
            </div>
            <p className="text-xs text-muted-foreground">
              汇总各机器 Codey 模型网关记录的 Token、费用、缓存命中率与账号配额
              {fetchState.lastUpdatedAt ? ` · 更新于 ${formatDateTime(fetchState.lastUpdatedAt)}` : ''}
            </p>
          </div>

          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8 gap-1.5 text-xs"
            disabled={loading}
            onClick={() => setRefreshNonce((prev) => prev + 1)}
          >
            <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />
            {loading ? '读取中…' : '刷新'}
          </Button>
        </header>
      )}

      {/* Period & Group-By Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          {embedded && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 gap-1.5 text-xs"
              disabled={loading}
              onClick={() => setRefreshNonce((prev) => prev + 1)}
            >
              <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />
              {loading ? '读取中…' : '刷新'}
            </Button>
          )}
          <div
            role="group"
            aria-label="时间范围"
            data-testid="usage-period-group"
            className="inline-flex rounded-md border border-border bg-muted/30 p-0.5"
          >
            {(Object.entries(USAGE_PERIODS) as Array<[UsagePeriod, string]>).map(([value, label]) => {
              const active = period === value;
              return (
                <button
                  key={value}
                  type="button"
                  aria-pressed={active}
                  data-testid={`usage-period-${value}`}
                  onClick={() => handleSelectPeriod(value)}
                  className={cn(
                    'rounded px-2.5 py-1 text-xs font-medium transition-colors',
                    active
                      ? 'bg-background text-foreground shadow-sm'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {label}
                </button>
              );
            })}
          </div>

          <div
            role="group"
            aria-label="汇总维度"
            data-testid="usage-group-selector"
            className="inline-flex rounded-md border border-border bg-muted/30 p-0.5"
          >
            {(Object.entries(USAGE_GROUPS) as Array<[UsageGroup, string]>).map(([value, label]) => {
              const active = group === value;
              return (
                <button
                  key={value}
                  type="button"
                  aria-pressed={active}
                  data-testid={`usage-group-${value}`}
                  onClick={() => setGroup(value)}
                  className={cn(
                    'rounded px-2.5 py-1 text-xs font-medium transition-colors',
                    active
                      ? 'bg-background text-foreground shadow-sm'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Multi-node filter chips */}
        {machineEntries.length > 1 && (
          <div
            role="group"
            aria-label="按节点筛选"
            data-testid="usage-node-filters"
            className="flex flex-wrap items-center gap-1.5"
          >
            <span className="text-xs text-muted-foreground">节点：</span>
            {machineEntries.map((machine) => {
              const isAll = !selectedNodes || selectedNodes.length === 0;
              const active = isAll || selectedNodes.includes(machine.nodeId);
              const diag = machineUsageStatus(machine);
              return (
                <button
                  key={machine.nodeId}
                  type="button"
                  aria-pressed={active}
                  data-testid={`usage-node-chip-${machine.nodeId}`}
                  onClick={() => handleToggleNode(machine.nodeId)}
                  className={cn(
                    'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition-colors',
                    active
                      ? 'border-primary/40 bg-primary/10 font-medium text-foreground'
                      : 'border-border bg-background text-muted-foreground opacity-60 hover:opacity-100',
                  )}
                >
                  <AccentDot color={machine.accent} />
                  <span>{machine.name}</span>
                  {diag.status === 'offline' && (
                    <span className="size-1.5 rounded-full bg-destructive" aria-hidden="true" />
                  )}
                  {diag.status === 'partial' && (
                    <span className="size-1.5 rounded-full bg-amber-500" aria-hidden="true" />
                  )}
                </button>
              );
            })}
            {selectedNodes && selectedNodes.length > 0 && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs"
                onClick={handleSelectAllNodes}
              >
                全部节点
              </Button>
            )}
          </div>
        )}
      </div>

      {/* Partial/offline errors */}
      {affected.length > 0 && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-800 dark:text-amber-200"
        >
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          <span>
            部分节点数据不完整：
            {affected
              .map(({ machine, diag }) => {
                const details = diag.scopeErrors.length
                  ? diag.scopeErrors
                      .map(([scope, msg]) => `${SCOPE_LABELS[scope as keyof typeof SCOPE_LABELS] ?? scope}（${msg}）`)
                      .join('、')
                  : machine.error;
                return `${machine.name}：${details}`;
              })
              .join('；')}
          </span>
        </div>
      )}

      {/* Empty / initial loading */}
      {machines.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border bg-card/50 px-4 py-10 text-center text-xs text-muted-foreground">
          还没有接入机器。请在设置中添加机器后查看用量。
        </div>
      ) : loading && answeredCount === 0 ? (
        <div className="flex items-center gap-2 rounded-lg border border-border bg-card px-4 py-10 text-xs text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          正在从 {machines.length} 台机器读取用量数据…
        </div>
      ) : answeredCount === 0 ? (
        <div className="rounded-lg border border-dashed border-border bg-card/50 px-4 py-10 text-center text-xs text-muted-foreground">
          所选节点暂时没有返回用量数据，请稍后刷新重试。
        </div>
      ) : (
        <div className="space-y-5">
          {/* KPI Summary Cards */}
          <div
            className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5"
            data-testid="usage-kpi-cards"
          >
            <div className="rounded-lg border border-border bg-card p-3.5">
              <div className="text-[11px] font-medium text-muted-foreground">Token 总量</div>
              <div className="mt-1 text-xl font-semibold tabular-nums text-foreground" data-testid="usage-total-tokens">
                {formatCompact(totals.total_tokens)}
              </div>
              <div className="mt-0.5 text-[11px] text-muted-foreground">
                {formatExact(totals.total_tokens)} tokens
              </div>
            </div>

            <div className="rounded-lg border border-border bg-card p-3.5">
              <div className="text-[11px] font-medium text-muted-foreground">请求数</div>
              <div className="mt-1 text-xl font-semibold tabular-nums text-foreground" data-testid="usage-total-requests">
                {formatCompact(totals.request_count)}
              </div>
              <div className="mt-0.5 text-[11px] text-muted-foreground">
                {answeredCount} 台机器
              </div>
            </div>

            <div className="rounded-lg border border-border bg-card p-3.5">
              <div className="text-[11px] font-medium text-muted-foreground">估算成本</div>
              <div className="mt-1 text-xl font-semibold tabular-nums text-foreground" data-testid="usage-total-cost">
                {formatCosts(totals.costs)}
              </div>
              <div className="mt-0.5 text-[11px] text-muted-foreground">
                按 Codey 网关记录估算
              </div>
            </div>

            <div className="rounded-lg border border-border bg-card p-3.5">
              <div className="text-[11px] font-medium text-muted-foreground">缓存读取占比</div>
              <div className="mt-1 text-xl font-semibold tabular-nums text-foreground">
                {formatPercent(cacheHitRatio)}
              </div>
              <div className="mt-0.5 text-[11px] text-muted-foreground">
                {formatCompact(totals.cache_read_input_tokens)} tokens 来自缓存
              </div>
            </div>

            <div className="rounded-lg border border-border bg-card p-3.5">
              <div className="text-[11px] font-medium text-muted-foreground">可响应节点</div>
              <div className="mt-1 text-xl font-semibold tabular-nums text-foreground">
                {onlineCount + partialCount} / {activeMachines.length}
              </div>
              <div className="mt-0.5 text-[11px] text-muted-foreground">
                {[
                  partialCount ? `${partialCount} 部分可用` : '',
                  offlineCount ? `${offlineCount} 异常` : '',
                  !partialCount && !offlineCount ? '全部正常' : '',
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </div>
            </div>
          </div>

          {/* Daily Timeline */}
          {merged.days.length > 0 && (
            <section
              className="space-y-3 rounded-lg border border-border bg-card p-4"
              data-testid="usage-daily-timeline"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Activity className="size-4 text-muted-foreground" />
                  <h2 className="text-sm font-semibold text-foreground">每天</h2>
                </div>
                <span className="text-xs text-muted-foreground">共 {merged.days.length} 天</span>
              </div>

              <div
                role="img"
                aria-label="每天的 token 用量"
                className="flex h-40 items-end gap-1.5 overflow-x-auto pt-4"
              >
                {merged.days.map((day) => {
                  const ratio = day.totals.total_tokens / maxDayTokens;
                  const heightPct = day.totals.total_tokens > 0 ? Math.max(ratio * 100, 4) : 0;
                  return (
                    <div
                      key={day.date}
                      title={`${day.date} · ${formatExact(day.totals.total_tokens)} tokens · ${formatExact(day.totals.request_count)} 次请求`}
                      className="flex min-w-[32px] flex-1 flex-col items-center gap-1"
                    >
                      <span className="text-[10px] tabular-nums text-muted-foreground">
                        {day.totals.total_tokens > 0 ? formatCompact(day.totals.total_tokens) : ''}
                      </span>
                      <div className="flex h-24 w-full max-w-[36px] items-end rounded-sm bg-muted/40 p-0.5">
                        <span
                          className="w-full rounded-sm bg-primary/80 transition-all"
                          style={{ height: `${heightPct.toFixed(1)}%` }}
                        />
                      </div>
                      <span className="text-[10px] tabular-nums text-muted-foreground">
                        {day.date.slice(5)}
                      </span>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* Account Quotas */}
          {accounts.length > 0 && (
            <section
              className="space-y-3 rounded-lg border border-border bg-card p-4"
              data-testid="usage-quotas-section"
            >
              <div className="flex items-center gap-2">
                <ShieldCheck className="size-4 text-muted-foreground" />
                <h2 className="text-sm font-semibold text-foreground">账号配额</h2>
              </div>

              <div className="grid gap-3 md:grid-cols-2">
                {accounts.map((account) => (
                  <article
                    key={account.login}
                    className="space-y-2.5 rounded-md border border-border/80 bg-muted/20 p-3.5 text-xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-semibold text-foreground">{account.login}</span>
                      {account.plan && (
                        <Badge variant="outline" className="text-[10px]">
                          {account.plan}
                        </Badge>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                      <span>{account.machines.join('、')}</span>
                      {account.machines.length > 1 && (
                        <Badge
                          variant="outline"
                          className={cn(
                            'px-1.5 py-0 text-[10px]',
                            !account.consistent && 'border-destructive/40 text-destructive',
                          )}
                        >
                          {account.consistent ? '节点数据一致' : '节点快照不同'}
                        </Badge>
                      )}
                    </div>

                    {account.quotas.length > 0 ? (
                      <div className="space-y-2">
                        {account.quotas.map((quota) => {
                          const used = quota.unlimited ? 0 : Math.max(0, 100 - quota.percentRemaining);
                          const valueLabel = quota.unlimited
                            ? '无限'
                            : quota.entitlement > 0
                              ? `${formatCompact(quota.remaining)} / ${formatCompact(quota.entitlement)}`
                              : `${formatPercent(quota.percentRemaining)} 剩余`;
                          return (
                            <div key={quota.id} className="space-y-1">
                              <div className="flex items-center justify-between text-[11px]">
                                <span className="text-muted-foreground">
                                  {QUOTA_LABELS[quota.id as keyof typeof QUOTA_LABELS] ?? quota.id}
                                </span>
                                <span className="font-medium tabular-nums text-foreground">
                                  {valueLabel}
                                </span>
                              </div>
                              <div
                                role="img"
                                aria-label={`已用 ${formatPercent(used)}`}
                                className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
                              >
                                <div
                                  className={cn(
                                    'h-full rounded-full',
                                    used >= 90 ? 'bg-destructive' : 'bg-primary',
                                  )}
                                  style={{ width: `${Math.min(100, used).toFixed(1)}%` }}
                                />
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <p className="text-[11px] text-muted-foreground">没有配额快照</p>
                    )}

                    {account.resetAt && (
                      <p className="text-[11px] text-muted-foreground">
                        {formatResetAt(account.resetAt)} 重置
                      </p>
                    )}
                  </article>
                ))}
              </div>
            </section>
          )}

          {/* Breakdown Ranking & Table */}
          <section
            className="space-y-3 rounded-lg border border-border bg-card p-4"
            data-testid="usage-breakdown-section"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Cpu className="size-4 text-muted-foreground" />
                <h2 className="text-sm font-semibold text-foreground">按{USAGE_GROUPS[group]}</h2>
              </div>
              <span className="text-xs text-muted-foreground">{rows.length} 项</span>
            </div>

            {rows.length === 0 ? (
              <p className="text-xs text-muted-foreground">这段时间没有用量记录。</p>
            ) : (
              <>
                {/* Top-12 horizontal bars */}
                <div className="space-y-2">
                  {rows.slice(0, RANKED_LIMIT).map((row) => {
                    const widthPct = Math.max(
                      (row.totals.total_tokens / maxRowTokens) * 100,
                      row.totals.total_tokens > 0 ? 1 : 0,
                    );
                    const slashIdx = group === 'session' ? row.key.indexOf('/') : -1;
                    const canJump =
                      group === 'session'
                      && Boolean(onOpenSession)
                      && slashIdx > 0
                      && !row.key.startsWith('unknown:')
                      && !row.key.startsWith('rest:')
                      && !row.key.startsWith('unsupported:');

                    return (
                      <div key={row.key} className="grid items-center gap-2 text-xs sm:grid-cols-[200px_1fr_80px]">
                        <div className="min-w-0">
                          {canJump ? (
                            <button
                              type="button"
                              className="truncate text-left font-medium text-foreground hover:underline"
                              onClick={() =>
                                onOpenSession?.(
                                  row.key.slice(0, slashIdx),
                                  row.key.slice(slashIdx + 1),
                                )
                              }
                            >
                              {row.label}
                            </button>
                          ) : (
                            <div className="truncate font-medium text-foreground" title={row.label}>
                              {row.label}
                            </div>
                          )}
                          {row.detail && (
                            <div className="truncate text-[10px] text-muted-foreground" title={row.detail}>
                              {row.detail}
                            </div>
                          )}
                        </div>
                        <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                          <div
                            className="h-full rounded-full bg-primary/80"
                            style={{ width: `${widthPct.toFixed(1)}%` }}
                          />
                        </div>
                        <div className="text-right font-mono text-xs tabular-nums text-foreground">
                          {formatCompact(row.totals.total_tokens)}
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Detailed table */}
                <div className="overflow-x-auto pt-2">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-b border-border text-[11px] text-muted-foreground">
                        <th className="py-2 pr-3 font-medium">{USAGE_GROUPS[group]}</th>
                        {group === 'machine' && (
                          <>
                            <th className="px-2 py-2 font-medium">状态</th>
                            <th className="px-2 py-2 text-right font-medium">延迟</th>
                          </>
                        )}
                        <th className="px-2 py-2 text-right font-medium">Token 总量</th>
                        <th className="px-2 py-2 text-right font-medium">输入</th>
                        <th className="px-2 py-2 text-right font-medium">输出</th>
                        <th className="px-2 py-2 text-right font-medium">缓存读取</th>
                        <th className="px-2 py-2 text-right font-medium">请求数</th>
                        <th className="py-2 pl-2 text-right font-medium">估算成本</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/60">
                      {rows.map((row) => {
                        const machine = group === 'machine' ? activeMachineMap.get(row.key) : null;
                        const diag = machine ? machineUsageStatus(machine) : null;
                        return (
                          <tr key={row.key} className="hover:bg-muted/20">
                            <td className="py-2 pr-3">
                              <div className="flex items-center gap-1.5">
                                {machine && <AccentDot color={machine.accent} />}
                                <span className="font-medium text-foreground">{row.label}</span>
                              </div>
                              {row.detail && (
                                <div className="text-[11px] text-muted-foreground">{row.detail}</div>
                              )}
                            </td>
                            {group === 'machine' && (
                              <>
                                <td className="px-2 py-2">
                                  <Badge
                                    variant="outline"
                                    className={cn(
                                      'px-1.5 py-0 text-[10px]',
                                      diag?.status === 'online'
                                        && 'border-emerald-500/40 text-emerald-700 dark:text-emerald-300',
                                      diag?.status === 'offline'
                                        && 'border-destructive/40 text-destructive',
                                    )}
                                  >
                                    {diag?.label ?? '—'}
                                  </Badge>
                                </td>
                                <td className="px-2 py-2 text-right tabular-nums text-muted-foreground">
                                  {typeof machine?.latencyMs === 'number'
                                    ? `${Math.round(machine.latencyMs)} ms`
                                    : '—'}
                                </td>
                              </>
                            )}
                            <td className="px-2 py-2 text-right font-mono tabular-nums text-foreground">
                              {formatExact(row.totals.total_tokens)}
                            </td>
                            <td className="px-2 py-2 text-right font-mono tabular-nums text-muted-foreground">
                              {formatExact(row.totals.input_tokens)}
                            </td>
                            <td className="px-2 py-2 text-right font-mono tabular-nums text-muted-foreground">
                              {formatExact(row.totals.output_tokens)}
                            </td>
                            <td className="px-2 py-2 text-right font-mono tabular-nums text-muted-foreground">
                              {formatExact(row.totals.cache_read_input_tokens)}
                            </td>
                            <td className="px-2 py-2 text-right font-mono tabular-nums text-muted-foreground">
                              {formatExact(row.totals.request_count)}
                            </td>
                            <td className="py-2 pl-2 text-right font-mono tabular-nums text-foreground">
                              {formatCosts(row.totals.costs)}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </section>

          {/* Recent Request Events */}
          <section
            className="space-y-3 rounded-lg border border-border bg-card p-4"
            data-testid="usage-events-section"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Clock className="size-4 text-muted-foreground" />
                <h2 className="text-sm font-semibold text-foreground">最近请求</h2>
              </div>
              <span className="text-xs text-muted-foreground">{events.length} 条已聚合</span>
            </div>

            {events.length === 0 ? (
              <p className="text-xs text-muted-foreground">所选范围内还没有请求事件。</p>
            ) : (
              <>
                <div className="overflow-x-auto">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-b border-border text-[11px] text-muted-foreground">
                        <th className="py-2 pr-2 font-medium">时间</th>
                        <th className="px-2 py-2 font-medium">节点</th>
                        <th className="px-2 py-2 font-medium">模型</th>
                        <th className="px-2 py-2 font-medium">推理强度</th>
                        <th className="px-2 py-2 font-medium">接口</th>
                        <th className="px-2 py-2 text-right font-medium">总 Token</th>
                        <th className="px-2 py-2 text-right font-medium">缓存读取</th>
                        <th className="px-2 py-2 text-right font-medium">输出</th>
                        <th className="py-2 pl-2 text-right font-medium">成本</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/60">
                      {visibleEvents.map((event) => (
                        <tr key={event.id} className="hover:bg-muted/20">
                          <td className="whitespace-nowrap py-2 pr-2 tabular-nums text-muted-foreground">
                            {formatDateTime(event.created_at_ms)}
                          </td>
                          <td className="whitespace-nowrap px-2 py-2">
                            <span className="inline-flex items-center gap-1.5">
                              <AccentDot color={event.nodeAccent} />
                              <span>{event.nodeName}</span>
                            </span>
                          </td>
                          <td className="max-w-[200px] truncate px-2 py-2 font-mono" title={event.model}>
                            {event.model}
                          </td>
                          <td className="px-2 py-2">
                            <Badge
                              variant="outline"
                              className={cn(
                                'px-1.5 py-0 text-[10px]',
                                effortBadgeClass(event.reasoningEffort),
                              )}
                            >
                              {formatEffort(event.reasoningEffort)}
                            </Badge>
                          </td>
                          <td className="px-2 py-2 text-muted-foreground">
                            <span>{event.endpoint || '—'}</span>
                            {event.source && <span className="ml-1 opacity-75">({event.source})</span>}
                          </td>
                          <td className="px-2 py-2 text-right font-mono tabular-nums text-foreground">
                            {formatExact(event.total_tokens)}
                          </td>
                          <td className="px-2 py-2 text-right font-mono tabular-nums text-muted-foreground">
                            {formatCompact(event.cache_read_input_tokens)}
                          </td>
                          <td className="px-2 py-2 text-right font-mono tabular-nums text-muted-foreground">
                            {formatExact(event.output_tokens)}
                          </td>
                          <td className="py-2 pl-2 text-right font-mono tabular-nums text-foreground">
                            {event.cost ? formatCosts([event.cost]) : '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {eventsLimit < events.length && (
                  <div className="flex justify-center pt-1">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="text-xs"
                      onClick={() => setEventsLimit((prev) => prev + DEFAULT_EVENTS_LIMIT)}
                    >
                      显示更多（剩余 {events.length - eventsLimit} 条）
                    </Button>
                  </div>
                )}
              </>
            )}
          </section>

          <p className="text-[11px] text-muted-foreground">
            只统计经过各机器 Codey 模型网关的调用；按项目和会话汇总需要机器升级到支持会话统计的 Codey 版本。
          </p>
        </div>
      )}
    </div>
  );
}

/**
 * Pure usage aggregation rules for the Workbench overview's 用量 tab.
 * Sums token usage, costs, quotas, and request events across machines.
 */

export const USAGE_PERIODS = Object.freeze({ day: '今日', week: '近 7 天', month: '近 30 天' } as const);
export type UsagePeriod = keyof typeof USAGE_PERIODS;

export const USAGE_GROUPS = Object.freeze({ machine: '机器', project: '项目', session: '会话', model: '模型' } as const);
export type UsageGroup = keyof typeof USAGE_GROUPS;

const COUNTS = Object.freeze([
  'input_tokens',
  'output_tokens',
  'cache_read_input_tokens',
  'cache_creation_input_tokens',
  'total_tokens',
  'request_count',
] as const);

type CountField = (typeof COUNTS)[number];

export type UsageCost = {
  currency: string;
  amount: number;
};

export type UsageTotals = Record<CountField, number> & {
  costs: UsageCost[];
};

export type MachineUsageModelEntry = {
  model: string;
  totals: UsageTotals;
};

export type MachineUsageDayEntry = {
  date: string;
  totals: UsageTotals;
};

export type MachineUsageSessionEntry = {
  sessionId: string | null;
  totals: UsageTotals;
};

/** The Codey session some usage belongs to, as its machine describes it. */
export type UsageOwner = {
  sessionId: string;
  title: string;
  path: string;
  createdAt: string;
};

export type MachineUsage = {
  totals: UsageTotals;
  byModel: MachineUsageModelEntry[];
  days: MachineUsageDayEntry[];
  sessions: MachineUsageSessionEntry[] | null;
  truncated: boolean;
  /** By the gateway's session ID; null from a machine that cannot say. */
  owners: ReadonlyMap<string, UsageOwner> | null;
};

export type QuotaSnapshot = {
  id: string;
  unlimited: boolean;
  percentRemaining: number;
  remaining: number;
  entitlement: number;
};

export type MachineQuota = {
  login: string;
  plan: string;
  resetAt: string;
  quotas: QuotaSnapshot[];
};

export type UsageEvent = {
  id: string;
  nodeId: string;
  nodeName: string;
  nodeAccent: string;
  created_at_ms: number;
  model: string;
  endpoint: string;
  source: string;
  reasoningEffort: string | null;
  effortSource: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
  total_tokens: number;
  cost: UsageCost | null;
};

export type UsageMachineRecord = {
  nodeId: string;
  name: string;
  usage?: MachineUsage | null;
  quota?: MachineQuota | null;
  events?: readonly UsageEvent[];
  loading?: boolean;
  error?: string | null;
  scopeErrors?: Readonly<Record<string, string | null | undefined>>;
};

export type UsageRow = {
  key: string;
  label: string;
  detail: string;
  totals: UsageTotals;
};

const exact = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 0 });
const compact = new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 2 });
const finite = (value: unknown): number => (Number.isFinite(Number(value)) ? Number(value) : 0);

export const formatExact = (value: unknown): string => exact.format(finite(value));
export const formatCompact = (value: unknown): string =>
  Math.abs(finite(value)) < 1000 ? formatExact(value) : compact.format(finite(value));
export const formatPercent = (value: unknown): string => `${finite(value).toFixed(1).replace(/\.0$/, '')}%`;

export function formatCosts(costs?: readonly UsageCost[] | null): string {
  if (!costs?.length) return '—';
  return costs
    .map(({ amount, currency }) => {
      try {
        return new Intl.NumberFormat('zh-CN', {
          style: 'currency',
          currency,
          maximumFractionDigits: amount < 1 ? 4 : 2,
        }).format(amount);
      } catch {
        return `${amount.toFixed(2)} ${currency}`;
      }
    })
    .join(' + ');
}

/** Counts that are all numbers, and costs by currency, from whatever a machine answered. */
export function readTotals(value: unknown): UsageTotals {
  const record = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const totals: UsageTotals = {
    input_tokens: finite(record.input_tokens),
    output_tokens: finite(record.output_tokens),
    cache_read_input_tokens: finite(record.cache_read_input_tokens),
    cache_creation_input_tokens: finite(record.cache_creation_input_tokens),
    total_tokens: finite(record.total_tokens),
    request_count: finite(record.request_count),
    costs: (Array.isArray(record.costs) ? record.costs : [])
      .filter((cost): cost is UsageCost => (
        Boolean(cost)
        && typeof (cost as Record<string, unknown>).currency === 'string'
        && Number.isFinite((cost as Record<string, unknown>).amount)
      ))
      .map(({ currency, amount }) => ({ currency, amount })),
  };
  return totals;
}

export function addTotals(target: UsageTotals, source: UsageTotals, sign = 1): UsageTotals {
  for (const field of COUNTS) target[field] += sign * source[field];
  for (const cost of source.costs) {
    const same = target.costs.find((item) => item.currency === cost.currency);
    if (same) same.amount += sign * cost.amount;
    else target.costs.push({ ...cost, amount: sign * cost.amount });
  }
  return target;
}

function remainder(whole: UsageTotals, parts: readonly UsageTotals[]): UsageTotals {
  const rest = addTotals(readTotals(null), whole);
  for (const part of parts) addTotals(rest, part, -1);
  for (const field of COUNTS) rest[field] = Math.max(0, rest[field]);
  rest.costs = rest.costs.filter((cost) => cost.amount > 1e-6);
  return rest;
}

export function readMachineUsage({
  usage,
  daily,
  sessions,
}: {
  usage?: Record<string, unknown> | null;
  daily?: Record<string, unknown> | null;
  sessions?: Record<string, unknown> | null;
}): MachineUsage {
  const rawByModel = Array.isArray(usage?.byModel) ? usage.byModel : [];
  const rawDays = Array.isArray(daily?.days) ? daily.days : [];
  const rawSessions = Array.isArray(sessions?.sessions) ? sessions.sessions : null;

  return {
    totals: readTotals(usage?.totals),
    byModel: rawByModel
      .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof (entry as Record<string, unknown>).model === 'string')
      .map((entry) => ({ model: entry.model as string, totals: readTotals(entry) })),
    days: rawDays
      .filter((day): day is Record<string, unknown> => Boolean(day) && typeof (day as Record<string, unknown>).date === 'string')
      .map((day) => ({ date: day.date as string, totals: readTotals(day.totals) })),
    sessions: rawSessions
      ? rawSessions.map((entry) => {
        const record = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
        return {
          sessionId: typeof record.session_id === 'string' && record.session_id ? record.session_id : null,
          totals: readTotals(record.totals),
        };
      })
      : null,
    truncated: sessions?.truncated === true,
    owners: null,
  };
}

/** The machine's answer about whose usage its gateway recorded (`api/providers/sessions/usage-owners`). */
export function readUsageOwners(value: unknown): MachineUsage['owners'] {
  const list = (value as { data?: { sessions?: unknown } } | null)?.data?.sessions;
  if (!Array.isArray(list)) return null;
  const text = (field: unknown) => (typeof field === 'string' ? field : '');
  return new Map((list as Array<Record<string, unknown> | null>).flatMap((entry): Array<[string, UsageOwner]> => (
    typeof entry?.id === 'string' && typeof entry.sessionId === 'string' && entry.sessionId
      ? [[entry.id, {
        sessionId: entry.sessionId, title: text(entry.title), path: text(entry.projectPath), createdAt: text(entry.createdAt),
      }]]
      : []
  )));
}

export const QUOTA_LABELS = Object.freeze({
  chat: 'Chat',
  completions: 'Completions',
  premium_interactions: 'Premium interactions',
} as const);

export function readQuota(value: unknown): MachineQuota | null {
  const record = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const text = (field: string, limit: number) =>
    typeof record[field] === 'string' ? (record[field] as string).slice(0, limit) : '';
  const snapshots = record.quota_snapshots;
  const quotas: QuotaSnapshot[] = snapshots && typeof snapshots === 'object' && !Array.isArray(snapshots)
    ? Object.entries(snapshots as Record<string, Record<string, unknown> | null | undefined>)
      .map(([key, quota]) => ({
        id: String(quota?.quota_id || key).slice(0, 80),
        unlimited: Boolean(quota?.unlimited),
        percentRemaining: Math.max(0, Math.min(100, finite(quota?.percent_remaining))),
        remaining: finite(quota?.remaining ?? quota?.quota_remaining),
        entitlement: finite(quota?.entitlement),
      }))
      .sort((a, b) => a.id.localeCompare(b.id))
    : [];
  const login = text('login', 120);
  if (!login && !quotas.length) return null;
  return {
    login,
    plan: text('copilot_plan', 80),
    resetAt: text('quota_reset_date_utc', 80) || text('quota_reset_date', 80),
    quotas,
  };
}

export const EFFORT_LABELS: Readonly<Record<string, string>> = Object.freeze({
  none: '无',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '最大',
  ultra: '极限',
  persistent: '持续',
});

export const SCOPE_LABELS = Object.freeze({
  summary: '用量汇总',
  daily: '按日统计',
  sessions: '会话统计',
  owners: '会话对应',
  quota: '账号配额',
  events: '请求事件',
} as const);

export function formatEffort(effort?: string | null): string {
  if (!effort) return '—';
  return EFFORT_LABELS[effort] ?? effort;
}

export function formatDateTime(ms: unknown): string {
  if (!Number.isFinite(Number(ms)) || Number(ms) <= 0) return '—';
  return new Date(Number(ms)).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

function safeText(value: unknown, limit = 160): string {
  return String(value ?? '').trim().slice(0, limit);
}

/** Normalizes one machine's `/token-usage/events` answer: a page of requests, newest first, in `items`. */
export function readEvents(
  value: unknown,
  { nodeId = '', name = '', accent = '' }: { nodeId?: string; name?: string; accent?: string } = {},
): UsageEvent[] {
  const items = (value as { items?: unknown } | null)?.items;
  return (Array.isArray(items) ? items : []).map((raw: unknown) => {
    const event = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const rawEffort = safeText(event.reasoning_effort ?? event.reasoningEffort, 64).toLowerCase();
    const reasoningEffort = /^[a-z0-9_-]{1,64}$/.test(rawEffort) ? rawEffort : null;
    const rawCost = (event.cost && typeof event.cost === 'object' ? event.cost : {}) as Record<string, unknown>;
    const costAmount = Number(rawCost.amount);
    const costCurrency = safeText(rawCost.currency, 12).toUpperCase();
    return {
      id: `${nodeId}:${safeText(event.id, 80)}`,
      nodeId,
      nodeName: name || nodeId,
      nodeAccent: accent || '',
      created_at_ms: finite(event.created_at_ms),
      model: safeText(event.model || 'unknown', 160) || 'unknown',
      endpoint: safeText(event.endpoint, 80),
      source: safeText(event.source, 80),
      reasoningEffort,
      effortSource: reasoningEffort ? safeText(event.effortSource, 40) || 'copilot-api' : null,
      input_tokens: finite(event.input_tokens),
      output_tokens: finite(event.output_tokens),
      cache_read_input_tokens: finite(event.cache_read_input_tokens),
      cache_creation_input_tokens: finite(event.cache_creation_input_tokens),
      total_tokens: finite(event.total_tokens),
      cost: costCurrency && Number.isFinite(costAmount) ? { amount: costAmount, currency: costCurrency } : null,
    };
  });
}

export function mergeEvents(machines: readonly Pick<UsageMachineRecord, 'events'>[]): UsageEvent[] {
  const merged: UsageEvent[] = [];
  for (const machine of machines) {
    if (Array.isArray(machine.events)) merged.push(...machine.events);
  }
  return merged.sort((a, b) => b.created_at_ms - a.created_at_ms || b.id.localeCompare(a.id));
}

export function filterUsageMachines<T extends Pick<UsageMachineRecord, 'nodeId'>>(
  machines: readonly T[],
  selectedNodes?: readonly string[] | null,
): T[] {
  if (!Array.isArray(selectedNodes) || !selectedNodes.length) return [...machines];
  const set = new Set(selectedNodes);
  const filtered = machines.filter((machine) => set.has(machine.nodeId));
  return filtered.length ? filtered : [...machines];
}

export function toggleSelectedNode(
  allNodeIds: readonly string[],
  selectedNodes: readonly string[] | null | undefined,
  nodeId: string,
): string[] | null {
  const unique = [...new Set(allNodeIds)];
  if (unique.length <= 1 || !unique.includes(nodeId)) return null;
  const current =
    Array.isArray(selectedNodes) && selectedNodes.length
      ? unique.filter((id) => selectedNodes.includes(id))
      : unique;
  let next: string[];
  if (current.includes(nodeId)) {
    if (current.length <= 1) return current;
    next = current.filter((id) => id !== nodeId);
  } else {
    next = unique.filter((id) => current.includes(id) || id === nodeId);
  }
  return next.length === unique.length ? null : next;
}

export function machineUsageStatus(machine: UsageMachineRecord): {
  status: 'loading' | 'offline' | 'partial' | 'online';
  label: string;
  scopeErrors: Array<[string, string]>;
} {
  const scopeErrors = Object.entries(machine.scopeErrors ?? {}).filter(
    (entry): entry is [string, string] => Boolean(entry[1]),
  );
  const hasAny = Boolean(machine.usage || machine.quota || machine.events?.length);
  if (machine.loading && !hasAny && !machine.error) {
    return { status: 'loading', label: '读取中', scopeErrors };
  }
  if (machine.error && !hasAny) {
    return { status: 'offline', label: '异常', scopeErrors };
  }
  if (machine.error || scopeErrors.length) {
    return { status: 'partial', label: '部分可用', scopeErrors };
  }
  if (hasAny) {
    return { status: 'online', label: '正常', scopeErrors };
  }
  return { status: 'loading', label: '读取中', scopeErrors };
}

export function quotaAccounts(
  machines: readonly Pick<UsageMachineRecord, 'nodeId' | 'name' | 'quota'>[],
): Array<{
  login: string;
  plan: string;
  resetAt: string;
  quotas: QuotaSnapshot[];
  machines: string[];
  consistent: boolean;
}> {
  type Accumulator = {
    login: string;
    plan: string;
    resetAt: string;
    quotas: QuotaSnapshot[];
    machines: string[];
    snapshots: QuotaSnapshot[][];
  };
  const accounts = new Map<string, Accumulator>();
  for (const machine of machines) {
    const { quota } = machine;
    if (!quota) continue;
    const key = quota.login || `unknown:${machine.nodeId}`;
    if (!accounts.has(key)) {
      accounts.set(key, {
        login: quota.login || '未知账号',
        plan: quota.plan,
        resetAt: quota.resetAt,
        quotas: quota.quotas,
        machines: [],
        snapshots: [],
      });
    }
    const account = accounts.get(key)!;
    account.machines.push(machine.name);
    if (quota.quotas.length) account.snapshots.push(quota.quotas);
    if (!account.quotas.length) account.quotas = quota.quotas;
    if (!account.plan && quota.plan) account.plan = quota.plan;
    if (!account.resetAt && quota.resetAt) account.resetAt = quota.resetAt;
  }
  return [...accounts.values()].map(({ snapshots, ...account }) => {
    const signatures = snapshots.map((snapshot) =>
      JSON.stringify(
        snapshot.map(({ id, unlimited, percentRemaining, remaining, entitlement }) => ({
          id,
          unlimited,
          percentRemaining,
          remaining,
          entitlement,
        })),
      ),
    );
    return {
      ...account,
      consistent: signatures.length <= 1 || signatures.every((sig) => sig === signatures[0]),
    };
  });
}

function slot(map: Map<string, UsageTotals>, key: string): UsageTotals {
  let existing = map.get(key);
  if (!existing) {
    existing = readTotals(null);
    map.set(key, existing);
  }
  return existing;
}

export function mergeUsage(
  machines: readonly Pick<UsageMachineRecord, 'usage'>[],
): {
  totals: UsageTotals;
  days: MachineUsageDayEntry[];
  byModel: MachineUsageModelEntry[];
} {
  const totals = readTotals(null);
  const days = new Map<string, UsageTotals>();
  const models = new Map<string, UsageTotals>();
  for (const machine of machines) {
    if (!machine.usage) continue;
    addTotals(totals, machine.usage.totals);
    for (const day of machine.usage.days) addTotals(slot(days, day.date), day.totals);
    for (const entry of machine.usage.byModel) addTotals(slot(models, entry.model), entry.totals);
  }
  return {
    totals,
    days: [...days].sort(([a], [b]) => a.localeCompare(b)).map(([date, dayTotals]) => ({ date, totals: dayTotals })),
    byModel: [...models].map(([model, modelTotals]) => ({ model, totals: modelTotals })),
  };
}

/**
 * The ranking for one grouping, largest first. The gateway names a session by
 * its harness's ID, and one Codey session has several over time;
 * `usage.owners` says whose each is. `lookup` finds the Workbench session with
 * that Codey ID. Without owners the gateway's ID is looked up itself, which
 * finds the sessions Codey did not start.
 */
export function usageRows(
  machines: readonly Pick<UsageMachineRecord, 'nodeId' | 'name' | 'usage'>[],
  group: UsageGroup,
  {
    lookup = () => null,
    projectName = (id: string) => id,
  }: {
    lookup?: (nodeId: string, sessionId: string, owner: UsageOwner | null) => { key: string; title: string; projectId: string | null } | null;
    projectName?: (id: string) => string;
  } = {},
): UsageRow[] {
  const rows = new Map<string, UsageRow>();
  const add = (key: string, label: string, detail: string, totals: UsageTotals) => {
    let row = rows.get(key);
    if (!row) {
      row = { key, label, detail, totals: readTotals(null) };
      rows.set(key, row);
    }
    addTotals(row.totals, totals);
  };
  for (const machine of machines) {
    const { usage } = machine;
    if (!usage) continue;
    if (group === 'machine') {
      add(machine.nodeId, machine.name, '', usage.totals);
    } else if (group === 'model') {
      for (const entry of usage.byModel) add(`model:${entry.model}`, entry.model, '', entry.totals);
    } else if (!usage.sessions) {
      add(`unsupported:${machine.nodeId}`, machine.name, '这台机器升级后才能按会话统计', usage.totals);
    } else {
      for (const entry of usage.sessions) {
        const owner = (entry.sessionId && usage.owners?.get(entry.sessionId)) || null;
        const session = entry.sessionId ? lookup(machine.nodeId, owner?.sessionId ?? entry.sessionId, owner) : null;
        if (group === 'session') {
          if (session) {
            add(
              session.key,
              session.title,
              `${machine.name} · ${session.projectId ? projectName(session.projectId) : '未归入项目'}`,
              entry.totals,
            );
          } else {
            add(`unknown:${machine.nodeId}`, `${machine.name} 上没对上会话的调用`, '会话不在列表里，或调用没带会话 ID', entry.totals);
          }
        } else if (session) {
          add(
            `project:${session.projectId ?? ''}`,
            session.projectId ? projectName(session.projectId) : '未归入项目',
            '',
            entry.totals,
          );
        } else {
          add('project:unknown', '没对上会话的调用', '会话不在列表里，或调用没带会话 ID', entry.totals);
        }
      }
      if (usage.truncated) {
        const rest = remainder(usage.totals, usage.sessions.map((entry) => entry.totals));
        if (group === 'session') {
          add(`rest:${machine.nodeId}`, `${machine.name} 上其余的会话`, '机器只列出用量最大的 1000 个会话', rest);
        } else {
          add('project:rest', '没列出的会话', '机器只列出用量最大的 1000 个会话', rest);
        }
      }
    }
  }
  return [...rows.values()].sort(
    (a, b) => b.totals.total_tokens - a.totals.total_tokens || a.label.localeCompare(b.label, 'zh-CN'),
  );
}

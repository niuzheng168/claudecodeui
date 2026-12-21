import type {
  AutomationCreateInput,
  AutomationExecutionMode,
  AutomationMachineSummary,
  AutomationProjectSummary,
  AutomationRecord,
  AutomationRunStatus,
  AutomationTriggerConfig,
  AutomationTriggerSource,
  AutomationTriggerType,
  IntervalPreset,
  ProjectAutomationsSummary,
  StartAgentOptions,
  StartOptions,
} from '@/modules/automations/types';

export const TRIGGER_TYPES: readonly AutomationTriggerType[] = ['interval', 'cron', 'once', 'webhook'];

export const TRIGGER_TYPE_LABELS: Readonly<Record<AutomationTriggerType, string>> = {
  interval: '定时预设',
  cron: 'Cron',
  once: '一次性',
  webhook: 'Webhook',
};

export const INTERVAL_PRESETS: readonly IntervalPreset[] = [
  'daily',
  'weekdays',
  'weekly',
  'hourly',
  'every_n_minutes',
];

export const INTERVAL_PRESET_LABELS: Readonly<Record<IntervalPreset, string>> = {
  hourly: '每小时',
  daily: '每天',
  weekdays: '工作日（周一至周五）',
  weekly: '每周',
  every_n_minutes: '每 N 分钟',
};

export const DAY_OF_WEEK_LABELS: readonly string[] = [
  '周日',
  '周一',
  '周二',
  '周三',
  '周四',
  '周五',
  '周六',
];

export const EXECUTION_MODES: readonly AutomationExecutionMode[] = [
  'new_task_folder',
  'new_worktree',
  'reuse_session',
];

export const EXECUTION_MODE_LABELS: Readonly<Record<AutomationExecutionMode, string>> = {
  new_task_folder: '新任务目录',
  new_worktree: '新 Worktree',
  reuse_session: '复用会话',
};

export const RUN_STATUS_LABELS: Readonly<Record<AutomationRunStatus, string>> = {
  queued: '排队中',
  precheck_running: '预检中',
  skipped_precheck: '预检跳过',
  running: '运行中',
  succeeded: '成功',
  failed: '失败',
};

export const ACTIVE_RUN_STATUSES: readonly AutomationRunStatus[] = [
  'queued',
  'precheck_running',
  'running',
];

export const TRIGGER_SOURCE_LABELS: Readonly<Record<AutomationTriggerSource, string>> = {
  scheduled: '定时',
  manual: '手动',
  webhook: 'Webhook',
};

export const PERMISSION_MODE_LABELS: Readonly<Record<string, string>> = {
  default: '每步确认',
  auto: '自动判断',
  acceptEdits: '自动改文件，命令需确认',
  bypassPermissions: '完全访问',
  plan: '先出方案（只读）',
};

export const PROVIDER_LABELS: Readonly<Record<string, string>> = {
  claude: 'Claude',
  codex: 'Codex',
  antigravity: 'Google Antigravity',
  opencode: 'OpenCode',
  cursor: 'Cursor',
  gemini: 'Gemini',
  copilot: 'GitHub Copilot',
  kiro: 'Kiro',
};

export const PROMPT_TEMPLATE_VARIABLES: readonly { token: string; label: string }[] = [
  { token: '{{project_name}}', label: '项目名' },
  { token: '{{automation_name}}', label: '自动化名' },
  { token: '{{trigger_type}}', label: '触发来源' },
  { token: '{{timestamp}}', label: '触发时间' },
  { token: '{{precheck_output}}', label: '预检输出' },
  { token: '{{webhook_payload}}', label: 'Webhook 载荷' },
];

export const COMMON_TIMEZONES: readonly string[] = [
  'Asia/Shanghai',
  'Asia/Tokyo',
  'Asia/Singapore',
  'America/Los_Angeles',
  'America/New_York',
  'Europe/London',
  'Europe/Berlin',
  'UTC',
];

const MONTH_NAMES: Readonly<Record<string, number>> = {
  JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6,
  JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12,
};

const DOW_NAMES: Readonly<Record<string, number>> = {
  SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6,
};

const PROVIDER_ID_PATTERN = /^[a-z][a-z0-9_-]{1,31}$/;

type CronField = {
  values: Set<number>;
  sorted: number[];
  restricted: boolean;
};

export type ParsedCronRule = {
  minute: CronField;
  hour: CronField;
  dom: CronField;
  month: CronField;
  dow: CronField;
};

export type CronParseResult =
  | { ok: true; rule: ParsedCronRule }
  | { ok: false; error: string };

export type PreviewRunsResult = {
  valid: boolean;
  error?: string;
  runs: number[];
};

export function machineIdOf(machine: AutomationMachineSummary): string {
  return machine.id ?? machine.nodeId ?? '';
}

export function machineOnlineOf(machine: AutomationMachineSummary | undefined): boolean | null {
  if (!machine) return null;
  if (typeof machine.online === 'boolean') return machine.online;
  if (machine.status === 'ready' || machine.status === 'online') return true;
  if (machine.status === 'error' || machine.status === 'offline') return false;
  return null;
}

export function providerLabel(provider: string | null | undefined): string {
  if (!provider) return '默认';
  return PROVIDER_LABELS[provider] ?? provider;
}

export function extractStartAgents(options: StartOptions | null | undefined): Record<string, StartAgentOptions> | null {
  if (!options || typeof options !== 'object') return null;
  if ('agents' in options && options.agents && typeof options.agents === 'object') {
    return options.agents as Record<string, StartAgentOptions>;
  }
  const candidate = options as Record<string, unknown>;
  const entries = Object.entries(candidate).filter(
    ([, value]) => Boolean(value && typeof value === 'object' && Array.isArray((value as StartAgentOptions).models)),
  );
  if (!entries.length) return null;
  return Object.fromEntries(entries) as Record<string, StartAgentOptions>;
}

export function isValidTimeZone(timeZone: string): boolean {
  if (!timeZone.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timeZone.trim() });
    return true;
  } catch {
    return false;
  }
}

export function defaultTimeZone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz && isValidTimeZone(tz)) return tz;
  } catch {
    // Fall back to UTC below.
  }
  return 'UTC';
}

export function timeZoneChoices(current = ''): string[] {
  const local = defaultTimeZone();
  const list = [local, ...COMMON_TIMEZONES];
  if (current && !list.includes(current)) list.unshift(current);
  return [...new Set(list)];
}

function pad2(value: number | undefined): string {
  return String(Math.max(0, Math.floor(Number(value) || 0))).padStart(2, '0');
}

function parseCronAtom(
  raw: string,
  min: number,
  max: number,
  names: Readonly<Record<string, number>> | null,
  wrapSevenToZero: boolean,
): number | null {
  const upper = raw.trim().toUpperCase();
  if (!upper) return null;
  let value: number;
  if (names && Object.prototype.hasOwnProperty.call(names, upper)) {
    value = names[upper];
  } else if (/^\d+$/.test(upper)) {
    value = Number(upper);
  } else {
    return null;
  }
  if (wrapSevenToZero && value === 7) value = 0;
  if (!Number.isInteger(value) || value < min || value > max) return null;
  return value;
}

function parseCronField(
  field: string,
  min: number,
  max: number,
  names: Readonly<Record<string, number>> | null = null,
  wrapSevenToZero = false,
): { field?: CronField; error?: string } {
  const trimmed = field.trim();
  if (!trimmed) return { error: '字段不能为空' };
  const restricted = trimmed !== '*' && trimmed !== '?';
  const values = new Set<number>();

  for (const part of trimmed.split(',')) {
    const piece = part.trim();
    if (!piece) return { error: `无效分段：${field}` };
    const slashParts = piece.split('/');
    if (slashParts.length > 2) return { error: `步长语法错误：${piece}` };
    const rangePart = slashParts[0];
    let step = 1;
    if (slashParts.length === 2) {
      if (!/^\d+$/.test(slashParts[1])) return { error: `步长必须为正整数：${piece}` };
      step = Number(slashParts[1]);
      if (step < 1 || step > max - min + 1) return { error: `步长超出范围：${piece}` };
    }
    if (rangePart === '*' || rangePart === '?') {
      for (let v = min; v <= max; v += step) values.add(v);
      continue;
    }
    const dashParts = rangePart.split('-');
    if (dashParts.length > 2) return { error: `范围语法错误：${piece}` };
    if (dashParts.length === 1) {
      const start = parseCronAtom(dashParts[0], min, max, names, wrapSevenToZero);
      if (start === null) return { error: `非法取值：${piece}` };
      if (slashParts.length === 2) {
        for (let v = start; v <= max; v += step) values.add(v);
      } else {
        values.add(start);
      }
      continue;
    }
    const start = parseCronAtom(dashParts[0], min, max, names, wrapSevenToZero);
    const rawEnd = dashParts[1].trim().toUpperCase();
    const end = wrapSevenToZero && rawEnd === '7'
      ? 7
      : parseCronAtom(dashParts[1], min, max, names, wrapSevenToZero);
    if (start === null || end === null || end < start) return { error: `非法范围：${piece}` };
    for (let v = start; v <= end; v += step) {
      values.add(wrapSevenToZero && v === 7 ? 0 : v);
    }
  }
  if (!values.size) return { error: `字段未命中任何值：${field}` };
  return { field: { values, sorted: [...values].sort((a, b) => a - b), restricted } };
}

export function parseCronExpression(expr: string): CronParseResult {
  const parts = expr.trim().split(/\s+/).filter(Boolean);
  if (parts.length !== 5) {
    return { ok: false, error: 'Cron 表达式必须包含 5 个字段（分 时 日 月 周）' };
  }
  const minute = parseCronField(parts[0], 0, 59);
  if (minute.error || !minute.field) return { ok: false, error: `分钟字段：${minute.error}` };
  const hour = parseCronField(parts[1], 0, 23);
  if (hour.error || !hour.field) return { ok: false, error: `小时字段：${hour.error}` };
  const dom = parseCronField(parts[2], 1, 31);
  if (dom.error || !dom.field) return { ok: false, error: `日期字段：${dom.error}` };
  const month = parseCronField(parts[3], 1, 12, MONTH_NAMES);
  if (month.error || !month.field) return { ok: false, error: `月份字段：${month.error}` };
  const dow = parseCronField(parts[4], 0, 6, DOW_NAMES, true);
  if (dow.error || !dow.field) return { ok: false, error: `星期字段：${dow.error}` };
  return {
    ok: true,
    rule: {
      minute: minute.field,
      hour: hour.field,
      dom: dom.field,
      month: month.field,
      dow: dow.field,
    },
  };
}

export function presetToCron(config: AutomationTriggerConfig): string | null {
  const preset = config.preset ?? 'daily';
  const minute = Math.min(59, Math.max(0, Math.floor(Number(config.minute) || 0)));
  const hour = Math.min(23, Math.max(0, Math.floor(Number(config.hour) || 0)));
  const dow = Math.min(6, Math.max(0, Math.floor(Number(config.dayOfWeek) || 0)));
  if (preset === 'hourly') return `${minute} * * * *`;
  if (preset === 'daily') return `${minute} ${hour} * * *`;
  if (preset === 'weekdays') return `${minute} ${hour} * * 1-5`;
  if (preset === 'weekly') return `${minute} ${hour} * * ${dow}`;
  return null;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();
function partsFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatterCache.get(timeZone);
  if (!formatter) {
    if (formatterCache.size >= 64) {
      const oldest = formatterCache.keys().next().value;
      if (oldest) formatterCache.delete(oldest);
    }
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    formatterCache.set(timeZone, formatter);
  }
  return formatter;
}

function wallPartsAt(ts: number, timeZone: string) {
  const parts = partsFormatter(timeZone).formatToParts(new Date(ts));
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  for (const part of parts) {
    if (part.type === 'year') year = Number(part.value);
    else if (part.type === 'month') month = Number(part.value);
    else if (part.type === 'day') day = Number(part.value);
    else if (part.type === 'hour') hour = Number(part.value) % 24;
    else if (part.type === 'minute') minute = Number(part.value);
  }
  return { year, month, day, hour, minute };
}

function offsetAt(ts: number, timeZone: string): number {
  const p = wallPartsAt(ts, timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0, 0) - ts;
}

function wallToInstant(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): number | null {
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const off1 = offsetAt(guess - 3_600_000, timeZone);
  const off2 = offsetAt(guess + 3_600_000, timeZone);
  const candidates = off1 === off2
    ? [guess - off1]
    : [guess - Math.max(off1, off2), guess - Math.min(off1, off2)];
  for (const candidate of candidates) {
    const check = wallPartsAt(candidate, timeZone);
    if (
      check.year === year &&
      check.month === month &&
      check.day === day &&
      check.hour === hour &&
      check.minute === minute
    ) {
      return candidate;
    }
  }
  return null;
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function dayMatches(rule: ParsedCronRule, year: number, month: number, day: number): boolean {
  const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  const domMatch = rule.dom.values.has(day);
  const dowMatch = rule.dow.values.has(dow);
  if (rule.dom.restricted && rule.dow.restricted) return domMatch || dowMatch;
  return domMatch && dowMatch;
}

export function nextCronOccurrence(rule: ParsedCronRule, timeZone: string, afterMs: number): number | null {
  const startMs = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
  const startWall = wallPartsAt(startMs, timeZone);
  const maxYear = startWall.year + 9;
  let year = startWall.year;
  let month = startWall.month;
  let day = startWall.day;
  let minHour = startWall.hour;
  let minMinute = startWall.minute;

  while (year <= maxYear) {
    if (!rule.month.values.has(month)) {
      const nextMonth = rule.month.sorted.find((m) => m > month);
      if (nextMonth !== undefined) {
        month = nextMonth;
      } else {
        year += 1;
        month = rule.month.sorted[0];
      }
      day = 1;
      minHour = 0;
      minMinute = 0;
      continue;
    }
    const maxDay = daysInMonth(year, month);
    if (day > maxDay) {
      month += 1;
      if (month > 12) {
        month = 1;
        year += 1;
      }
      day = 1;
      minHour = 0;
      minMinute = 0;
      continue;
    }
    if (!dayMatches(rule, year, month, day)) {
      day += 1;
      minHour = 0;
      minMinute = 0;
      continue;
    }
    for (const hour of rule.hour.sorted) {
      if (hour < minHour) continue;
      for (const minute of rule.minute.sorted) {
        if (hour === minHour && minute < minMinute) continue;
        const instant = wallToInstant(year, month, day, hour, minute, timeZone);
        if (instant !== null && instant >= startMs) return instant;
      }
    }
    day += 1;
    minHour = 0;
    minMinute = 0;
  }
  return null;
}

export function previewNextRuns(
  triggerType: AutomationTriggerType,
  triggerConfig: AutomationTriggerConfig,
  count = 3,
  nowMs = Date.now(),
): PreviewRunsResult {
  if (triggerType === 'webhook') return { valid: true, runs: [] };
  if (triggerType === 'once') {
    const runAt = Date.parse(triggerConfig.runAt ?? '');
    if (!Number.isFinite(runAt)) return { valid: false, error: '请选择有效的触发时间', runs: [] };
    if (runAt <= nowMs) return { valid: false, error: '一次性触发时间必须在未来', runs: [] };
    if (runAt > nowMs + 365 * 86_400_000) {
      return { valid: false, error: '一次性触发时间不能超过 365 天后', runs: [] };
    }
    return { valid: true, runs: [runAt] };
  }
  if (triggerType === 'interval' && triggerConfig.preset === 'every_n_minutes') {
    const mins = Number(triggerConfig.intervalMinutes);
    if (!Number.isInteger(mins) || mins < 5 || mins > 43200) {
      return { valid: false, error: '间隔分钟数必须在 5 到 43200（30 天）之间', runs: [] };
    }
    const stepMs = mins * 60_000;
    const base = Math.floor(nowMs / 60_000) * 60_000;
    const runs: number[] = [];
    for (let i = 1; i <= count; i += 1) runs.push(base + i * stepMs);
    return { valid: true, runs };
  }
  const timeZone = (triggerConfig.timezone || '').trim() || defaultTimeZone();
  if (!isValidTimeZone(timeZone)) return { valid: false, error: `无效时区：${timeZone}`, runs: [] };
  const cronExpr = triggerType === 'interval' ? presetToCron(triggerConfig) : (triggerConfig.cronExpr ?? '');
  if (!cronExpr) return { valid: false, error: '无效的定时预设', runs: [] };
  const parsed = parseCronExpression(cronExpr);
  if (!parsed.ok) return { valid: false, error: parsed.error, runs: [] };
  const runs: number[] = [];
  let cursor = nowMs;
  for (let i = 0; i < count; i += 1) {
    const next = nextCronOccurrence(parsed.rule, timeZone, cursor);
    if (next === null) break;
    runs.push(next);
    cursor = next;
  }
  if (!runs.length) return { valid: false, error: '该 Cron 表达式在未来 9 年内不会触发', runs: [] };
  return { valid: true, runs };
}

export function formatDateTime(value: string | number | null | undefined, timeZone = ''): string {
  const ms = typeof value === 'number' ? value : Date.parse(value ?? '');
  if (!Number.isFinite(ms)) return '—';
  const options: Intl.DateTimeFormatOptions = {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  };
  if (timeZone && isValidTimeZone(timeZone)) options.timeZone = timeZone;
  try {
    return new Intl.DateTimeFormat('zh-CN', options).format(new Date(ms));
  } catch {
    return new Date(ms).toLocaleString('zh-CN');
  }
}

export function formatRelativeTime(value: string | number | null | undefined, nowMs = Date.now()): string {
  const ms = typeof value === 'number' ? value : Date.parse(value ?? '');
  if (!Number.isFinite(ms)) return '';
  const diffSec = Math.round((nowMs - ms) / 1000);
  if (Math.abs(diffSec) < 45) return '刚刚';
  const diffMin = Math.round(diffSec / 60);
  if (Math.abs(diffMin) < 60) return diffMin > 0 ? `${diffMin} 分钟前` : `${-diffMin} 分钟后`;
  const diffHour = Math.round(diffMin / 60);
  if (Math.abs(diffHour) < 24) return diffHour > 0 ? `${diffHour} 小时前` : `${-diffHour} 小时后`;
  const diffDay = Math.round(diffHour / 24);
  if (Math.abs(diffDay) < 30) return diffDay > 0 ? `${diffDay} 天前` : `${-diffDay} 天后`;
  return formatDateTime(ms);
}

export function toDateTimeLocalValue(isoOrMs: string | number | null | undefined): string {
  const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs ?? '');
  if (!Number.isFinite(ms)) return '';
  const local = new Date(ms - new Date(ms).getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

export function describeTrigger(automation: Pick<AutomationRecord, 'triggerType' | 'triggerConfig'>): string {
  const { triggerType, triggerConfig = {} } = automation;
  const tz = triggerConfig.timezone ? ` · ${triggerConfig.timezone}` : '';
  if (triggerType === 'webhook') return 'Webhook 触发';
  if (triggerType === 'once') {
    return triggerConfig.runAt ? `一次性 · ${formatDateTime(triggerConfig.runAt)}` : '一次性';
  }
  if (triggerType === 'cron') {
    return `Cron: ${triggerConfig.cronExpr || '—'}${tz}`;
  }
  if (triggerType === 'interval') {
    const preset = triggerConfig.preset ?? 'daily';
    const hhmm = `${pad2(triggerConfig.hour)}:${pad2(triggerConfig.minute)}`;
    if (preset === 'every_n_minutes') return `每 ${triggerConfig.intervalMinutes ?? 30} 分钟`;
    if (preset === 'hourly') return `每小时 :${pad2(triggerConfig.minute)}${tz}`;
    if (preset === 'daily') return `每天 ${hhmm}${tz}`;
    if (preset === 'weekdays') return `工作日 ${hhmm}${tz}`;
    if (preset === 'weekly') {
      const dow = DAY_OF_WEEK_LABELS[Number(triggerConfig.dayOfWeek) || 0] ?? '周一';
      return `每${dow} ${hhmm}${tz}`;
    }
  }
  return TRIGGER_TYPE_LABELS[triggerType] ?? triggerType;
}

export function formatRunDuration(
  startedAt?: string | null,
  finishedAt?: string | null,
  durationMs?: number | null,
): string {
  let ms: number | null = typeof durationMs === 'number' && Number.isFinite(durationMs) ? durationMs : null;
  if (ms === null) {
    const start = Date.parse(startedAt ?? '');
    const end = Date.parse(finishedAt ?? '');
    if (Number.isFinite(start) && Number.isFinite(end) && end >= start) ms = end - start;
  }
  if (ms === null || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`;
  const mins = Math.floor(seconds / 60);
  const remSec = Math.round(seconds % 60);
  if (mins < 60) return remSec ? `${mins}m ${remSec}s` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMin = mins % 60;
  return remMin ? `${hours}h ${remMin}m` : `${hours}h`;
}

export function validateAutomationDraft(
  draft: AutomationCreateInput,
  project: AutomationProjectSummary,
): string | null {
  const name = draft.name.trim();
  if (!name || name.length > 80) return '名称必填，且不超过 80 个字符';
  const preview = previewNextRuns(draft.triggerType, draft.triggerConfig, 1);
  if (!preview.valid) return preview.error ?? '触发器配置无效';
  if (!draft.targetNodeId.trim()) return '请选择目标机器';
  if (draft.executionMode === 'new_task_folder' && !project.home) {
    return '该项目未配置主目录，无法使用「新任务目录」模式';
  }
  if (draft.executionMode !== 'new_task_folder' && !(draft.targetPath ?? '').trim()) {
    return '请选择目标工作目录';
  }
  if (!PROVIDER_ID_PATTERN.test(draft.provider.trim())) return '请选择有效的 Agent Provider';
  if (!draft.promptTemplate.trim()) return '请填写 Prompt 模板';
  if (draft.promptTemplate.length > 32_000) return 'Prompt 模板不能超过 32,000 字符';
  const timeout = Number(draft.precheckTimeoutSeconds ?? 60);
  if (!Number.isInteger(timeout) || timeout < 5 || timeout > 120) {
    return '预检超时必须在 5 到 120 秒之间';
  }
  const grace = Number(draft.missedRunGraceMinutes ?? 15);
  if (!Number.isInteger(grace) || grace < 0 || grace > 1440) {
    return '错失补跑宽限分钟数必须在 0 到 1440 之间';
  }
  return null;
}

export function computeAutomationsSummary(
  automations: readonly AutomationRecord[],
): ProjectAutomationsSummary {
  let enabledCount = 0;
  let failedCount = 0;
  for (const item of automations) {
    if (item.enabled) enabledCount += 1;
    if (item.lastRun?.status === 'failed') failedCount += 1;
  }
  return { enabledCount, failedCount };
}

export function buildWebhookCurlExample(webhookUrl: string, secret = '<YOUR_WEBHOOK_SECRET>'): string {
  const url = webhookUrl || 'https://<portal>/api/v1/automations/<id>/webhook';
  return [
    `SECRET="${secret}"`,
    'TS="$(date +%s)"',
    'BODY=\'{"event":"deploy","ref":"main"}\'',
    'SIG="sha256=$(printf \'%s.%s\' "$TS" "$BODY" | openssl dgst -sha256 -hmac "$SECRET" -hex | awk \'{print $NF}\')"',
    `curl -X POST "${url}" \\`,
    '  -H "Content-Type: application/json" \\',
    '  -H "X-Codey-Timestamp: $TS" \\',
    '  -H "X-Codey-Delivery: evt-$TS" \\',
    '  -H "X-Codey-Signature-256: $SIG" \\',
    '  -d "$BODY"',
  ].join('\n');
}

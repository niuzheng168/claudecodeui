import type { AdoQueryRelation, AdoWorkItemLike } from '@/modules/workbench-shell/model';
import { pullRequestKey } from '@/modules/workbench-shell/panels/project/projectPullRequests';
import type { ProjectPullRequest } from '@/modules/workbench-shell/panels/project/projectPullRequests';
import { startsCopilotNatively } from '@/shared/utils';

/**
 * A project's received work items (`/api/workbench/projects/<id>/ado/intake`)
 * and its saved queries, with the rules for what each item offers. The Portal
 * refuses an action the item's status does not allow, so `intakeActions`
 * follows its table.
 */

export type AdoDirectoryRef = { nodeId: string; path: string };

export type AdoAgentChoice = { provider?: string; model?: string | null; effort?: string | null };

export type AdoDiagnosisSession = AdoAgentChoice & {
  nodeId: string;
  sessionId: string;
  path: string;
  /** The project directory its worktree was made from. */
  directory?: string;
  branch?: string | null;
};

type AdoFindings = {
  verdict?: string;
  confidence?: string;
  summary?: string;
  rootCause?: string;
  plan?: string[];
  text?: string;
};

export type AdoIntakeItem = {
  id: number | string;
  url: string;
  title: string;
  type?: string;
  state?: string;
  createdBy?: string;
  areaPath?: string;
  status: string;
  receivedBy?: string;
  sourceLinkId?: string | null;
  triage?: {
    verdict?: string;
    confidence?: string;
    reason?: string;
    directory?: AdoDirectoryRef | null;
    alternatives?: AdoDirectoryRef[];
    worktree?: boolean;
    goal?: string;
    acceptance?: string[];
    question?: string;
    project?: { id?: string; name?: string; tag?: string } | null;
    duplicateOf?: string | number | null;
  } | null;
  diagnosis?: (AdoFindings & { risk?: string; question?: string; latest?: string }) | null;
  diagnosisSession?: AdoDiagnosisSession | null;
  diagnosisPlace?: AdoDirectoryRef | null;
  diagnosisOptions?: AdoAgentChoice | null;
  crossCheck?: (AdoAgentChoice & {
    nodeId?: string;
    sessionId?: string | null;
    result?: (AdoFindings & { agrees?: boolean; error?: string }) | null;
  }) | null;
  session?: { nodeId: string; sessionId: string; path?: string; branch?: string | null } | null;
  directory?: AdoDirectoryRef | null;
  /** What an unconfirmed start was: a new session, or a turn executing the diagnosis. */
  startKind?: 'start' | 'execute' | null;
  pullRequests?: ProjectPullRequest[] | null;
  note?: string | null;
  error?: string | null;
  updatedAt?: string;
};

export type AdoLinkEntry = {
  id: string;
  name: string;
  url: string;
  /** Null when run by hand; absent from a Portal that cannot run it by itself. */
  auto?: { polledAt?: string | null; error?: string | null } | null;
};

export type AdoQueryColumn = { referenceName: string; name: string };

export type AdoQueryItem = AdoWorkItemLike & {
  url: string;
  title?: string;
  type?: string;
  state?: string;
  assignedTo?: string;
  values?: Record<string, string>;
};

export type AdoRunResult = {
  title?: string;
  queryType?: string;
  fetchedAt?: string;
  truncated?: boolean;
  missingIds?: Array<string | number>;
  columns?: AdoQueryColumn[];
  items: AdoQueryItem[];
  relations?: Array<AdoQueryRelation & { rel?: string }>;
};

export type AdoIntakeSettings = {
  autoDiagnose: boolean;
  maxDiagnoses: number;
  provider: string;
  model: string;
  effort: string;
  permission: string;
  autoExecute: boolean;
  crossCheck: { provider: string; model: string; effort: string } | null;
};

/** The Portal's defaults for a project that has not saved its own. */
export const DEFAULT_INTAKE_SETTINGS: AdoIntakeSettings = Object.freeze({
  autoDiagnose: true,
  maxDiagnoses: 2,
  provider: 'codex',
  model: 'gpt-6.3-astra',
  effort: 'xhigh',
  permission: 'bypassPermissions',
  autoExecute: false,
  crossCheck: null,
});

export const INTAKE_STATUS_LABELS: Readonly<Record<string, string>> = Object.freeze({
  triage: '等待分诊',
  triaging: '分诊中',
  proposed: '待你决定',
  triage_failed: '分诊失败',
  asked: '已追问',
  diagnose_queued: '排队诊断',
  diagnosing: '诊断中',
  cross_checking: '交叉验证中',
  diagnosed: '已诊断',
  diagnose_failed: '诊断失败',
  starting: '开工中',
  started: '进行中',
  done: '已完成',
  rejected: '已退回',
  forwarded: '已转派',
  duplicate: '已标为重复',
  ignored: '已忽略',
  gone: '已关闭或移出',
});

export const TRIAGE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  actionable: '可开工',
  needs_info: '信息不足',
  other_project: '像是别的项目',
  not_ours: '不属于这里',
  duplicate: '重复',
});

export const DIAGNOSIS_LABELS: Readonly<Record<string, string>> = Object.freeze({
  fix: '可以修',
  not_ours: '不属于这里',
  needs_info: '信息不足',
  duplicate: '重复',
  no_action: '无需处理',
});

export const CONFIDENCE_LABELS: Readonly<Record<string, string>> = Object.freeze({ high: '高', medium: '中', low: '低' });

export const PERMISSION_LABELS: Readonly<Record<string, string>> = Object.freeze({
  default: '每步确认',
  auto: '自动判断',
  acceptEdits: '自动改文件，命令需确认',
  bypassPermissions: '完全访问',
  plan: '先出方案（只读）',
});

export const AGENT_LABELS: Readonly<Record<string, string>> = Object.freeze({
  claude: 'Claude',
  codex: 'Codex',
  antigravity: 'Google Antigravity',
  copilot: 'GitHub Copilot',
});

const PENDING = new Set([
  'triage',
  'triaging',
  'proposed',
  'triage_failed',
  'asked',
  'diagnose_queued',
  'diagnosing',
  'cross_checking',
  'diagnosed',
  'diagnose_failed',
  'starting',
]);

/** Receiving one of these again takes it in afresh. */
const DECIDED = new Set(['done', 'rejected', 'forwarded', 'duplicate', 'ignored', 'gone']);

/** Matches the Portal: a start unanswered this long may be retried with the same start ID. */
const STALE_START_MS = 5 * 60_000;
/** The Portal takes this many of a query's items at a time. */
export const MAX_RECEIVE = 200;

export type IntakeGroup = 'pending' | 'started' | 'decided';

/** Whether an item waits on the user or Codey, is under way, or is decided. */
export function intakeGroup(status: string): IntakeGroup {
  if (status === 'started') return 'started';
  return PENDING.has(status) ? 'pending' : 'decided';
}

export function isDecided(status: string): boolean {
  return DECIDED.has(status);
}

export type IntakeActionId =
  | 'open-session'
  | 'start'
  | 'execute'
  | 'diagnose'
  | 'triage'
  | 'ask'
  | 'forward'
  | 'duplicate'
  | 'reject'
  | 'ignore'
  | 'done'
  | 'remove';

export type IntakeAction = {
  action: IntakeActionId;
  label: string;
  primary?: boolean;
  /** Ends the item's stay in the intake: last in the menu, set apart. */
  ends?: boolean;
  target?: { nodeId: string; sessionId: string };
};

const START: IntakeAction = { action: 'start', label: '直接开工…' };
const ELSEWHERE: IntakeAction = { action: 'start', label: '新会话执行…' };
const EXECUTE: IntakeAction = { action: 'execute', label: '在原会话执行…' };
const ASK: IntakeAction = { action: 'ask', label: '追问…' };
const FORWARD: IntakeAction = { action: 'forward', label: '转派…' };
const DUPLICATE: IntakeAction = { action: 'duplicate', label: '标为重复…' };
const TRIAGE: IntakeAction = { action: 'triage', label: '重新分诊' };
const DONE: IntakeAction = { action: 'done', label: '完成…', ends: true };
const REJECT: IntakeAction = { action: 'reject', label: '退回…', ends: true };
const IGNORE: IntakeAction = { action: 'ignore', label: '忽略…', ends: true };

/**
 * What a received item's card offers: a few buttons, the first the main one
 * when `primary`, and the rest under ⋯.
 */
export function intakeActions(item: AdoIntakeItem, now = Date.now()): { shown: IntakeAction[]; more: IntakeAction[] } {
  const session = item.diagnosisSession;
  const open = (target: { nodeId: string; sessionId: string }): IntakeAction => ({
    action: 'open-session',
    label: '打开会话',
    target: { nodeId: target.nodeId, sessionId: target.sessionId },
  });
  const split = (shown: IntakeAction[], rest: Array<IntakeAction | null>) => ({
    shown,
    more: rest.filter((entry): entry is IntakeAction => entry !== null && !shown.some((button) => button.action === entry.action)),
  });
  switch (item.status) {
    case 'proposed':
    case 'triage_failed':
    case 'asked':
    case 'diagnose_failed': {
      const again = session || item.status === 'diagnose_failed';
      const diagnose: IntakeAction = {
        action: 'diagnose',
        label: again ? '重新诊断' : item.triage?.directory ? '诊断' : '诊断…',
      };
      // The triage's own suggestion leads when it sends the item away; diagnosing comes first otherwise.
      const suggested = { other_project: FORWARD, not_ours: REJECT, duplicate: DUPLICATE }[item.triage?.verdict ?? ''];
      return split(
        [{ ...(suggested ?? diagnose), primary: true }, suggested ? diagnose : START, ...(session ? [open(session)] : [])],
        [suggested ? START : null, ASK, TRIAGE, FORWARD, DUPLICATE, REJECT, IGNORE],
      );
    }
    case 'diagnosed': {
      // A diagnosis with nothing to fix here leads with turning the item away; one that can fix it, with executing.
      const [lead, next] = {
        not_ours: [REJECT, IGNORE],
        no_action: [DONE, IGNORE],
        duplicate: [DUPLICATE, IGNORE],
        needs_info: [ASK, REJECT],
      }[item.diagnosis?.verdict ?? ''] ?? [EXECUTE, ELSEWHERE];
      return split(
        [{ ...lead, primary: true }, next, ...(session ? [open(session)] : [])],
        [EXECUTE, ELSEWHERE, { action: 'diagnose', label: '重新诊断' }, ASK, FORWARD, DUPLICATE, DONE, REJECT, IGNORE],
      );
    }
    // A cross-check decides whether it executes by itself; its own session opens from the card.
    case 'diagnosing':
    case 'cross_checking':
      return { shown: session ? [open(session)] : [], more: [] };
    case 'triage':
    case 'diagnose_queued':
      return { shown: [START], more: [FORWARD, REJECT, IGNORE] };
    case 'starting':
      if (!(Date.parse(item.updatedAt ?? '') < now - STALE_START_MS)) return { shown: [], more: [] };
      return {
        shown: [item.startKind === 'execute' ? { action: 'execute', label: '重试执行…' } : { action: 'start', label: '重试开工…' }],
        more: [],
      };
    case 'started':
      return { shown: [...(item.session ? [open(item.session)] : []), DONE, REJECT], more: [] };
    default:
      // Being triaged, or a status this page does not know.
      if (!isDecided(item.status)) return { shown: [], more: [] };
      return {
        shown: [
          ...(item.status === 'ignored' || item.status === 'gone' ? [TRIAGE] : []),
          { action: 'remove', label: '移除' },
        ],
        more: [],
      };
  }
}

/** How soon to look at the items again: triage and starts take seconds, a diagnosis minutes; null when nothing is under way. */
export function intakePollDelay(items: readonly AdoIntakeItem[]): number | null {
  const some = (...statuses: string[]) => items.some((item) => statuses.includes(item.status));
  if (some('triage', 'triaging', 'starting')) return 10_000;
  return some('diagnose_queued', 'diagnosing', 'cross_checking') ? 30_000 : null;
}

export function agentSummary(choice: AdoAgentChoice): string {
  const provider = choice.provider ?? '';
  return [AGENT_LABELS[provider] ?? provider, choice.model || '机器默认模型', choice.effort].filter(Boolean).join(' · ');
}

export function settingsSummary(settings: AdoIntakeSettings): string {
  const execute = !settings.autoExecute
    ? ''
    : settings.crossCheck
      ? ` · 置信度高且 ${agentSummary(settings.crossCheck)} 交叉验证也是高时自动执行`
      : ' · 置信度高时自动执行';
  const permission = settings.permission ? (PERMISSION_LABELS[settings.permission] ?? settings.permission) : '机器默认权限';
  return `${settings.autoDiagnose ? '自动' : '手动'} · 同时最多 ${settings.maxDiagnoses} 个 · ${agentSummary(settings)} · ${permission}${execute}`;
}

const checkedAt = (pr: ProjectPullRequest) => (pr.status ? Date.parse(pr.status.checkedAt ?? '') || 0 : -Infinity);
const isLinkedOnly = (pr: ProjectPullRequest) =>
  pr.source === 'linked' || Boolean(pr.sessions?.length && pr.sessions.every((session) => session.role === 'linked'));

/** The PRs stored on an item together with those its sessions created in the project's live list, the newest status winning. */
export function itemPullRequests(
  item: AdoIntakeItem,
  live: readonly ProjectPullRequest[] = [],
): ProjectPullRequest[] {
  const byKey = new Map<string, ProjectPullRequest>();
  for (const pr of item.pullRequests ?? []) {
    if (pr?.url && !isLinkedOnly(pr)) byKey.set(pullRequestKey(pr.url), pr);
  }
  const own = new Set(
    [item.session, item.diagnosisSession].filter(Boolean).map((session) => `${session!.nodeId}\n${session!.sessionId}`),
  );
  for (const pr of live) {
    const created = pr.sessions?.some(
      (session) => session.role === 'created' && own.has(`${session.nodeId}\n${session.sessionId}`),
    );
    if (!pr.url || !created) continue;
    const key = pullRequestKey(pr.url);
    const stored = byKey.get(key);
    if (!stored) {
      byKey.set(key, pr);
      continue;
    }
    const [newer, older] = checkedAt(pr) >= checkedAt(stored) ? [pr, stored] : [stored, pr];
    byKey.set(key, {
      ...older,
      ...newer,
      drives: pr.drives?.length ? pr.drives : stored.drives,
      autoDrive: pr.autoDrive ?? stored.autoDrive,
    });
  }
  return [...byKey.values()];
}

// ─── What a machine offers a new turn ───────────────────────────────────────

export type StartModel = { value: string; label: string; efforts?: string[]; defaultEffort?: string | null };

export type StartAgent = {
  models: StartModel[];
  defaultModel?: string | null;
  permissionModes: string[];
  defaultPermissionMode?: string | null;
};

/** `GET …/ado/intake/start-options?nodeId=`: whether work can start on a machine, and its agents' choices. */
export type StartOptions = {
  machine: string;
  startable: boolean;
  /** Whether it starts work in a task folder. */
  tasks?: boolean;
  error?: string;
  agents: Record<string, StartAgent> | null;
};

/** The agents a dialog offers: GitHub Copilot only on a machine that runs it itself, or while it is the choice already made. */
export function agentChoices(agents: Record<string, StartAgent> | null | undefined, chosen: string): SelectOption[] {
  return Object.entries(AGENT_LABELS).filter(([id]) => id !== 'copilot' || id === chosen || startsCopilotNatively(agents?.copilot));
}

/** Why a machine that starts sessions cannot start this agent, if so: one from before the native harness has Copilot at most through a generic bridge. */
export function agentProblem(options: StartOptions | null, provider: string): string {
  return options?.startable && provider === 'copilot' && !startsCopilotNatively(options.agents?.copilot)
    ? `${options.machine} 的 Codey 版本还不支持 GitHub Copilot，请先更新这台机器，或选别的 Agent。`
    : '';
}

/** The effort a dialog picks for a model that offers it (xhigh for Claude, Codex and Copilot, extra_high for Antigravity), else the model's default. */
export function preferredEffort(efforts: readonly string[] = []): string {
  if (efforts.includes('xhigh')) return 'xhigh';
  return efforts.includes('extra_high') ? 'extra_high' : '';
}

export type SelectOption = readonly [value: string, label: string];

/** A saved choice stays on offer even when the machine does not list it. */
export function withSaved(options: readonly SelectOption[], saved: string): readonly SelectOption[] {
  return !saved || options.some(([value]) => value === saved) ? options : [...options, [saved, saved]];
}

export function modelOptions(agent: StartAgent | null, defaultLabel?: string): SelectOption[] {
  const machineDefault = `机器默认${agent?.defaultModel ? `（${agent.defaultModel}）` : ''}`;
  return [['', defaultLabel ?? machineDefault], ...(agent?.models ?? []).map((model): SelectOption => [model.value, model.label || model.value])];
}

export function effortOptions(model: StartModel | undefined, defaultLabel?: string): SelectOption[] {
  const modelDefault = `模型默认${model?.defaultEffort ? `（${model.defaultEffort}）` : ''}`;
  return [['', defaultLabel ?? modelDefault], ...(model?.efforts ?? []).map((effort): SelectOption => [effort, effort])];
}

export function permissionOptions(agent: StartAgent | null, defaultLabel?: string): SelectOption[] {
  const mode = agent?.defaultPermissionMode;
  const machineDefault = `机器默认${mode ? `（${PERMISSION_LABELS[mode] ?? mode}）` : ''}`;
  return [
    ['', defaultLabel ?? machineDefault],
    ...(agent?.permissionModes ?? []).map((value): SelectOption => [value, PERMISSION_LABELS[value] ?? value]),
  ];
}

/** The body fields of what was chosen; an empty choice leaves the default to the Portal. */
export function chosenFields(fields: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value));
}

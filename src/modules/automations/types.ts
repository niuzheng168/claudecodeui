/**
 * Structural TypeScript contracts for the reusable Project Automations React module.
 *
 * Intentionally has ZERO import dependency on `workbench-shell` or `shared/types.ts`
 * so Track 1's Unified Shell can import `{ ProjectAutomationsPanel }` cleanly from
 * `@/modules/automations` without circular or cross-track coupling.
 */

export type AutomationTriggerType = 'once' | 'cron' | 'interval' | 'webhook';

export type IntervalPreset = 'hourly' | 'daily' | 'weekdays' | 'weekly' | 'every_n_minutes';

export type AutomationTriggerConfig = {
  runAt?: string;
  cronExpr?: string;
  timezone?: string;
  preset?: IntervalPreset;
  minute?: number;
  hour?: number;
  dayOfWeek?: number;
  intervalMinutes?: number;
};

export type AutomationExecutionMode = 'reuse_session' | 'new_worktree' | 'new_task_folder';

export type AutomationRunStatus =
  | 'queued'
  | 'precheck_running'
  | 'skipped_precheck'
  | 'running'
  | 'succeeded'
  | 'failed';

export type AutomationTriggerSource = 'scheduled' | 'manual' | 'webhook';

export type AutomationRunRecord = {
  id: string;
  automationId: string;
  projectId?: string;
  triggerSource: AutomationTriggerSource;
  scheduledFor?: string | null;
  status: AutomationRunStatus;
  skipPrecheck?: boolean;
  startedAt?: string | null;
  finishedAt?: string | null;
  precheckExitCode?: number | null;
  precheckTimedOut?: boolean;
  precheckDurationMs?: number | null;
  precheckOutput?: string | null;
  nodeId: string;
  sessionId?: string | null;
  worktreePath?: string | null;
  taskFolderPath?: string | null;
  branch?: string | null;
  error?: string | null;
  summary?: string | null;
  createdAt: string;
  updatedAt?: string;
};

export type AutomationRecord = {
  id: string;
  projectId: string;
  name: string;
  description?: string;
  enabled: boolean;
  triggerType: AutomationTriggerType;
  triggerConfig: AutomationTriggerConfig;
  missedRunGraceMinutes?: number;
  nextRunAt?: string | null;
  lastRunAt?: string | null;
  precheckCommand?: string | null;
  precheckTimeoutSeconds?: number;
  executionMode: AutomationExecutionMode;
  targetNodeId: string;
  targetPath?: string | null;
  reuseSessionId?: string | null;
  branchPrefix?: string | null;
  /** Open string provider ID (built-in or ACP dialect, e.g. 'claude', 'codex', 'gemini', 'acp-*'). */
  provider: string;
  model?: string | null;
  effort?: string | null;
  permissionMode?: string | null;
  promptTemplate: string;
  webhookUrl?: string | null;
  webhookSecretPrefix?: string | null;
  activeRunId?: string | null;
  lastRun?: AutomationRunRecord | null;
  createdAt?: string;
  updatedAt?: string;
};

export type AutomationCreateInput = {
  name: string;
  description?: string;
  enabled?: boolean;
  triggerType: AutomationTriggerType;
  triggerConfig: AutomationTriggerConfig;
  missedRunGraceMinutes?: number;
  precheckCommand?: string | null;
  precheckTimeoutSeconds?: number;
  executionMode: AutomationExecutionMode;
  targetNodeId: string;
  targetPath?: string | null;
  reuseSessionId?: string | null;
  branchPrefix?: string | null;
  provider: string;
  model?: string | null;
  effort?: string | null;
  permissionMode?: string | null;
  promptTemplate: string;
};

export type AutomationUpdateInput = Partial<AutomationCreateInput>;

export type PrecheckTestInput = {
  command: string;
  timeoutSeconds?: number;
  targetNodeId: string;
  targetPath?: string | null;
  executionMode: AutomationExecutionMode;
};

export type PrecheckTestResult = {
  passed: boolean;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
  error?: string | null;
  resolvedCwd?: string | null;
};

export type RotateWebhookSecretResult = {
  webhookSecret: string;
  webhookSecretPrefix?: string | null;
  previousExpiresAt?: string | null;
};

export type StartAgentModelOption = {
  value: string;
  label: string;
  description?: string;
  efforts?: readonly string[];
  defaultEffort?: string | null;
};

export type StartAgentOptions = {
  available: boolean;
  models: readonly StartAgentModelOption[];
  defaultModel: string | null;
  permissionModes: readonly string[];
  defaultPermissionMode: string | null;
};

export type StartOptions =
  | Record<string, StartAgentOptions>
  | {
      agents?: Record<string, StartAgentOptions> | null;
      startable?: boolean;
      error?: string | null;
      machine?: string | null;
      tasks?: boolean;
    };

export type AutomationProjectDirectory = {
  nodeId: string;
  path: string;
};

export type AutomationProjectSummary = {
  id: string;
  name: string;
  description?: string | null;
  /** Where work may run; for a main folder holding repositories, each repository rather than the folder. */
  directories: readonly AutomationProjectDirectory[];
  /** The machine a new automation starts from: one with the project's main folder. */
  homeNodeId?: string | null;
  home?: string | null;
  repos?: readonly { name: string; url?: string }[] | null;
  branchPrefix?: string | null;
};

export type AutomationMachineSummary =
  | {
      id: string;
      nodeId?: string;
      name?: string | null;
      online?: boolean | null;
      status?: string | null;
      features?: readonly string[] | null;
    }
  | {
      nodeId: string;
      id?: string;
      name?: string | null;
      online?: boolean | null;
      status?: string | null;
      features?: readonly string[] | null;
    };

export type PortalAutomationsApi = {
  list: (projectId: string) => Promise<{ automations: AutomationRecord[] }>;
  get?: (projectId: string, automationId: string) => Promise<{ automation: AutomationRecord }>;
  create: (
    projectId: string,
    payload: AutomationCreateInput,
  ) => Promise<{ automation: AutomationRecord; webhookSecret?: string | null }>;
  update: (
    projectId: string,
    automationId: string,
    payload: AutomationUpdateInput,
  ) => Promise<{ automation: AutomationRecord; webhookSecret?: string | null }>;
  delete?: (projectId: string, automationId: string) => Promise<unknown>;
  remove?: (projectId: string, automationId: string) => Promise<unknown>;
  runNow: (
    projectId: string,
    automationId: string,
    options?: { skipPrecheck?: boolean },
  ) => Promise<{ run: AutomationRunRecord }>;
  precheckTest?: (
    projectId: string,
    automationId: string,
    payload: PrecheckTestInput,
  ) => Promise<PrecheckTestResult | { result: PrecheckTestResult }>;
  testPrecheck?: (
    projectId: string,
    automationId: string,
    payload: PrecheckTestInput,
  ) => Promise<PrecheckTestResult | { result: PrecheckTestResult }>;
  listRuns: (
    projectId: string,
    automationId: string,
    options?: { limit?: number; before?: string },
  ) => Promise<{ runs: AutomationRunRecord[]; nextBefore?: string | null }>;
  getRun?: (
    projectId: string,
    automationId: string,
    runId: string,
  ) => Promise<{ run: AutomationRunRecord }>;
  rotateWebhookSecret: (
    projectId: string,
    automationId: string,
    options?: { graceHours?: number },
  ) => Promise<RotateWebhookSecretResult>;
};

export type PortalAutomationsHost = {
  automations: PortalAutomationsApi;
};

export type ProjectAutomationsSummary = {
  enabledCount: number;
  failedCount: number;
};

export type ProjectAutomationsPanelProps = {
  project: AutomationProjectSummary;
  machines: readonly AutomationMachineSummary[];
  portalApi: PortalAutomationsHost;
  fetchStartOptions?: (nodeId: string) => Promise<StartOptions | null>;
  onOpenSession: (nodeId: string, sessionId: string) => void;
  onNotify: (message: string, tone?: 'info' | 'success' | 'error') => void;
  onSummaryChange?: (summary: ProjectAutomationsSummary) => void;
};

import type {
  AutomationCreateInput,
  AutomationMachineSummary,
  AutomationProjectSummary,
  AutomationRecord,
  AutomationRunRecord,
  AutomationRunStatus,
  AutomationTriggerConfig,
  AutomationTriggerSource,
  AutomationTriggerType,
  AutomationUpdateInput,
  PortalAutomationsHost,
  PrecheckTestInput,
  PrecheckTestResult,
  StartOptions,
} from '@/modules/automations';
import type {
  AutomationCreatePayload,
  AutomationPrecheckTestResult,
  AutomationTriggerType as PortalTriggerType,
  AutomationUpdatePayload,
  PortalApiClient,
  ProjectAutomation,
  ProjectAutomationRun,
} from '@/modules/workbench-shell/api/portalApi';
import { homeDirectories, isRepoHome, workDirectories } from '@/modules/workbench-shell/model';
import type { WorkbenchMachineSummary, WorkbenchProject } from '@/modules/workbench-shell/store';
import type { NodeTransportRegistry } from '@/shared/transport';

const PRECHECK_TIMEOUT_MS = 130_000;

function toUiTriggerType(triggerType: string): AutomationTriggerType {
  if (triggerType === 'schedule' || triggerType === 'cron') return 'cron';
  if (triggerType === 'interval' || triggerType === 'once' || triggerType === 'webhook') {
    return triggerType;
  }
  return 'interval';
}

function toPortalTriggerType(triggerType: AutomationTriggerType): PortalTriggerType {
  return triggerType;
}

function toUiRunStatus(status: string): AutomationRunStatus {
  switch (status) {
    case 'queued':
    case 'precheck_running':
    case 'skipped_precheck':
    case 'running':
    case 'succeeded':
    case 'failed':
      return status;
    case 'dispatched':
      return 'running';
    case 'timed_out':
      return 'failed';
    default:
      return 'running';
  }
}

function toUiTriggerSource(source: unknown): AutomationTriggerSource {
  if (source === 'manual' || source === 'webhook' || source === 'scheduled') {
    return source;
  }
  return 'scheduled';
}

export function adaptPortalAutomationRun(run: ProjectAutomationRun): AutomationRunRecord {
  const rawNodeId =
    typeof run.targetNodeId === 'string' && run.targetNodeId
      ? run.targetNodeId
      : typeof run.nodeId === 'string'
        ? run.nodeId
        : '';
  return {
    id: run.id,
    automationId: run.automationId,
    projectId: run.projectId,
    triggerSource: toUiTriggerSource(run.triggerSource),
    scheduledFor: run.scheduledFor ?? null,
    status: toUiRunStatus(run.status),
    skipPrecheck: typeof run.skipPrecheck === 'boolean' ? run.skipPrecheck : undefined,
    startedAt: run.startedAt ?? null,
    finishedAt: run.finishedAt ?? null,
    precheckExitCode: run.precheckExitCode ?? null,
    precheckTimedOut: typeof run.precheckTimedOut === 'boolean' ? run.precheckTimedOut : undefined,
    precheckDurationMs: run.precheckDurationMs ?? null,
    precheckOutput: run.precheckOutput ?? null,
    nodeId: rawNodeId,
    sessionId: run.sessionId ?? null,
    worktreePath: run.worktreePath ?? null,
    taskFolderPath: run.taskFolderPath ?? null,
    branch: typeof run.branch === 'string' ? run.branch : null,
    error: run.error ?? null,
    summary: run.summary ?? null,
    createdAt: run.createdAt,
    updatedAt: typeof run.updatedAt === 'string' ? run.updatedAt : undefined,
  };
}

export function adaptPortalAutomation(automation: ProjectAutomation): AutomationRecord {
  const activeRunId =
    typeof automation.activeRunId === 'string'
      ? automation.activeRunId
      : automation.activeRun?.id ?? null;
  return {
    id: automation.id,
    projectId: automation.projectId,
    name: automation.name,
    description: typeof automation.description === 'string' ? automation.description : undefined,
    enabled: Boolean(automation.enabled),
    triggerType: toUiTriggerType(automation.triggerType),
    triggerConfig: (automation.triggerConfig ?? {}) as AutomationTriggerConfig,
    missedRunGraceMinutes: automation.missedRunGraceMinutes,
    nextRunAt: automation.nextRunAt ?? null,
    lastRunAt: automation.lastRunAt ?? null,
    precheckCommand: automation.precheckCommand ?? null,
    precheckTimeoutSeconds: automation.precheckTimeoutSeconds ?? undefined,
    executionMode: automation.executionMode,
    targetNodeId: automation.targetNodeId,
    targetPath: automation.targetPath ?? null,
    reuseSessionId: automation.reuseSessionId ?? null,
    branchPrefix: automation.branchPrefix ?? null,
    provider: automation.provider || 'claude',
    model: automation.model ?? null,
    effort: automation.effort ?? null,
    permissionMode: automation.permissionMode ?? null,
    promptTemplate: automation.promptTemplate,
    webhookUrl: automation.webhookUrl ?? null,
    webhookSecretPrefix: automation.webhookSecretPrefix ?? null,
    activeRunId,
    lastRun: automation.lastRun ? adaptPortalAutomationRun(automation.lastRun) : null,
    createdAt: automation.createdAt,
    updatedAt: automation.updatedAt,
  };
}

function adaptCreatePayload(payload: AutomationCreateInput): AutomationCreatePayload {
  return {
    ...payload,
    triggerType: toPortalTriggerType(payload.triggerType),
    triggerConfig: { ...payload.triggerConfig },
  };
}

function adaptUpdatePayload(payload: AutomationUpdateInput): AutomationUpdatePayload {
  const next: AutomationUpdatePayload = {
    ...payload,
    ...(payload.triggerType ? { triggerType: toPortalTriggerType(payload.triggerType) } : {}),
    ...(payload.triggerConfig ? { triggerConfig: { ...payload.triggerConfig } } : {}),
  };
  return next;
}

function adaptPrecheckResult(
  raw: AutomationPrecheckTestResult | { result: AutomationPrecheckTestResult },
): PrecheckTestResult {
  const record = (
    'result' in raw && raw.result && typeof raw.result === 'object' ? raw.result : raw
  ) as AutomationPrecheckTestResult & {
    passed?: boolean;
    stdoutTruncated?: boolean;
    stderrTruncated?: boolean;
    error?: string | null;
    resolvedCwd?: string | null;
  };
  const timedOut = Boolean(record.timedOut);
  const exitCode = typeof record.exitCode === 'number' ? record.exitCode : null;
  const passed = typeof record.passed === 'boolean' ? record.passed : !timedOut && exitCode === 0;
  return {
    passed,
    exitCode,
    timedOut,
    durationMs: typeof record.durationMs === 'number' ? record.durationMs : 0,
    stdout: typeof record.stdout === 'string' ? record.stdout : typeof record.output === 'string' ? record.output : '',
    stderr: typeof record.stderr === 'string' ? record.stderr : '',
    stdoutTruncated: Boolean(record.stdoutTruncated ?? record.truncated),
    stderrTruncated: Boolean(record.stderrTruncated),
    error: record.error ?? null,
    resolvedCwd: record.resolvedCwd ?? null,
  };
}

/**
 * Adapts `PortalApiClient` to the structural `PortalAutomationsHost` contract expected by
 * Track 4's `<ProjectAutomationsPanel />` from `@/modules/automations`.
 */
export function adaptPortalAutomationsHost(portalApi: PortalApiClient): PortalAutomationsHost {
  const raw = portalApi.automations;
  // The command itself may take two minutes.
  const testPrecheck = async (projectId: string, automationId: string, payload: PrecheckTestInput) =>
    adaptPrecheckResult(
      await portalApi.request<AutomationPrecheckTestResult | { result: AutomationPrecheckTestResult }>(
        `/api/workbench/projects/${encodeURIComponent(projectId)}/automations/${encodeURIComponent(automationId)}/precheck-test`,
        { method: 'POST', body: payload, timeoutMs: PRECHECK_TIMEOUT_MS },
      ),
    );
  return {
    automations: {
      list: async (projectId: string) => {
        const res = await raw.list(projectId);
        return {
          automations: (res.automations ?? []).map(adaptPortalAutomation),
        };
      },
      get: async (projectId: string, automationId: string) => {
        const res = await raw.get(projectId, automationId);
        return { automation: adaptPortalAutomation(res.automation) };
      },
      create: async (projectId: string, payload: AutomationCreateInput) => {
        const res = await raw.create(projectId, adaptCreatePayload(payload));
        return {
          automation: adaptPortalAutomation(res.automation),
          webhookSecret: res.webhookSecret ?? null,
        };
      },
      update: async (projectId: string, automationId: string, payload: AutomationUpdateInput) => {
        const res = await raw.update(projectId, automationId, adaptUpdatePayload(payload));
        return { automation: adaptPortalAutomation(res.automation), webhookSecret: res.webhookSecret ?? null };
      },
      delete: async (projectId: string, automationId: string) => raw.delete(projectId, automationId),
      remove: async (projectId: string, automationId: string) =>
        (raw.remove ?? raw.delete)(projectId, automationId),
      runNow: async (
        projectId: string,
        automationId: string,
        options?: { skipPrecheck?: boolean },
      ) => {
        const res = await raw.runNow(projectId, automationId, options ?? {});
        return { run: adaptPortalAutomationRun(res.run) };
      },
      precheckTest: testPrecheck,
      testPrecheck,
      listRuns: async (
        projectId: string,
        automationId: string,
        options?: { limit?: number; before?: string },
      ) => {
        const res = await raw.listRuns(projectId, automationId, options ?? {});
        return {
          runs: (res.runs ?? []).map(adaptPortalAutomationRun),
          nextBefore: res.nextBefore ?? null,
        };
      },
      getRun: async (projectId: string, automationId: string, runId: string) => {
        const res = await raw.getRun(projectId, automationId, runId);
        return { run: adaptPortalAutomationRun(res.run) };
      },
      rotateWebhookSecret: async (
        projectId: string,
        automationId: string,
        options?: { graceHours?: number },
      ) => raw.rotateWebhookSecret(projectId, automationId, options ?? {}),
    },
  };
}

export function unwrapStartOptionsPayload(payload: unknown): StartOptions | null {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as Record<string, unknown>;
  const unwrapped =
    record.data && typeof record.data === 'object'
      ? (record.data as Record<string, unknown>)
      : record;
  return unwrapped as StartOptions;
}

/**
 * Fetches `/api/codey/v1/sessions/start-options` from the target node's `NodeTransport`,
 * falling back to Portal's ADO start-options endpoint if no registry is available.
 */
export function createNodeStartOptionsFetcher(
  registry: NodeTransportRegistry | null | undefined,
  portalApi?: PortalApiClient | null,
  projectId?: string,
): (nodeId: string) => Promise<StartOptions | null> {
  return async (nodeId: string): Promise<StartOptions | null> => {
    if (!nodeId) return null;
    if (registry) {
      try {
        const transport = registry.getTransport(nodeId);
        const response = await transport.api.codeyV1.startOptions();
        if (response.ok) {
          const json: unknown = await response.json();
          const parsed = unwrapStartOptionsPayload(json);
          if (parsed) return parsed;
        }
      } catch {
        // Fall through to Portal endpoint if available
      }
    }
    if (portalApi && projectId) {
      try {
        const res = await portalApi.ado.intake(
          projectId,
          `/start-options?nodeId=${encodeURIComponent(nodeId)}`,
        );
        return unwrapStartOptionsPayload(res);
      } catch {
        return null;
      }
    }
    return null;
  };
}

export function toAutomationProjectSummary(project: WorkbenchProject): AutomationProjectSummary {
  return {
    id: project.id,
    name: project.name,
    description: project.description ?? null,
    // A main folder holding repositories is no Git checkout itself: worktrees are made from its repositories.
    directories: workDirectories(project)
      .filter((directory) => !isRepoHome(project, directory.path))
      .map(({ nodeId, path }) => ({ nodeId, path })),
    homeNodeId: [...homeDirectories(project).keys()][0] ?? null,
    home: project.home ?? null,
    repos: project.repos ?? null,
    branchPrefix: project.branchPrefix ?? null,
  };
}

export function toAutomationMachines(
  machines: readonly WorkbenchMachineSummary[],
): AutomationMachineSummary[] {
  return machines.map((machine) => ({
    id: machine.id,
    nodeId: machine.id,
    name: machine.name,
    online: machine.online,
    status: machine.status ?? (machine.online ? 'online' : 'offline'),
    features: machine.features ?? null,
  }));
}

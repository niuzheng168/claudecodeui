import { ApiRequestError } from '@/shared/api';
import { returnToCodeyLogin } from '@/shared/utils';

export type PortalRequestOptions = {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /** Gives up after this long. Reads that wait for machines or Azure DevOps need more than the default. */
  timeoutMs?: number;
  /** Lets the request finish while the page is closing. */
  keepalive?: boolean;
};

export type SessionRef = { nodeId: string; sessionId: string };

/** Ports of the session's machine that a grant opens, `9445s` for one that speaks HTTPS. */
export type GrantPreviews = { ports: string[]; expiresAt: string | null };

export type SharedGrantPayload = {
  /** `codey://<nodeId>/<sessionId>` */
  session: string;
  user: string;
  mode: 'confirm' | 'auto';
  access: 'message' | 'chat';
  approvals: 'owner' | 'user';
  expiresAt: string | null;
  previews: GrantPreviews | null;
};

export type PortalApiClientOptions = {
  /** Base prefix for Portal APIs, typically `""`. */
  baseUrl?: string;
  /** Invoked on HTTP 401 responses before throwing `ApiRequestError`. Defaults to `returnToCodeyLogin`. */
  onUnauthorized?: () => void;
  /** Optional custom fetch implementation (useful in tests). */
  fetchFn?: typeof fetch;
};

export type PortalQueryValue = string | number | boolean | null | undefined;

function buildQuery(params: Record<string, PortalQueryValue>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === null || value === undefined || value === '' || value === false) continue;
    search.set(key, String(value));
  }
  const serialized = search.toString();
  return serialized ? `?${serialized}` : '';
}

const REQUEST_TIMEOUT_MS = 60_000;
/** Lists that ask every machine, and work items that ask Azure DevOps. */
const SLOW_REQUEST_TIMEOUT_MS = 180_000;

function encodeSegment(value: string): string {
  return encodeURIComponent(value);
}

// ─── Automation Types (Contract-aligned with Track 4 §8.1 & §10.4) ──────────

export type AutomationTriggerType = 'once' | 'cron' | 'interval' | 'webhook';
export type AutomationIntervalPreset = 'hourly' | 'daily' | 'weekdays' | 'weekly' | 'every_n_minutes';
export type AutomationTriggerConfig = {
  runAt?: string;
  cronExpr?: string;
  timezone?: string;
  preset?: AutomationIntervalPreset;
  minute?: number;
  hour?: number;
  dayOfWeek?: number;
  intervalMinutes?: number;
  [key: string]: unknown;
};
export type AutomationExecutionMode = 'reuse_session' | 'new_worktree' | 'new_task_folder';
export type AutomationTriggerSource = 'scheduled' | 'manual' | 'webhook';
export type AutomationRunStatus =
  | 'queued'
  | 'precheck_running'
  | 'skipped_precheck'
  | 'running'
  | 'succeeded'
  | 'failed';

export type ProjectAutomationRun = {
  id: string;
  automationId: string;
  projectId: string;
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
  targetNodeId?: string;
  sessionId?: string | null;
  worktreePath?: string | null;
  taskFolderPath?: string | null;
  branch?: string | null;
  startId?: string;
  webhookEventId?: string | null;
  webhookMeta?: Record<string, unknown> | null;
  summary?: string | null;
  error?: string | null;
  createdAt: string;
  updatedAt?: string;
  [key: string]: unknown;
};

export type ProjectAutomation = {
  id: string;
  projectId: string;
  name: string;
  description?: string;
  enabled: boolean;
  triggerType: AutomationTriggerType;
  triggerConfig: AutomationTriggerConfig;
  missedRunGraceMinutes?: number;
  anchorAt?: string | null;
  nextRunAt?: string | null;
  lastRunAt?: string | null;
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
  webhookUrl?: string | null;
  webhookSecretPrefix?: string | null;
  webhookSecretPrevExpiresAt?: string | null;
  activeRunId?: string | null;
  activeRun?: ProjectAutomationRun | null;
  lastRun?: ProjectAutomationRun | null;
  createdAt?: string;
  updatedAt?: string;
  [key: string]: unknown;
};

export type AutomationCreatePayload = {
  name: string;
  description?: string;
  enabled?: boolean;
  triggerType: AutomationTriggerType;
  triggerConfig: AutomationTriggerConfig;
  missedRunGraceMinutes?: number;
  precheckCommand?: string | null;
  precheckTimeoutSeconds?: number | null;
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
  [key: string]: unknown;
};

export type AutomationUpdatePayload = Partial<AutomationCreatePayload>;

export type AutomationPrecheckTestPayload = {
  command: string;
  timeoutSeconds?: number;
  targetNodeId: string;
  targetPath?: string | null;
  executionMode?: AutomationExecutionMode;
  repoSubdir?: string | null;
};

export type AutomationPrecheckTestResult = {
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
  output?: string;
  truncated?: boolean;
  [key: string]: unknown;
};

export type AutomationRotateWebhookSecretResult = {
  webhookSecret: string;
  webhookSecretPrefix: string;
  previousExpiresAt?: string | null;
};

/**
 * Unified typed client for all Codey Portal API endpoints (`/api/workbench/*`,
 * `/api/settings/*`, `/api/v1/*`, `/api/admin/*`, `/api/node-data/*`, `/api/cloudcli/*`).
 * Always uses same-origin Portal login cookies, never attaches a CloudCLI bearer token.
 */
export function createPortalApiClient(options: PortalApiClientOptions = {}) {
  const baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '');
  const fetchFn = options.fetchFn ?? fetch;
  const onUnauthorized = options.onUnauthorized ?? returnToCodeyLogin;

  async function request<T>(path: string, reqOptions: PortalRequestOptions = {}): Promise<T> {
    const { method = 'GET', body, headers = {}, signal, timeoutMs = REQUEST_TIMEOUT_MS, keepalive } = reqOptions;
    const controller = new AbortController();
    const abort = () => controller.abort(signal?.reason);
    if (signal?.aborted) abort();
    signal?.addEventListener('abort', abort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    try {
      return await send<T>(path, {
        method,
        credentials: 'same-origin',
        cache: 'no-store',
        signal: controller.signal,
        ...(keepalive ? { keepalive } : {}),
        headers: {
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...headers,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      if (timedOut) throw new ApiRequestError('请求超时，请稍后再试', { code: 'TIMEOUT', status: 0 });
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  }

  async function send<T>(path: string, init: RequestInit): Promise<T> {
    const response = await fetchFn(`${baseUrl}${path}`, init);

    if (response.status === 401) {
      onUnauthorized();
    }

    if (response.status === 204) {
      return null as T;
    }

    const parsed: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const record = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
      const rawError = record?.error;
      const errorObj = rawError && typeof rawError === 'object' ? (rawError as Record<string, unknown>) : null;
      const message =
        typeof rawError === 'string' && rawError.trim()
          ? rawError
          : typeof errorObj?.message === 'string' && errorObj.message.trim()
            ? errorObj.message
            : typeof record?.message === 'string' && record.message.trim()
              ? record.message
              : `Request failed (${response.status})`;
      const code =
        typeof errorObj?.code === 'string'
          ? errorObj.code
          : typeof record?.code === 'string'
            ? record.code
            : undefined;
      const details = errorObj?.details ?? (record && Object.keys(record).length > 0 ? record : undefined);
      throw new ApiRequestError(message, { code, details, status: response.status });
    }

    return parsed as T;
  }

  const get = <T>(path: string, signal?: AbortSignal, timeoutMs?: number) =>
    request<T>(path, { method: 'GET', signal, ...(timeoutMs ? { timeoutMs } : {}) });
  const post = <T>(path: string, body?: unknown, extra?: Omit<PortalRequestOptions, 'method' | 'body'>) =>
    request<T>(path, { method: 'POST', body, ...extra });
  const put = <T>(path: string, body?: unknown, extra?: Omit<PortalRequestOptions, 'method' | 'body'>) =>
    request<T>(path, { method: 'PUT', body, ...extra });
  const patch = <T>(path: string, body?: unknown, extra?: Omit<PortalRequestOptions, 'method' | 'body'>) =>
    request<T>(path, { method: 'PATCH', body, ...extra });
  const del = <T>(path: string, body?: unknown, extra?: Omit<PortalRequestOptions, 'method' | 'body'>) =>
    request<T>(path, { method: 'DELETE', body, ...extra });

  const projectBase = (projectId: string) => `/api/workbench/projects/${encodeSegment(projectId)}`;
  const automationBase = (projectId: string, automationId?: string) =>
    `${projectBase(projectId)}/automations${automationId ? `/${encodeSegment(automationId)}` : ''}`;

  const automations = {
    list: (projectId: string, signal?: AbortSignal) =>
      get<{ automations: ProjectAutomation[] }>(automationBase(projectId), signal),
    get: (projectId: string, automationId: string, signal?: AbortSignal) =>
      get<{ automation: ProjectAutomation }>(automationBase(projectId, automationId), signal),
    create: (projectId: string, payload: AutomationCreatePayload) =>
      post<{ automation: ProjectAutomation; webhookSecret?: string }>(automationBase(projectId), payload),
    update: (projectId: string, automationId: string, payload: AutomationUpdatePayload) =>
      patch<{ automation: ProjectAutomation; webhookSecret?: string }>(automationBase(projectId, automationId), payload),
    delete: (projectId: string, automationId: string) =>
      del<{ deleted: boolean }>(automationBase(projectId, automationId)),
    /** Alias for `delete` matching Track 4 §10.4 naming. */
    remove: (projectId: string, automationId: string) =>
      del<{ deleted: boolean }>(automationBase(projectId, automationId)),
    runNow: (projectId: string, automationId: string, body: { skipPrecheck?: boolean } = {}) =>
      post<{ run: ProjectAutomationRun }>(`${automationBase(projectId, automationId)}/run`, body),
    precheckTest: (projectId: string, automationId: string, payload: AutomationPrecheckTestPayload) =>
      post<AutomationPrecheckTestResult>(`${automationBase(projectId, automationId)}/precheck-test`, payload),
    /** Alias for `precheckTest` matching Track 4 §10.4 naming. */
    testPrecheck: (projectId: string, automationId: string, payload: AutomationPrecheckTestPayload) =>
      post<AutomationPrecheckTestResult>(`${automationBase(projectId, automationId)}/precheck-test`, payload),
    listRuns: (
      projectId: string,
      automationId: string,
      params: { limit?: number; before?: string | null } = {},
      signal?: AbortSignal,
    ) =>
      get<{ runs: ProjectAutomationRun[]; nextBefore?: string | null }>(
        `${automationBase(projectId, automationId)}/runs${buildQuery(params)}`,
        signal,
      ),
    getRun: (projectId: string, automationId: string, runId: string, signal?: AbortSignal) =>
      get<{ run: ProjectAutomationRun }>(
        `${automationBase(projectId, automationId)}/runs/${encodeSegment(runId)}`,
        signal,
      ),
    rotateWebhookSecret: (
      projectId: string,
      automationId: string,
      body: { graceHours?: number } = {},
    ) =>
      post<AutomationRotateWebhookSecretResult>(
        `${automationBase(projectId, automationId)}/webhook-secret/rotate`,
        body,
      ),
  };

  return {
    request,

    auth: {
      session: (signal?: AbortSignal) => get<Record<string, unknown>>('/portal-auth/session', signal),
      logout: () => post<Record<string, unknown>>('/portal-auth/logout'),
    },

    nodes: {
      list: (signal?: AbortSignal) => get<{ nodes: Array<Record<string, unknown>> }>('/api/cloudcli/nodes', signal),
    },

    projects: {
      list: (signal?: AbortSignal) => get<Record<string, unknown>>('/api/workbench/projects', signal),
      create: (payload: Record<string, unknown>) => post<Record<string, unknown>>('/api/workbench/projects', payload),
      update: (projectId: string, payload: Record<string, unknown>) =>
        patch<Record<string, unknown>>(projectBase(projectId), payload),
      delete: (projectId: string) => del<Record<string, unknown>>(projectBase(projectId)),
      createTaskFolder: (projectId: string, body: Record<string, unknown> = {}) =>
        post<Record<string, unknown>>(`${projectBase(projectId)}/task-folders`, body),
      /** `active` lists only the pull requests still on their way, for 全面贯彻. */
      pullRequests: (
        projectId: string,
        params: { active?: boolean; refresh?: boolean } = {},
        signal?: AbortSignal,
      ) =>
        get<Record<string, unknown>>(
          `${projectBase(projectId)}/pull-requests${buildQuery({ active: params.active ? 1 : null, refresh: params.refresh ? 1 : null })}`,
          signal,
          SLOW_REQUEST_TIMEOUT_MS,
        ),
      /** The project's plans in Azure DevOps, drawn as graphs. */
      plans: (projectId: string, params: { refresh?: boolean } = {}, signal?: AbortSignal) =>
        get<Record<string, unknown>>(
          `${projectBase(projectId)}/plans${buildQuery({ drawn: 1, refresh: params.refresh ? 1 : null })}`,
          signal,
          SLOW_REQUEST_TIMEOUT_MS,
        ),
      /** Carrying a plan out (一键全面贯彻): what the dialog offers, the settings a session fills in, then start or change, stop, and answer for one item. */
      planRuns: {
        options: (projectId: string, params: { organization: string; root: number; node?: string; session?: string }) =>
          get<Record<string, unknown>>(`${projectBase(projectId)}/plan-runs/options${buildQuery(params)}`, undefined, SLOW_REQUEST_TIMEOUT_MS),
        machine: (projectId: string, nodeId: string) =>
          get<Record<string, unknown>>(`${projectBase(projectId)}/ado/intake/start-options${buildQuery({ nodeId })}`, undefined, SLOW_REQUEST_TIMEOUT_MS),
        startDraft: (projectId: string, body: Record<string, unknown>) =>
          post<Record<string, unknown>>(`${projectBase(projectId)}/plan-runs/draft`, body, { timeoutMs: SLOW_REQUEST_TIMEOUT_MS }),
        readDraft: (projectId: string, params: { node: string; session: string; id: string }) =>
          get<Record<string, unknown>>(`${projectBase(projectId)}/plan-runs/draft${buildQuery(params)}`, undefined, SLOW_REQUEST_TIMEOUT_MS),
        save: (projectId: string, body: Record<string, unknown>) =>
          request<Record<string, unknown>>(`${projectBase(projectId)}/plan-runs`, { method: 'PUT', body, timeoutMs: SLOW_REQUEST_TIMEOUT_MS }),
        // Ends the sessions' turns one after another.
        stop: (projectId: string, runId: string, body: { work: boolean }) =>
          post<Record<string, unknown>>(`${projectBase(projectId)}/plan-runs/${encodeSegment(runId)}/stop`, body, { timeoutMs: 2 * SLOW_REQUEST_TIMEOUT_MS }),
        act: (projectId: string, runId: string, itemId: number, action: string) =>
          post<Record<string, unknown>>(`${projectBase(projectId)}/plan-runs/${encodeSegment(runId)}/items/${itemId}`, { action }),
      },
      data: {
        list: (projectId: string, kind: 'tasks' | 'resources' | 'memory', params: Record<string, PortalQueryValue> = {}, signal?: AbortSignal) =>
          get<Record<string, unknown>>(`${projectBase(projectId)}/${kind}${buildQuery(params)}`, signal),
        get: (
          projectId: string,
          kind: 'tasks' | 'resources' | 'memory',
          entryId: string,
          params: Record<string, PortalQueryValue> = {},
          signal?: AbortSignal,
        ) =>
          get<Record<string, unknown>>(`${projectBase(projectId)}/${kind}/${encodeSegment(entryId)}${buildQuery(params)}`, signal),
        create: (projectId: string, kind: 'tasks' | 'resources' | 'memory', payload: Record<string, unknown>) =>
          post<Record<string, unknown>>(`${projectBase(projectId)}/${kind}`, payload),
        update: (projectId: string, kind: 'tasks' | 'resources' | 'memory', entryId: string, payload: Record<string, unknown>) =>
          patch<Record<string, unknown>>(`${projectBase(projectId)}/${kind}/${encodeSegment(entryId)}`, payload),
        delete: (projectId: string, kind: 'tasks' | 'resources' | 'memory', entryId: string) =>
          del<Record<string, unknown>>(`${projectBase(projectId)}/${kind}/${encodeSegment(entryId)}`),
      },
      memory: {
        previewNotes: (projectId: string, payload: Record<string, unknown>) =>
          post<Record<string, unknown>>(`${projectBase(projectId)}/memory/notes/preview`, payload, { timeoutMs: SLOW_REQUEST_TIMEOUT_MS }),
        confirmNotes: (projectId: string, payload: Record<string, unknown>) =>
          post<Record<string, unknown>>(`${projectBase(projectId)}/memory/notes/confirm`, payload),
        deleteProposal: (projectId: string, proposalId: string) =>
          del<Record<string, unknown>>(`${projectBase(projectId)}/memory/proposals/${encodeSegment(proposalId)}`),
        runMaintenance: (projectId: string, payload: Record<string, unknown> = {}) =>
          post<Record<string, unknown>>(`${projectBase(projectId)}/memory/maintenance`, payload),
        maintenanceRuns: (projectId: string, signal?: AbortSignal) =>
          get<Record<string, unknown>>(`${projectBase(projectId)}/memory/maintenance/runs`, signal),
        rollbackMaintenance: (projectId: string, runId: string) =>
          post<Record<string, unknown>>(`${projectBase(projectId)}/memory/maintenance/runs/${encodeSegment(runId)}/rollback`),
      },
    },

    ado: {
      listLinks: (projectId: string, signal?: AbortSignal) =>
        get<Record<string, unknown>>(`${projectBase(projectId)}/ado/links`, signal),
      createLink: (projectId: string, payload: Record<string, unknown>) =>
        post<Record<string, unknown>>(`${projectBase(projectId)}/ado/links`, payload),
      updateLink: (projectId: string, linkId: string, payload: Record<string, unknown>) =>
        patch<Record<string, unknown>>(`${projectBase(projectId)}/ado/links/${encodeSegment(linkId)}`, payload),
      deleteLink: (projectId: string, linkId: string) =>
        del<Record<string, unknown>>(`${projectBase(projectId)}/ado/links/${encodeSegment(linkId)}`),
      runLink: (projectId: string, linkId: string, payload: Record<string, unknown> = {}) =>
        post<Record<string, unknown>>(`${projectBase(projectId)}/ado/links/${encodeSegment(linkId)}/run`, payload),
      intake: (projectId: string, suffix: string, reqOptions: PortalRequestOptions = {}) =>
        request<Record<string, unknown>>(`${projectBase(projectId)}/ado/intake${suffix}`, {
          timeoutMs: SLOW_REQUEST_TIMEOUT_MS,
          ...reqOptions,
        }),
    },

    sessions: {
      /** Files sessions by hand; `projectId: null` takes them out of every project. */
      place: (sessions: Array<SessionRef & { projectId: string | null }>) =>
        put<{ sessions?: Array<Record<string, unknown>> }>('/api/workbench/sessions', { sessions }),
      /** Reports the sessions a project's directories claim; the answer lists where each one belongs. */
      sync: (sessions: Array<SessionRef & { path: string; root?: string; time?: string | number }>) =>
        post<{ sessions?: Array<Record<string, unknown>> }>('/api/workbench/sessions/sync', { sessions }),
    },

    pins: {
      /** `before` or `after` names the pin the sessions go next to; the answer is the whole list. */
      update: (payload: { sessions: SessionRef[]; pinned: boolean; before?: SessionRef; after?: SessionRef }) =>
        put<{ pins?: SessionRef[] }>('/api/workbench/pins', payload),
    },

    unwatched: {
      update: (sessions: SessionRef[], unwatched: boolean) =>
        put<{ unwatched?: SessionRef[] }>('/api/workbench/unwatched', { sessions, unwatched }),
    },

    order: {
      update: (list: string, ids: string[]) => put<Record<string, unknown>>('/api/workbench/order', { list, ids }),
    },

    mainNode: {
      get: (signal?: AbortSignal) => get<{ nodeId: string | null; updatedAt?: number | null }>('/api/workbench/main-node', signal),
      set: (nodeId: string | null) => put<{ nodeId: string | null; updatedAt?: number | null }>('/api/workbench/main-node', { nodeId }),
    },

    activity: {
      get: (signal?: AbortSignal) => get<Record<string, unknown>>('/api/workbench/activity', signal),
      summaries: (nodeId: string, sessionId: string, signal?: AbortSignal) =>
        get<Record<string, unknown>>(
          `/api/workbench/activity/summaries${buildQuery({ node: nodeId, session: sessionId })}`,
          signal,
        ),
      applyChanges: (changes: Array<{ nodeId: string; sessionId: string; provider?: string; change: string }>) =>
        put<Record<string, unknown>>('/api/workbench/activity/changes', { changes }),
      markReads: (reads: Array<SessionRef & { at: string | number }>, extra: { keepalive?: boolean } = {}) =>
        put<Record<string, unknown>>('/api/workbench/reads', { reads }, extra),
      getSettings: (signal?: AbortSignal) => get<Record<string, unknown>>('/api/workbench/activity-settings', signal),
      updateSettings: (values: Record<string, number | null>) =>
        put<Record<string, unknown>>('/api/workbench/activity-settings', { values }),
    },

    messages: {
      list: (params: Record<string, PortalQueryValue> = {}, signal?: AbortSignal) =>
        get<Record<string, unknown>>(`/api/v1/messages${buildQuery(params)}`, signal),
      send: (payload: { to: string; text: string }, idempotencyKey?: string) =>
        post<Record<string, unknown>>(
          '/api/v1/messages',
          payload,
          idempotencyKey ? { headers: { 'Idempotency-Key': idempotencyKey } } : undefined,
        ),
      decide: (messageId: string, action: 'accept' | 'decline') =>
        // Accepting waits for the session's machine to take the message.
        post<Record<string, unknown>>(`/api/v1/messages/${encodeSegment(messageId)}/${action}`, undefined, { timeoutMs: 90_000 }),
    },

    grants: {
      /** `role: 'user'` lists what others share with me; without it, what I share. */
      list: (params: { role?: 'user'; session?: string } = {}, signal?: AbortSignal) =>
        get<{ items?: Array<Record<string, unknown>> }>(`/api/v1/grants${buildQuery(params)}`, signal),
      /** Replaces the grant the same user already has for the session. */
      create: (payload: SharedGrantPayload) => post<Record<string, unknown>>('/api/v1/grants', payload),
      setPreviews: (grantId: string, previews: GrantPreviews | null) =>
        patch<Record<string, unknown>>(`/api/v1/grants/${encodeSegment(grantId)}`, { previews }),
      revoke: (grantId: string) => del<null>(`/api/v1/grants/${encodeSegment(grantId)}`),
      /** The shared session behind a grant, for the user it was shared with. */
      session: (grantId: string, signal?: AbortSignal) =>
        get<Record<string, unknown>>(`/api/v1/shared/${encodeSegment(grantId)}`, signal),
    },

    settings: {
      get: (signal?: AbortSignal) => get<Record<string, unknown>>('/api/settings', signal),
      nodeStatus: (signal?: AbortSignal) => get<Record<string, unknown>>('/api/settings/node-status', signal),
      activateMachine: (payload: Record<string, unknown>) =>
        post<Record<string, unknown>>('/api/settings/machines/activate', payload),
      updateNode: (nodeId: string, payload: Record<string, unknown>) =>
        put<Record<string, unknown>>(`/api/settings/nodes/${encodeSegment(nodeId)}`, payload),
      removeNode: (nodeId: string) => del<Record<string, unknown>>(`/api/settings/nodes/${encodeSegment(nodeId)}`),
      security: {
        get: (signal?: AbortSignal) => get<Record<string, unknown>>('/api/settings/security', signal),
        passkeyOptions: () => post<Record<string, unknown>>('/api/settings/security/passkeys/options', {}),
        createPasskey: (payload: Record<string, unknown>) =>
          post<Record<string, unknown>>('/api/settings/security/passkeys', payload),
        renamePasskey: (id: string, name: string) =>
          patch<Record<string, unknown>>(`/api/settings/security/passkeys/${encodeSegment(id)}`, { name }),
        deletePasskey: (id: string) =>
          del<Record<string, unknown>>(`/api/settings/security/passkeys/${encodeSegment(id)}`),
        setupTotp: () => post<Record<string, unknown>>('/api/settings/security/totp/setup', {}),
        enableTotp: (payload: Record<string, unknown>) =>
          post<Record<string, unknown>>('/api/settings/security/totp', payload),
        disableTotp: () => del<Record<string, unknown>>('/api/settings/security/totp'),
        createToken: (name: string, days: number) =>
          post<Record<string, unknown>>('/api/settings/security/tokens', { name, days }),
        deleteToken: (id: string) =>
          del<Record<string, unknown>>(`/api/settings/security/tokens/${encodeSegment(id)}`),
        changePassword: (currentPassword: string, newPassword: string) =>
          post<Record<string, unknown>>('/api/settings/password', { currentPassword, newPassword }),
      },
    },

    nodeData: {
      get: <T = Record<string, unknown>>(nodeId: string, subPath: string, signal?: AbortSignal) => {
        const cleanSubPath = subPath.startsWith('/') ? subPath : `/${subPath}`;
        return get<T>(`/api/node-data/${encodeSegment(nodeId)}${cleanSubPath}`, signal);
      },
      /** Asks the machine's Workspace, not its gateway, whose sessions the gateway's session IDs are. Older machines answer 404. */
      usageOwners: (basePath: string, ids: string[], signal?: AbortSignal) =>
        post<Record<string, unknown> | null>(`${basePath}api/providers/sessions/usage-owners`, { ids }, { signal, timeoutMs: 10_000 }),
    },

    admin: {
      nodes: (signal?: AbortSignal) => get<Record<string, unknown>>('/api/admin/nodes', signal),
      users: (signal?: AbortSignal) => get<Record<string, unknown>>('/api/admin/users', signal),
      request: <T = Record<string, unknown>>(subPath: string, reqOptions: PortalRequestOptions = {}) => {
        const cleanSubPath = subPath.startsWith('/') ? subPath : `/${subPath}`;
        return request<T>(`/api/admin${cleanSubPath}`, reqOptions);
      },
    },

    automations,
  };
}

export type PortalApiClient = ReturnType<typeof createPortalApiClient>;

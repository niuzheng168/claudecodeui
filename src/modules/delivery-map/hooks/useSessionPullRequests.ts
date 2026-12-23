import { useCallback, useEffect, useRef, useState } from 'react';

import { useNodeApi } from '@/shared/transport';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import type {
  PrAutoDriveConfig,
  PrAutoDriveState,
  PrAutoDriveStatus,
  PrAutoDriveSummary,
  PrDeployE2eState,
  PrDeployReport,
  PrDeployStage,
  PrDeployStageState,
  PrDeployState,
  PrDeployStatus,
  PrReviewChat,
  PrReviewRequestState,
  PullRequestLiveStatus,
  SessionPlan,
  SessionPullRequest,
} from '@/shared/types';

export type RefreshPullRequestsOptions = {
  includeStatus?: boolean;
  forceRefresh?: boolean;
};

type PullRequestsSnapshot = {
  sessionId: string;
  pullRequests: SessionPullRequest[];
  /** The plans the session made in Azure DevOps; older nodes name none. */
  plans: SessionPlan[];
  drives: PrAutoDriveState[];
  /** Drive features the node announced; older nodes announce none. */
  driveFeatures: string[];
  loading: boolean;
  statusLoading: boolean;
  error: boolean;
};

const MIN_REFRESH_MS = 1_000;
const REQUEST_TIMEOUT_MS = 15_000;
const LIVE_STATUS_TIMEOUT_MS = 22_000;
const PR_RESULT_SIGNAL = /\/pull\/[1-9]\d*|\/pullrequests?\/[1-9]\d*|"pullRequestId"|"html_url"/i;

const VALID_DRIVE_STATUSES = new Set<PrAutoDriveStatus>([
  'watching',
  'driving',
  'waiting_approval',
  'merged',
  'closed',
  'stopped',
  'error',
]);

export const ACTIVE_DRIVE_STATUSES = new Set<PrAutoDriveStatus>([
  'watching',
  'driving',
  'waiting_approval',
]);

const DEPLOY_STATUSES = new Set<PrDeployStatus>(['tracking', 'succeeded', 'failed', 'needs_human', 'stopped', 'error']);
const DEPLOY_STAGE_STATES = new Set<PrDeployStageState>(['pending', 'in_progress', 'blocked', 'deployed', 'succeeded', 'failed', 'skipped']);
const DEPLOY_E2E_STATES = new Set<PrDeployE2eState>(['pending', 'running', 'passed', 'failed', 'skipped', 'n/a']);

/** A drive that still has work: the PR isn't landed yet, or its rollout is being followed. */
export function isDriveActive(drive: PrAutoDriveState): boolean {
  return ACTIVE_DRIVE_STATUSES.has(drive.status) || drive.deploy?.status === 'tracking';
}

function isSafeHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

const ADO_DEV_PR_RE = /^(https?):\/\/dev\.azure\.com\/([^/\s?#]+)(?:\/([^/\s?#]+))?\/_git\/([^/\s?#]+)\/pullrequest\/([1-9]\d*)(?:[/?#].*)?$/i;
const ADO_VSTS_PR_RE = /^(https?):\/\/([a-z0-9-]+)\.visualstudio\.com(?:\/DefaultCollection)?(?:\/([^/\s?#]+))?\/_git\/([^/\s?#]+)\/pullrequest\/([1-9]\d*)(?:[/?#].*)?$/i;

function decodeUrlSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** One key per PR however its URL is written; ADO *.visualstudio.com and dev.azure.com map to the same canonical key. */
export function normalizePrUrlKey(url: string): string {
  const trimmed = url.trim();
  const ado = ADO_DEV_PR_RE.exec(trimmed) ?? ADO_VSTS_PR_RE.exec(trimmed);
  if (ado) {
    const [, protocol, rawOrg, rawProject, rawRepo, num] = ado;
    const org = decodeUrlSegment(rawOrg);
    const repo = decodeUrlSegment(rawRepo);
    const project = rawProject ? decodeUrlSegment(rawProject) : repo;
    const scheme = protocol.toLowerCase() === 'http' ? 'http' : 'https';
    return `${scheme}://dev.azure.com/${encodeURIComponent(org)}/${encodeURIComponent(project)}/_git/${encodeURIComponent(repo)}/pullrequest/${num}`.toLowerCase();
  }
  return trimmed.toLowerCase().replace(/\/+$/, '');
}

function parseLiveStatus(value: unknown): PullRequestLiveStatus | null {
  if (!value || typeof value !== 'object') return null;
  const r = value as Record<string, unknown>;
  const state = r.state === 'open' || r.state === 'merged' || r.state === 'closed' ? r.state : 'unknown';
  return {
    state,
    isDraft: Boolean(r.isDraft),
    hasConflicts: Boolean(r.hasConflicts),
    ciPending: typeof r.ciPending === 'number' ? r.ciPending : 0,
    ciFailed: typeof r.ciFailed === 'number' ? r.ciFailed : 0,
    ciPassed: typeof r.ciPassed === 'number' ? r.ciPassed : 0,
    unresolvedComments: typeof r.unresolvedComments === 'number' ? r.unresolvedComments : 0,
    approvalSatisfied: Boolean(r.approvalSatisfied),
    ...(typeof r.approvalDetail === 'string' && r.approvalDetail.trim() ? { approvalDetail: r.approvalDetail } : {}),
    autoMergeEnabled: Boolean(r.autoMergeEnabled),
    ...(typeof r.mergeStatusDetail === 'string' && r.mergeStatusDetail.trim()
      ? { mergeStatusDetail: r.mergeStatusDetail }
      : {}),
    ...(typeof r.checkedAt === 'string' && r.checkedAt.trim() ? { checkedAt: r.checkedAt } : {}),
  };
}

function parsePullRequests(value: unknown): SessionPullRequest[] {
  if (!Array.isArray(value)) return [];
  const parsed: SessionPullRequest[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    if (
      !isSafeHttpUrl(record.url)
      || (record.platform !== 'github' && record.platform !== 'ado')
      || typeof record.number !== 'number'
      || !Number.isInteger(record.number)
      || record.number <= 0
    ) {
      continue;
    }
    const status = parseLiveStatus(record.status);
    parsed.push({
      url: record.url,
      platform: record.platform,
      number: record.number,
      ...(typeof record.title === 'string' && record.title.trim() ? { title: record.title } : {}),
      ...(typeof record.repository === 'string' && record.repository.trim() ? { repository: record.repository } : {}),
      ...(typeof record.isDraft === 'boolean' ? { isDraft: record.isDraft } : {}),
      ...(typeof record.createdAt === 'string' && record.createdAt.trim() ? { createdAt: record.createdAt } : {}),
      ...(status ? { status } : {}),
      ...(record.source === 'linked' ? { source: 'linked' as const } : {}),
    });
  }
  return parsed;
}

function parsePlans(value: unknown): SessionPlan[] {
  return (Array.isArray(value) ? value : []).filter((plan): plan is SessionPlan =>
    typeof plan?.organization === 'string' && Number.isSafeInteger(plan.id));
}

function parseSummary(value: unknown): PrAutoDriveSummary | null {
  if (!value || typeof value !== 'object') return null;
  const r = value as Record<string, unknown>;
  const prState = r.prState === 'open' || r.prState === 'merged' || r.prState === 'closed' ? r.prState : 'unknown';
  return {
    prState,
    isDraft: Boolean(r.isDraft),
    hasConflicts: Boolean(r.hasConflicts),
    ciPending: typeof r.ciPending === 'number' ? r.ciPending : 0,
    ciFailed: typeof r.ciFailed === 'number' ? r.ciFailed : 0,
    ciPassed: typeof r.ciPassed === 'number' ? r.ciPassed : 0,
    unresolvedComments: typeof r.unresolvedComments === 'number' ? r.unresolvedComments : 0,
    approvalSatisfied: Boolean(r.approvalSatisfied),
    autoMergeEnabled: Boolean(r.autoMergeEnabled),
    failingChecks: Array.isArray(r.failingChecks) ? r.failingChecks.filter((v): v is string => typeof v === 'string') : [],
    pendingChecks: Array.isArray(r.pendingChecks) ? r.pendingChecks.filter((v): v is string => typeof v === 'string') : [],
    ...(typeof r.detail === 'string' && r.detail.trim() ? { detail: r.detail } : {}),
  };
}

function parseDeployStage(value: unknown): PrDeployStage | null {
  if (!value || typeof value !== 'object') return null;
  const r = value as Record<string, unknown>;
  if (typeof r.name !== 'string' || !r.name.trim()) return null;
  return {
    name: r.name,
    state: DEPLOY_STAGE_STATES.has(r.state as PrDeployStageState) ? r.state as PrDeployStageState : 'pending',
    ...(DEPLOY_E2E_STATES.has(r.e2e as PrDeployE2eState) ? { e2e: r.e2e as PrDeployE2eState } : {}),
    ...(typeof r.detail === 'string' && r.detail.trim() ? { detail: r.detail } : {}),
    ...(isSafeHttpUrl(r.url) ? { url: r.url } : {}),
  };
}

function parseDeployReport(value: unknown): PrDeployReport | null {
  if (!value || typeof value !== 'object') return null;
  const r = value as Record<string, unknown>;
  const state = r.state === 'succeeded' || r.state === 'failed' || r.state === 'needs_human' ? r.state : 'tracking';
  return {
    state,
    ...(typeof r.summary === 'string' && r.summary.trim() ? { summary: r.summary } : {}),
    stages: Array.isArray(r.stages)
      ? r.stages.map(parseDeployStage).filter((stage): stage is PrDeployStage => Boolean(stage))
      : [],
    ...(typeof r.nextCheckMinutes === 'number' ? { nextCheckMinutes: r.nextCheckMinutes } : {}),
    reportedAt: typeof r.reportedAt === 'string' ? r.reportedAt : '',
  };
}

function parseDeploy(value: unknown): PrDeployState | null {
  if (!value || typeof value !== 'object') return null;
  const r = value as Record<string, unknown>;
  if (!DEPLOY_STATUSES.has(r.status as PrDeployStatus)) return null;
  return {
    status: r.status as PrDeployStatus,
    report: parseDeployReport(r.report),
    mergeCommitSha: typeof r.mergeCommitSha === 'string' ? r.mergeCommitSha : null,
    startedAt: typeof r.startedAt === 'string' ? r.startedAt : null,
    endsAt: typeof r.endsAt === 'string' ? r.endsAt : null,
    nextCheckAt: typeof r.nextCheckAt === 'string' ? r.nextCheckAt : null,
    checks: typeof r.checks === 'number' ? r.checks : 0,
    ...(typeof r.markedDoneAt === 'string' ? { markedDoneAt: r.markedDoneAt } : {}),
  };
}

function parseReviewRequest(value: unknown): PrReviewRequestState | null {
  if (!value || typeof value !== 'object') return null;
  const r = value as Record<string, unknown>;
  if (r.state !== 'sent' && r.state !== 'already_posted' && r.state !== 'failed') return null;
  return {
    state: r.state,
    at: typeof r.at === 'string' ? r.at : null,
    ...(typeof r.chatTopic === 'string' && r.chatTopic.trim() ? { chatTopic: r.chatTopic } : {}),
    ...(isSafeHttpUrl(r.messageUrl) ? { messageUrl: r.messageUrl } : {}),
    ...(typeof r.error === 'string' && r.error.trim() ? { error: r.error } : {}),
    ...(typeof r.attempts === 'number' ? { attempts: r.attempts } : {}),
    ...(r.again === true ? { again: true } : {}),
  };
}

function parseDrive(value: unknown): PrAutoDriveState | null {
  if (!value || typeof value !== 'object') return null;
  const r = value as Record<string, unknown>;
  if (
    typeof r.id !== 'string'
    || typeof r.sessionId !== 'string'
    || !isSafeHttpUrl(r.prUrl)
    || (r.platform !== 'github' && r.platform !== 'ado')
    || typeof r.prNumber !== 'number'
    || typeof r.status !== 'string'
    || !VALID_DRIVE_STATUSES.has(r.status as PrAutoDriveStatus)
  ) {
    return null;
  }
  const cfg = (r.config && typeof r.config === 'object') ? r.config as Record<string, unknown> : {};
  return {
    id: r.id,
    sessionId: r.sessionId,
    prUrl: r.prUrl,
    platform: r.platform,
    prNumber: r.prNumber,
    ...(typeof r.repository === 'string' && r.repository.trim() ? { repository: r.repository } : {}),
    ...(typeof r.title === 'string' && r.title.trim() ? { title: r.title } : {}),
    status: r.status as PrAutoDriveStatus,
    config: {
      fixCi: cfg.fixCi !== false,
      addressComments: cfg.addressComments !== false,
      resolveConflicts: cfg.resolveConflicts !== false,
      autoMerge: cfg.autoMerge !== false,
      trackDeployment: cfg.trackDeployment === true,
      requestReview: cfg.requestReview !== false,
    },
    wakeups: typeof r.wakeups === 'number' ? r.wakeups : 0,
    maxWakeups: typeof r.maxWakeups === 'number' ? r.maxWakeups : 10,
    lastCheckedAt: typeof r.lastCheckedAt === 'string' ? r.lastCheckedAt : null,
    lastWakeupAt: typeof r.lastWakeupAt === 'string' ? r.lastWakeupAt : null,
    lastSummary: parseSummary(r.lastSummary),
    lastError: typeof r.lastError === 'string' && r.lastError.trim() ? r.lastError : null,
    workerSessionId: typeof r.workerSessionId === 'string' && r.workerSessionId.trim() ? r.workerSessionId : null,
    workerBusy: r.workerBusy === true,
    deploy: parseDeploy(r.deploy),
    reviewRequest: parseReviewRequest(r.reviewRequest),
    createdAt: typeof r.createdAt === 'string' ? r.createdAt : '',
    updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : '',
  };
}

function parseDrives(value: unknown): PrAutoDriveState[] {
  if (!Array.isArray(value)) return [];
  const list: PrAutoDriveState[] = [];
  for (const item of value) {
    const parsed = parseDrive(item);
    if (parsed) list.push(parsed);
  }
  return list;
}

/** The drives a machine answers a change with. */
export function readChangedDrives(value: unknown): PrAutoDriveState[] {
  const data = (value as { data?: { drive?: unknown; drives?: unknown } } | null)?.data;
  return parseDrives(data?.drive ? [data.drive] : data?.drives);
}

export async function readError(response: Response): Promise<string> {
  const payload = await response.json().catch(() => null);
  const message = payload?.error?.message || payload?.error || `HTTP ${response.status}`;
  return String(message);
}

/** Splits pasted text into the links it holds: one per line, or separated by spaces or commas. */
export function splitPullRequestLinks(text: string): string[] {
  return [...new Set(text.split(/[\s,，;；]+/).map((part) => part.trim()).filter(Boolean))];
}

function hasPrResultSignal(event: Record<string, unknown>): boolean {
  const direct = typeof event.content === 'string' ? event.content : '';
  const nested = event.toolResult && typeof event.toolResult === 'object'
    ? String((event.toolResult as Record<string, unknown>).content ?? '')
    : '';
  return PR_RESULT_SIGNAL.test(direct) || PR_RESULT_SIGNAL.test(nested);
}

/**
 * Used by project-workspace, which loads it once for the open session and hands
 * it to the delivery map, its tab and the background-work menu: the session's
 * GitHub and Azure DevOps pull requests and the PR Auto-Drive monitors on them.
 */
export function useSessionPullRequests(sessionId: string | null) {
  const nodeApi = useNodeApi();
  const { subscribe } = useWebSocket();
  // Holds the latest fetched PR list and auto-drive monitors keyed by sessionId so switching sessions never leaks state.
  const [snapshot, setSnapshot] = useState<PullRequestsSnapshot | null>(null);
  const [actionState, setActionState] = useState<{ sessionId: string; busyPrUrl: string | null; error: string | null } | null>(null);
  const refreshRef = useRef<(options?: RefreshPullRequestsOptions) => void>(() => {});

  useEffect(() => {
    if (!sessionId) return;
    const targetSessionId = sessionId;
    let disposed = false;
    let request: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pendingRefresh: { includeStatus: boolean; forceRefresh: boolean } | null = null;
    let lastRequestAt = -Infinity;

    async function load(options: { includeStatus: boolean; forceRefresh: boolean }) {
      const controller = new AbortController();
      request = controller;
      lastRequestAt = Date.now();
      const timeoutMs = options.includeStatus ? LIVE_STATUS_TIMEOUT_MS : REQUEST_TIMEOUT_MS;
      const timeout = setTimeout(() => controller.abort(), timeoutMs);

      setSnapshot((previous) => ({
        sessionId: targetSessionId,
        pullRequests: previous?.sessionId === targetSessionId ? previous.pullRequests : [],
        plans: previous?.sessionId === targetSessionId ? previous.plans : [],
        drives: previous?.sessionId === targetSessionId ? previous.drives : [],
        driveFeatures: previous?.sessionId === targetSessionId ? previous.driveFeatures : [],
        loading: true,
        statusLoading: options.includeStatus,
        error: false,
      }));

      try {
        const requestOptions: { signal: AbortSignal; includeStatus?: boolean; refresh?: boolean } = {
          signal: controller.signal,
          ...(options.includeStatus ? { includeStatus: true } : {}),
          ...(options.forceRefresh ? { refresh: true } : {}),
        };
        const response = await nodeApi.providers.sessionPullRequests(targetSessionId, requestOptions);
        const payload = await response.json().catch(() => null);
        if (disposed) return;

        if (!response.ok) {
          // Older nodes without this endpoint return 404/405/501 (or HTML); treat as empty rather than an error banner.
          const isUnsupported = [404, 405, 501].includes(response.status)
            && payload?.error?.code !== 'SESSION_NOT_FOUND'
            && payload?.code !== 'SESSION_NOT_FOUND';
          if (isUnsupported || response.status === 404) {
            setSnapshot({
              sessionId: targetSessionId,
              pullRequests: [],
              plans: [],
              drives: [],
              driveFeatures: [],
              loading: false,
              statusLoading: false,
              error: false,
            });
            return;
          }
          throw new Error('Failed to load session pull requests');
        }

        const fetchedPullRequests = parsePullRequests(payload?.data?.pullRequests ?? payload?.pullRequests);
        const plans = parsePlans(payload?.data?.plans ?? payload?.plans);
        const drives = parseDrives(payload?.data?.drives ?? payload?.drives);
        const rawFeatures = payload?.data?.driveFeatures ?? payload?.driveFeatures;
        const driveFeatures = Array.isArray(rawFeatures)
          ? rawFeatures.filter((feature: unknown): feature is string => typeof feature === 'string')
          : [];
        setSnapshot((previous) => {
          const previousStatusByKey = new Map<string, PullRequestLiveStatus>();
          if (previous?.sessionId === targetSessionId) {
            for (const pr of previous.pullRequests) {
              if (pr.status) {
                previousStatusByKey.set(normalizePrUrlKey(pr.url), pr.status);
              }
            }
          }
          const pullRequests = fetchedPullRequests.map((pr) => {
            if (pr.status) return pr;
            const prevStatus = previousStatusByKey.get(normalizePrUrlKey(pr.url));
            return prevStatus ? { ...pr, status: prevStatus, isDraft: prevStatus.isDraft } : pr;
          });
          return {
            sessionId: targetSessionId,
            pullRequests,
            plans,
            drives,
            driveFeatures,
            loading: false,
            statusLoading: false,
            error: false,
          };
        });
      } catch (err) {
        if (disposed || (err instanceof DOMException && err.name === 'AbortError')) return;
        setSnapshot((previous) => ({
          sessionId: targetSessionId,
          pullRequests: previous?.sessionId === targetSessionId ? previous.pullRequests : [],
          plans: previous?.sessionId === targetSessionId ? previous.plans : [],
          drives: previous?.sessionId === targetSessionId ? previous.drives : [],
          driveFeatures: previous?.sessionId === targetSessionId ? previous.driveFeatures : [],
          loading: false,
          statusLoading: false,
          error: true,
        }));
      } finally {
        clearTimeout(timeout);
        request = null;
        if (!disposed && pendingRefresh) {
          const next = pendingRefresh;
          pendingRefresh = null;
          const delay = next.includeStatus ? 0 : MIN_REFRESH_MS;
          timer = setTimeout(() => {
            void load(next);
          }, delay);
        }
      }
    }

    function refresh(immediate = false, options: RefreshPullRequestsOptions = {}) {
      if (disposed) return;
      const includeStatus = Boolean(options.includeStatus);
      const forceRefresh = Boolean(options.forceRefresh);
      if (request) {
        pendingRefresh = {
          includeStatus: Boolean(pendingRefresh?.includeStatus || includeStatus),
          forceRefresh: Boolean(pendingRefresh?.forceRefresh || forceRefresh),
        };
        return;
      }
      clearTimeout(timer);
      const wait = immediate ? 0 : Math.max(0, MIN_REFRESH_MS - (Date.now() - lastRequestAt));
      if (wait > 0) {
        timer = setTimeout(() => {
          void load({ includeStatus, forceRefresh });
        }, wait);
      } else {
        void load({ includeStatus, forceRefresh });
      }
    }

    const unsubscribe = subscribe((event) => {
      if (event.kind === 'websocket_reconnected') {
        refresh();
        return;
      }
      if (event.sessionId !== targetSessionId) return;
      if (event.kind === 'pr_auto_drive_changed') {
        refresh();
        return;
      }
      if (['chat_subscribed', 'complete', 'session_upserted', 'history_truncated'].includes(event.kind ?? '')) {
        refresh();
        return;
      }
      if (event.kind === 'tool_result' && hasPrResultSignal(event as Record<string, unknown>)) {
        refresh();
      }
    });

    refreshRef.current = (options?: RefreshPullRequestsOptions) => refresh(true, options);
    refresh(true);

    return () => {
      disposed = true;
      clearTimeout(timer);
      request?.abort();
      unsubscribe();
      refreshRef.current = () => {};
    };
  }, [nodeApi, sessionId, subscribe]);

  const refresh = useCallback((options?: RefreshPullRequestsOptions) => {
    refreshRef.current(options);
  }, []);

  const startAutoDrive = useCallback(async (
    pr: SessionPullRequest,
    config?: Partial<PrAutoDriveConfig>,
  ): Promise<boolean> => {
    if (!sessionId) return false;
    setActionState({ sessionId, busyPrUrl: pr.url, error: null });
    try {
      const response = await nodeApi.providers.startPrAutoDrive(sessionId, {
        prUrl: pr.url,
        title: pr.title,
        repository: pr.repository,
        config,
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        const message = payload?.error?.message || payload?.error || `HTTP ${response.status}`;
        setActionState({ sessionId, busyPrUrl: null, error: String(message) });
        return false;
      }
      const created = parseDrive(payload?.data?.drive ?? payload?.drive);
      if (created) {
        const createdKey = normalizePrUrlKey(created.prUrl);
        setSnapshot((previous) => {
          if (!previous || previous.sessionId !== sessionId) return previous;
          const remaining = previous.drives.filter((item) => normalizePrUrlKey(item.prUrl) !== createdKey);
          return { ...previous, drives: [created, ...remaining] };
        });
      }
      setActionState((prev) => (prev?.sessionId === sessionId ? { ...prev, busyPrUrl: null } : prev));
      return true;
    } catch (err) {
      setActionState({
        sessionId,
        busyPrUrl: null,
        error: err instanceof Error ? err.message : 'Failed to start PR Auto-Drive',
      });
      return false;
    }
  }, [nodeApi, sessionId]);

  /** Sends one change of a PR's drive that the node answers with the drives as they are then. */
  const changeDrives = useCallback(async (prUrl: string, send: (id: string) => Promise<Response>, failure: string): Promise<boolean> => {
    if (!sessionId) return false;
    setActionState({ sessionId, busyPrUrl: prUrl, error: null });
    try {
      const response = await send(sessionId);
      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        const message = payload?.error?.message || payload?.error || `HTTP ${response.status}`;
        setActionState({ sessionId, busyPrUrl: null, error: String(message) });
        return false;
      }
      const changed = parseDrives(payload?.data?.drives ?? payload?.drives);
      if (changed.length > 0) {
        setSnapshot((previous) => {
          if (!previous || previous.sessionId !== sessionId) return previous;
          const byUrl = new Map(changed.map((item) => [normalizePrUrlKey(item.prUrl), item]));
          const nextDrives = previous.drives.map((item) => byUrl.get(normalizePrUrlKey(item.prUrl)) ?? item);
          return { ...previous, drives: nextDrives };
        });
      }
      setActionState((prev) => (prev?.sessionId === sessionId ? { ...prev, busyPrUrl: null } : prev));
      return true;
    } catch (err) {
      setActionState({ sessionId, busyPrUrl: null, error: err instanceof Error ? err.message : failure });
      return false;
    }
  }, [sessionId]);

  const stopAutoDrive = useCallback((prUrl: string) =>
    changeDrives(prUrl, (id) => nodeApi.providers.stopPrAutoDrive(id, prUrl), 'Failed to stop PR Auto-Drive'), [changeDrives, nodeApi]);

  const checkAutoDriveNow = useCallback((prUrl: string) =>
    changeDrives(prUrl, (id) => nodeApi.providers.checkPrAutoDrive(id, prUrl), 'Failed to check PR status'), [changeDrives, nodeApi]);

  /** Takes the user's word that a rollout is done although not every ring is. */
  const markRolloutDone = useCallback((prUrl: string) =>
    changeDrives(prUrl, (id) => nodeApi.providers.markPrRolloutDone(id, prUrl), 'Failed to mark the rollout done'), [changeDrives, nodeApi]);

  /** Changes what a running drive does, without starting it over. */
  const updateDrive = useCallback(async (
    prUrl: string,
    change: Partial<Pick<PrAutoDriveConfig, 'requestReview' | 'autoMerge' | 'trackDeployment'>>,
  ): Promise<boolean> => {
    if (!sessionId) return false;
    setActionState({ sessionId, busyPrUrl: prUrl, error: null });
    try {
      const response = await nodeApi.providers.updatePrAutoDrive(sessionId, prUrl, change);
      if (!response.ok) {
        setActionState({ sessionId, busyPrUrl: null, error: await readError(response) });
        return false;
      }
      const payload = await response.json().catch(() => null);
      const updated = parseDrive(payload?.data?.drive ?? payload?.drive);
      if (updated) {
        const updatedKey = normalizePrUrlKey(updated.prUrl);
        setSnapshot((previous) => {
          if (!previous || previous.sessionId !== sessionId) return previous;
          return {
            ...previous,
            drives: previous.drives.map((item) => (normalizePrUrlKey(item.prUrl) === updatedKey ? updated : item)),
          };
        });
      }
      setActionState((prev) => (prev?.sessionId === sessionId ? { ...prev, busyPrUrl: null } : prev));
      return true;
    } catch (err) {
      setActionState({
        sessionId,
        busyPrUrl: null,
        error: err instanceof Error ? err.message : 'Failed to change the drive',
      });
      return false;
    }
  }, [nodeApi, sessionId]);

  /** Links PRs to the session by hand; resolves to the inputs that were not PR links, or null on failure. */
  const linkPullRequests = useCallback(async (urls: string[]): Promise<{ invalid: string[] } | null> => {
    if (!sessionId || urls.length === 0) return null;
    setActionState({ sessionId, busyPrUrl: null, error: null });
    try {
      const response = await nodeApi.providers.linkSessionPullRequests(sessionId, urls);
      if (!response.ok) {
        setActionState({ sessionId, busyPrUrl: null, error: await readError(response) });
        return null;
      }
      const payload = await response.json().catch(() => null);
      const invalid = payload?.data?.invalid ?? payload?.invalid;
      refreshRef.current({ includeStatus: true });
      return { invalid: Array.isArray(invalid) ? invalid.filter((item: unknown): item is string => typeof item === 'string') : [] };
    } catch (err) {
      setActionState({ sessionId, busyPrUrl: null, error: err instanceof Error ? err.message : 'Failed to link the pull requests' });
      return null;
    }
  }, [nodeApi, sessionId]);

  const unlinkPullRequest = useCallback(async (prUrl: string): Promise<boolean> => {
    if (!sessionId) return false;
    setActionState({ sessionId, busyPrUrl: prUrl, error: null });
    try {
      const response = await nodeApi.providers.unlinkSessionPullRequest(sessionId, prUrl);
      if (!response.ok) {
        setActionState({ sessionId, busyPrUrl: null, error: await readError(response) });
        return false;
      }
      const targetKey = normalizePrUrlKey(prUrl);
      setSnapshot((previous) => {
        if (!previous || previous.sessionId !== sessionId) return previous;
        return {
          ...previous,
          pullRequests: previous.pullRequests.filter((pr) => !(pr.source === 'linked' && normalizePrUrlKey(pr.url) === targetKey)),
        };
      });
      setActionState((prev) => (prev?.sessionId === sessionId ? { ...prev, busyPrUrl: null } : prev));
      return true;
    } catch (err) {
      setActionState({ sessionId, busyPrUrl: null, error: err instanceof Error ? err.message : 'Failed to unlink the pull request' });
      return false;
    }
  }, [nodeApi, sessionId]);

  const current = sessionId && snapshot?.sessionId === sessionId ? snapshot : null;
  const currentAction = sessionId && actionState?.sessionId === sessionId ? actionState : null;

  return {
    pullRequests: current?.pullRequests ?? [],
    plans: current?.plans ?? [],
    drives: current?.drives ?? [],
    /** 深化落实 needs a node that follows deployments; older nodes would silently ignore the flag. */
    canTrackDeployment: Boolean(current?.driveFeatures.includes('deploy-tracking')),
    /** Older nodes can neither link PRs by hand nor post review requests; the map hides both there. */
    canLinkPullRequests: Boolean(current?.driveFeatures.includes('pr-links')),
    canRequestReview: Boolean(current?.driveFeatures.includes('review-request')),
    /** Older nodes only count a PR's checks and threads, and change nothing but the review request of a running drive. */
    canReadDetail: Boolean(current?.driveFeatures.includes('pr-detail')),
    canConfigureDrive: Boolean(current?.driveFeatures.includes('drive-config')),
    canMarkRolloutDone: Boolean(current?.driveFeatures.includes('mark-done')),
    /** Whether this node also stops a rollout that got stuck or waits for the user. */
    canStopStuck: Boolean(current?.driveFeatures.includes('stop-stuck')),
    /** Whether this session's list has come in once. */
    loaded: Boolean(current && !(current.loading && current.pullRequests.length === 0 && current.driveFeatures.length === 0)),
    loading: current?.loading ?? false,
    statusLoading: current?.statusLoading ?? false,
    error: current?.error ?? false,
    busyPrUrl: currentAction?.busyPrUrl ?? null,
    actionError: currentAction?.error ?? null,
    refresh,
    startAutoDrive,
    stopAutoDrive,
    checkAutoDriveNow,
    markRolloutDone,
    updateDrive,
    linkPullRequests,
    unlinkPullRequest,
  };
}

/** The session's PRs and drives, as useSessionPullRequests loads them. */
export type SessionPullRequestsState = ReturnType<typeof useSessionPullRequests>;

type ReviewChatSnapshot = {
  chat: PrReviewChat | null;
  /** Whether this node can post to Teams (Agency is installed). */
  available: boolean;
  loaded: boolean;
};

/**
 * The Teams group chat that Auto-Land posts ready PRs to for review. It
 * belongs to the user on this node, not to one session.
 */
export function usePrReviewChat(enabled: boolean) {
  const nodeApi = useNodeApi();
  const [state, setState] = useState<ReviewChatSnapshot>({ chat: null, available: false, loaded: false });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    nodeApi.providers.prReviewChat()
      .then(async (response) => {
        const payload = await response.json().catch(() => null);
        if (cancelled || !response.ok || !payload) return;
        const data = payload?.data ?? payload;
        const chat = data?.chat;
        setState({
          chat: chat && typeof chat.chatId === 'string' ? { chatId: chat.chatId, topic: String(chat.topic ?? '') } : null,
          available: data?.available === true,
          loaded: true,
        });
      })
      .catch(() => {
        // Without it the map just offers to set the chat.
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, nodeApi]);

  /** Sets the chat by name; resolves to the chats to pick from when several have that name. */
  const save = useCallback(async (topic: string, chatId?: string): Promise<PrReviewChat[] | null> => {
    setSaving(true);
    setError(null);
    try {
      const response = await nodeApi.providers.setPrReviewChat(topic, chatId);
      if (!response.ok) {
        setError(await readError(response));
        return null;
      }
      const payload = await response.json().catch(() => null);
      const data = payload?.data ?? payload;
      if (Array.isArray(data?.candidates) && data.candidates.length > 1) {
        return data.candidates.filter((item: unknown): item is PrReviewChat => Boolean(
          item && typeof (item as PrReviewChat).chatId === 'string',
        ));
      }
      if (data?.chat?.chatId) {
        setState((previous) => ({ ...previous, chat: { chatId: data.chat.chatId, topic: String(data.chat.topic ?? topic) }, loaded: true }));
      }
      return [];
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to set the review chat');
      return null;
    } finally {
      setSaving(false);
    }
  }, [nodeApi]);

  const clear = useCallback(async () => {
    setSaving(true);
    setError(null);
    try {
      const response = await nodeApi.providers.clearPrReviewChat();
      if (!response.ok) {
        setError(await readError(response));
        return;
      }
      setState((previous) => ({ ...previous, chat: null }));
    } finally {
      setSaving(false);
    }
  }, [nodeApi]);

  return { ...state, saving, error, save, clear };
}

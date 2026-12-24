import { prRegistryDb } from '@/modules/database/index.js';
import type {
  PrAutoDriveStatus,
  PrDeployStage,
  PrDriveProgress,
  PullRequestLiveStatus,
  SessionPullRequest,
  SessionPullRequestsLookup,
} from '@/shared/index.js';

import {
  databaseStateStore,
  enrichPullRequestsWithStatus,
  normalizeStatusLookupKey,
  type PullRequestStateStore,
} from './session-pull-requests.service.js';

/**
 * The owner's main node keeps the PRs every session on the owner's machines
 * reported (`pr-reporter.service.ts` on each machine, relayed by the Portal),
 * so a project's PR list is one lookup here instead of reading every
 * session's transcript on every machine. Statuses are refreshed when asked,
 * for a bounded number of PRs.
 */

export type ReportedDrive = SessionPullRequestsLookup['drives'][number];

type InspectStatus = (
  prUrl: string,
  opts: { cwd?: string; forceRefresh?: boolean },
) => Promise<{ status: PullRequestLiveStatus; title?: string } | null>;

export type ReportedSessionPrs = {
  sessionId: string;
  projectPath: string | null;
  pullRequests: SessionPullRequest[];
  drives: ReportedDrive[];
};

export type RegistryQueryResult = {
  sessions: Array<{ nodeId: string; sessionId: string; pullRequests: SessionPullRequest[]; drives: ReportedDrive[] }>;
  /** Per source machine: when it last reported, and since when it has reported all its sessions. */
  sources: Array<{ nodeId: string; reportedAt: string; completeAt: string | null }>;
};

const MAX_QUERY_LIVE_CHECKS = 20;
const QUERY_STATUS_CONCURRENCY = 8;
/** How long a query waits for live statuses; slower checks still finish and are remembered. */
const QUERY_STATUS_WAIT_MS = 1_500;
const REFRESH_STATUS_WAIT_MS = 8_000;
const MAX_REPORTED_SESSIONS = 500;
const MAX_SESSION_PRS = 200;
const MAX_SESSION_DRIVES = 50;
export const REGISTRY_SESSION_ID = /^[^\u0000-\u001f\u007f]{1,256}$/;
export const REGISTRY_NODE_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const STATES = new Set(['open', 'merged', 'closed', 'unknown']);
const DRIVE_STATUSES = new Set<PrAutoDriveStatus>(['watching', 'driving', 'waiting_approval', 'merged', 'closed', 'stopped', 'error']);
const REVIEW_STATES = new Set(['sent', 'already_posted', 'failed']);
const DEPLOY_STATUSES = new Set(['tracking', 'succeeded', 'failed', 'needs_human', 'stopped', 'error']);
const STAGE_STATES = new Set(['pending', 'in_progress', 'blocked', 'deployed', 'succeeded', 'failed', 'skipped']);
const E2E_STATES = new Set(['pending', 'running', 'passed', 'failed', 'skipped', 'n/a']);
const MAX_PROGRESS_STAGES = 16;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown, max: number): string | undefined =>
  (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined);
const count = (value: unknown): number => (Number.isSafeInteger(value) && (value as number) > 0 ? value as number : 0);
const isoTime = (value: unknown): string | undefined => {
  const time = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
};

function readStatus(value: unknown): PullRequestLiveStatus | undefined {
  if (!isRecord(value)) return undefined;
  const status: PullRequestLiveStatus = {
    state: STATES.has(value.state as string) ? value.state as PullRequestLiveStatus['state'] : 'unknown',
    isDraft: value.isDraft === true,
    hasConflicts: value.hasConflicts === true,
    ciPending: count(value.ciPending),
    ciFailed: count(value.ciFailed),
    ciPassed: count(value.ciPassed),
    unresolvedComments: count(value.unresolvedComments),
    approvalSatisfied: value.approvalSatisfied === true,
    autoMergeEnabled: value.autoMergeEnabled === true,
  };
  const approvalDetail = text(value.approvalDetail, 300);
  const mergeStatusDetail = text(value.mergeStatusDetail, 300);
  const checkedAt = isoTime(value.checkedAt);
  if (approvalDetail) status.approvalDetail = approvalDetail;
  if (mergeStatusDetail) status.mergeStatusDetail = mergeStatusDetail;
  const sourceBranch = text(value.sourceBranch, 250);
  if (sourceBranch) status.sourceBranch = sourceBranch;
  if (checkedAt) status.checkedAt = checkedAt;
  return status;
}

function readPullRequest(value: unknown): SessionPullRequest | null {
  if (!isRecord(value) || typeof value.url !== 'string' || !/^https?:\/\//i.test(value.url) || value.url.length > 2048) return null;
  if (value.platform !== 'github' && value.platform !== 'ado') return null;
  const pr: SessionPullRequest = { url: value.url.trim(), platform: value.platform, number: count(value.number) };
  const title = text(value.title, 500);
  const repository = text(value.repository, 300);
  const createdAt = isoTime(value.createdAt);
  const status = readStatus(value.status);
  if (title) pr.title = title;
  if (repository) pr.repository = repository;
  if (typeof value.isDraft === 'boolean') pr.isDraft = value.isDraft;
  if (createdAt) pr.createdAt = createdAt;
  if (status) pr.status = status;
  if (value.source === 'linked') pr.source = 'linked';
  return pr;
}

const httpUrl = (value: unknown): string | undefined =>
  (typeof value === 'string' && /^https?:\/\//i.test(value) && value.length <= 2048 ? value : undefined);

function readStage(value: unknown): PrDeployStage | null {
  const name = isRecord(value) ? text(value.name, 120) : undefined;
  if (!isRecord(value) || !name || !STAGE_STATES.has(value.state as string)) return null;
  const stage: PrDeployStage = { name, state: value.state as PrDeployStage['state'] };
  const detail = text(value.detail, 300);
  const url = httpUrl(value.url);
  if (E2E_STATES.has(value.e2e as string)) stage.e2e = value.e2e as PrDeployStage['e2e'];
  if (detail) stage.detail = detail;
  if (url) stage.url = url;
  return stage;
}

function readProgress(value: unknown): PrDriveProgress | undefined {
  if (!isRecord(value)) return undefined;
  const progress: PrDriveProgress = { wakeups: count(value.wakeups), maxWakeups: count(value.maxWakeups) };
  const detail = text(value.detail, 300);
  if (detail) progress.detail = detail;
  if (value.failed === true) progress.failed = true;
  const request = value.reviewRequest;
  if (isRecord(request) && REVIEW_STATES.has(request.state as string)) {
    const chatTopic = text(request.chatTopic, 200);
    const messageUrl = httpUrl(request.messageUrl);
    progress.reviewRequest = {
      state: request.state as NonNullable<PrDriveProgress['reviewRequest']>['state'],
      at: isoTime(request.at) ?? null,
      ...(chatTopic ? { chatTopic } : {}),
      ...(messageUrl ? { messageUrl } : {}),
      ...(request.again === true ? { again: true } : {}),
      ...(isoTime(request.remindedAt) ? { remindedAt: isoTime(request.remindedAt) } : {}),
    };
  }
  const deploy = value.deploy;
  if (isRecord(deploy) && DEPLOY_STATUSES.has(deploy.status as string)) {
    const summary = text(deploy.summary, 600);
    const reportedAt = isoTime(deploy.reportedAt);
    const endsAt = isoTime(deploy.endsAt);
    const markedDoneAt = isoTime(deploy.markedDoneAt);
    progress.deploy = {
      status: deploy.status as NonNullable<PrDriveProgress['deploy']>['status'],
      ...(summary ? { summary } : {}),
      stages: (Array.isArray(deploy.stages) ? deploy.stages.slice(0, MAX_PROGRESS_STAGES) : [])
        .map(readStage).filter((stage): stage is PrDeployStage => stage !== null),
      ...(reportedAt ? { reportedAt } : {}),
      ...(endsAt ? { endsAt } : {}),
      nextCheckAt: isoTime(deploy.nextCheckAt) ?? null,
      checks: count(deploy.checks),
      ...(markedDoneAt ? { markedDoneAt } : {}),
    };
  }
  return progress;
}

function readDrive(value: unknown): ReportedDrive | null {
  if (!isRecord(value) || typeof value.prUrl !== 'string' || value.prUrl.length > 2048) return null;
  if (!DRIVE_STATUSES.has(value.status as PrAutoDriveStatus)) return null;
  const worker = typeof value.workerSessionId === 'string' && REGISTRY_SESSION_ID.test(value.workerSessionId) ? value.workerSessionId : null;
  const progress = readProgress(value.progress);
  return { prUrl: value.prUrl, status: value.status as PrAutoDriveStatus, workerSessionId: worker, ...(progress ? { progress } : {}) };
}

/** A relayed report's sessions, keeping only known fields; throws on anything that is not a report. */
export function readReportedSessions(value: unknown): ReportedSessionPrs[] {
  if (!Array.isArray(value) || value.length > MAX_REPORTED_SESSIONS) {
    throw new Error(`sessions must list at most ${MAX_REPORTED_SESSIONS} sessions.`);
  }
  return value.map((entry) => {
    if (!isRecord(entry) || typeof entry.sessionId !== 'string' || !REGISTRY_SESSION_ID.test(entry.sessionId)) {
      throw new Error('Every session needs a valid sessionId.');
    }
    const pullRequests = Array.isArray(entry.pullRequests) ? entry.pullRequests.slice(0, MAX_SESSION_PRS) : [];
    const drives = Array.isArray(entry.drives) ? entry.drives.slice(0, MAX_SESSION_DRIVES) : [];
    return {
      sessionId: entry.sessionId,
      projectPath: text(entry.projectPath, 4096) ?? null,
      pullRequests: pullRequests.map(readPullRequest).filter((pr): pr is SessionPullRequest => pr !== null),
      drives: drives.map(readDrive).filter((drive): drive is ReportedDrive => drive !== null),
    };
  });
}

function readPayload(json: string): { pullRequests: SessionPullRequest[]; drives: ReportedDrive[] } {
  try {
    const value = JSON.parse(json) as { pullRequests?: unknown; drives?: unknown };
    return {
      pullRequests: Array.isArray(value.pullRequests) ? value.pullRequests as SessionPullRequest[] : [],
      drives: Array.isArray(value.drives) ? value.drives as ReportedDrive[] : [],
    };
  } catch {
    return { pullRequests: [], drives: [] };
  }
}

const checkedAtMs = (status?: PullRequestLiveStatus | null): number => {
  const time = Date.parse(status?.checkedAt ?? '');
  return Number.isFinite(time) ? time : -Infinity;
};

/** This node's stored statuses, unless a machine reported a more recent one. */
function statusStoreWith(reported: Map<string, { title: string | null; status: PullRequestLiveStatus }>): PullRequestStateStore {
  return {
    load: (keys) => {
      const stored = databaseStateStore.load(keys);
      for (const key of keys) {
        const fromReport = reported.get(key);
        if (fromReport && checkedAtMs(fromReport.status) > checkedAtMs(stored.get(key)?.status)) stored.set(key, fromReport);
      }
      return stored;
    },
    save: databaseStateStore.save,
  };
}

export const prRegistryService = {
  store(
    owner: string,
    sourceNodeId: string,
    sessions: ReportedSessionPrs[],
    options: { complete: boolean; reset: boolean; nowMs?: number },
  ): void {
    prRegistryDb.putSessions(
      owner,
      sourceNodeId,
      sessions.map((session) => ({
        sessionId: session.sessionId,
        projectPath: session.projectPath,
        payload: session.pullRequests.length || session.drives.length
          ? { pullRequests: session.pullRequests, drives: session.drives }
          : null,
      })),
      { nowMs: options.nowMs ?? Date.now(), complete: options.complete, reset: options.reset },
    );
  },

  /**
   * The sessions' reported PRs, with statuses as fresh as this node knows or
   * can check. With `createdAfter` / `createdBefore` (ms), only PRs first
   * created or linked in that window; undated ones are left out then. Open PRs
   * are checked first, newest first.
   */
  async query(
    owner: string,
    keys: Array<{ nodeId: string; sessionId: string }>,
    options: {
      includeStatus?: boolean;
      forceRefresh?: boolean;
      createdAfter?: number;
      createdBefore?: number;
      /** Tests check statuses their own way. */
      inspectStatus?: InspectStatus;
      statusWaitMs?: number;
    } = {},
  ): Promise<RegistryQueryResult> {
    let rows = prRegistryDb.getSessions(owner, keys).map((row) => ({
      nodeId: row.node_id,
      sessionId: row.session_id,
      ...readPayload(row.payload_json),
    }));

    // Status once per PR, however many sessions list it; titles only from the platform.
    const unique = new Map<string, SessionPullRequest>();
    const reported = new Map<string, { title: string | null; status: PullRequestLiveStatus }>();
    const firstCreated = new Map<string, number>();
    for (const row of rows) {
      for (const pr of row.pullRequests) {
        const key = normalizeStatusLookupKey(pr.url);
        if (!unique.has(key)) unique.set(key, { url: pr.url, platform: pr.platform, number: pr.number });
        const known = reported.get(key);
        if (pr.status && checkedAtMs(pr.status) > checkedAtMs(known?.status)) {
          reported.set(key, { title: pr.title ?? null, status: pr.status });
        }
        const created = Date.parse(pr.createdAt ?? '');
        const earliest = firstCreated.get(key);
        if (Number.isFinite(created) && (earliest === undefined || created < earliest)) firstCreated.set(key, created);
      }
    }
    const { createdAfter, createdBefore } = options;
    if (createdAfter !== undefined || createdBefore !== undefined) {
      const inWindow = (key: string) => {
        const created = firstCreated.get(key);
        return created !== undefined && (createdAfter === undefined || created >= createdAfter)
          && (createdBefore === undefined || created < createdBefore);
      };
      for (const key of unique.keys()) if (!inWindow(key)) unique.delete(key);
      rows = rows
        .map((row) => ({ ...row, pullRequests: row.pullRequests.filter((pr) => unique.has(normalizeStatusLookupKey(pr.url))) }))
        .filter((row) => row.pullRequests.length > 0);
    }
    const settled = (key: string) => {
      const state = reported.get(key)?.status.state;
      return state === 'merged' || state === 'closed' ? 1 : 0;
    };
    const ordered = [...unique.entries()]
      .sort(([a], [b]) => settled(a) - settled(b) || (firstCreated.get(b) ?? 0) - (firstCreated.get(a) ?? 0))
      .map(([, pr]) => pr);
    const enriched = await enrichPullRequestsWithStatus(ordered, {
      includeStatus: options.includeStatus,
      forceRefresh: options.forceRefresh,
      maxLiveChecks: MAX_QUERY_LIVE_CHECKS,
      concurrency: QUERY_STATUS_CONCURRENCY,
      waitMs: options.statusWaitMs ?? (options.forceRefresh ? REFRESH_STATUS_WAIT_MS : QUERY_STATUS_WAIT_MS),
      states: statusStoreWith(reported),
      ...(options.inspectStatus ? { inspectStatus: options.inspectStatus } : {}),
    });
    const statusByKey = new Map(enriched.map((pr) => [normalizeStatusLookupKey(pr.url), pr]));

    return {
      sessions: rows.map((row) => ({
        ...row,
        pullRequests: row.pullRequests.map((pr) => {
          const known = statusByKey.get(normalizeStatusLookupKey(pr.url));
          if (!known?.status) return pr;
          return {
            ...pr,
            ...(known.title ? { title: known.title } : {}),
            status: known.status,
            isDraft: known.status.isDraft,
          };
        }),
      })),
      sources: prRegistryDb.getSources(owner).map((source) => ({
        nodeId: source.node_id,
        reportedAt: new Date(source.reported_at).toISOString(),
        completeAt: source.complete_at === null ? null : new Date(source.complete_at).toISOString(),
      })),
    };
  },
};

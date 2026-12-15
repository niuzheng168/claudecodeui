import { prRegistryDb } from '@/modules/database/index.js';
import type {
  PrAutoDriveStatus,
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
const MAX_REPORTED_SESSIONS = 500;
const MAX_SESSION_PRS = 200;
const MAX_SESSION_DRIVES = 50;
export const REGISTRY_SESSION_ID = /^[^\u0000-\u001f\u007f]{1,256}$/;
export const REGISTRY_NODE_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const STATES = new Set(['open', 'merged', 'closed', 'unknown']);
const DRIVE_STATUSES = new Set<PrAutoDriveStatus>(['watching', 'driving', 'waiting_approval', 'merged', 'closed', 'stopped', 'error']);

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

function readDrive(value: unknown): ReportedDrive | null {
  if (!isRecord(value) || typeof value.prUrl !== 'string' || value.prUrl.length > 2048) return null;
  if (!DRIVE_STATUSES.has(value.status as PrAutoDriveStatus)) return null;
  const worker = typeof value.workerSessionId === 'string' && REGISTRY_SESSION_ID.test(value.workerSessionId) ? value.workerSessionId : null;
  return { prUrl: value.prUrl, status: value.status as PrAutoDriveStatus, workerSessionId: worker };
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

  /** The sessions' reported PRs, with statuses as fresh as this node knows or can check. */
  async query(
    owner: string,
    keys: Array<{ nodeId: string; sessionId: string }>,
    options: {
      includeStatus?: boolean;
      forceRefresh?: boolean;
      /** Tests check statuses their own way. */
      inspectStatus?: InspectStatus;
    } = {},
  ): Promise<RegistryQueryResult> {
    const rows = prRegistryDb.getSessions(owner, keys).map((row) => ({
      nodeId: row.node_id,
      sessionId: row.session_id,
      ...readPayload(row.payload_json),
    }));

    // Status once per PR, however many sessions list it; titles only from the platform.
    const unique = new Map<string, SessionPullRequest>();
    const reported = new Map<string, { title: string | null; status: PullRequestLiveStatus }>();
    for (const row of rows) {
      for (const pr of row.pullRequests) {
        const key = normalizeStatusLookupKey(pr.url);
        if (!unique.has(key)) unique.set(key, { url: pr.url, platform: pr.platform, number: pr.number });
        const known = reported.get(key);
        if (pr.status && checkedAtMs(pr.status) > checkedAtMs(known?.status)) {
          reported.set(key, { title: pr.title ?? null, status: pr.status });
        }
      }
    }
    const enriched = await enrichPullRequestsWithStatus([...unique.values()], {
      includeStatus: options.includeStatus,
      forceRefresh: options.forceRefresh,
      maxLiveChecks: MAX_QUERY_LIVE_CHECKS,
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

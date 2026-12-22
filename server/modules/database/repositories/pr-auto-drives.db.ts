import { randomUUID } from 'node:crypto';

import { getConnection } from '@/modules/database/connection.js';
import type {
  PrAutoDriveConfig,
  PrAutoDriveStatus,
  PrAutoDriveSummary,
  PrDeployReport,
  PrDeployStatus,
  PullRequestPlatform,
} from '@/shared/index.js';

/** Which kind of turn the drive's background worker session is running: fixing the PR or checking the rollout. */
export type PrAutoDriveWorkerTurn = 'pr' | 'deploy';

/** Whether the Teams review request went out: sent by this drive, already in the chat, or failing. */
export type PrReviewRequestRowState = 'sent' | 'already_posted' | 'failed';

export type PrAutoDriveRow = {
  id: string;
  user_id: number;
  session_id: string;
  pr_url: string;
  platform: PullRequestPlatform;
  pr_number: number;
  repository: string | null;
  title: string | null;
  status: PrAutoDriveStatus;
  config_json: string;
  wakeups: number;
  max_wakeups: number;
  last_head_sha: string | null;
  last_fingerprint: string | null;
  last_checked_at: string | null;
  last_wakeup_at: string | null;
  last_summary_json: string | null;
  last_error: string | null;
  worker_session_id: string | null;
  worker_turn: PrAutoDriveWorkerTurn | null;
  worker_turn_at: string | null;
  merge_commit_sha: string | null;
  deploy_status: PrDeployStatus | null;
  deploy_report_json: string | null;
  deploy_wakeups: number;
  deploy_failures: number;
  deploy_started_at: string | null;
  deploy_next_check_at: string | null;
  /** When the user said the rollout is done; its rings stay as they were last reported. */
  deploy_marked_done_at: string | null;
  review_request_state: PrReviewRequestRowState | null;
  review_request_at: string | null;
  review_request_json: string | null;
  created_at: string;
  updated_at: string;
};

const COLUMNS = [
  'id',
  'user_id',
  'session_id',
  'pr_url',
  'platform',
  'pr_number',
  'repository',
  'title',
  'status',
  'config_json',
  'wakeups',
  'max_wakeups',
  'last_head_sha',
  'last_fingerprint',
  'last_checked_at',
  'last_wakeup_at',
  'last_summary_json',
  'last_error',
  'worker_session_id',
  'worker_turn',
  'worker_turn_at',
  'merge_commit_sha',
  'deploy_status',
  'deploy_report_json',
  'deploy_wakeups',
  'deploy_failures',
  'deploy_started_at',
  'deploy_next_check_at',
  'deploy_marked_done_at',
  'review_request_state',
  'review_request_at',
  'review_request_json',
  'created_at',
  'updated_at',
].join(', ');

/** Rows the poller still works on: an unfinished PR, or a merged one whose rollout it is following. */
const ACTIVE_WHERE = `(status IN ('watching', 'driving', 'waiting_approval') OR deploy_status = 'tracking')`;

export const ACTIVE_PR_AUTO_DRIVE_STATUSES: readonly PrAutoDriveStatus[] = [
  'watching',
  'driving',
  'waiting_approval',
];

export const prAutoDrivesDb = {
  upsertStart(input: {
    userId: number;
    sessionId: string;
    prUrl: string;
    platform: PullRequestPlatform;
    prNumber: number;
    repository?: string | null;
    title?: string | null;
    config: PrAutoDriveConfig;
    maxWakeups: number;
  }): PrAutoDriveRow {
    const db = getConnection();
    const existing = db
      .prepare(`SELECT ${COLUMNS} FROM pr_auto_drives WHERE session_id = ? AND pr_url = ?`)
      .get(input.sessionId, input.prUrl) as PrAutoDriveRow | undefined;

    if (existing) {
      // A restart keeps the worker session, so the same conversation carries on.
      // Asking for deployment tracking again starts it over once the PR is merged.
      // A review request that failed is tried again; one that was sent stays sent.
      db.prepare(
        `UPDATE pr_auto_drives
         SET user_id = ?,
             platform = ?,
             pr_number = ?,
             repository = COALESCE(?, repository),
             title = COALESCE(?, title),
             status = 'watching',
             config_json = ?,
             wakeups = 0,
             max_wakeups = ?,
             last_fingerprint = NULL,
             last_error = NULL,
             deploy_status = CASE WHEN ? THEN NULL ELSE deploy_status END,
             deploy_wakeups = CASE WHEN ? THEN 0 ELSE deploy_wakeups END,
             deploy_failures = CASE WHEN ? THEN 0 ELSE deploy_failures END,
             deploy_next_check_at = CASE WHEN ? THEN NULL ELSE deploy_next_check_at END,
             deploy_marked_done_at = CASE WHEN ? THEN NULL ELSE deploy_marked_done_at END,
             review_request_state = CASE WHEN review_request_state = 'failed' THEN NULL ELSE review_request_state END,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
      ).run(
        input.userId,
        input.platform,
        input.prNumber,
        input.repository ?? null,
        input.title ?? null,
        JSON.stringify(input.config),
        input.maxWakeups,
        ...Array(5).fill(input.config.trackDeployment ? 1 : 0),
        existing.id,
      );
      return db.prepare(`SELECT ${COLUMNS} FROM pr_auto_drives WHERE id = ?`).get(existing.id) as PrAutoDriveRow;
    }

    const id = randomUUID();
    db.prepare(
      `INSERT INTO pr_auto_drives (
         id, user_id, session_id, pr_url, platform, pr_number, repository, title,
         status, config_json, wakeups, max_wakeups
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'watching', ?, 0, ?)`,
    ).run(
      id,
      input.userId,
      input.sessionId,
      input.prUrl,
      input.platform,
      input.prNumber,
      input.repository ?? null,
      input.title ?? null,
      JSON.stringify(input.config),
      input.maxWakeups,
    );
    return db.prepare(`SELECT ${COLUMNS} FROM pr_auto_drives WHERE id = ?`).get(id) as PrAutoDriveRow;
  },

  getById(id: string): PrAutoDriveRow | null {
    return (
      getConnection()
        .prepare(`SELECT ${COLUMNS} FROM pr_auto_drives WHERE id = ?`)
        .get(id) as PrAutoDriveRow | undefined
    ) ?? null;
  },

  getBySessionAndPrUrl(sessionId: string, prUrl: string): PrAutoDriveRow | null {
    return (
      getConnection()
        .prepare(`SELECT ${COLUMNS} FROM pr_auto_drives WHERE session_id = ? AND pr_url = ?`)
        .get(sessionId, prUrl) as PrAutoDriveRow | undefined
    ) ?? null;
  },

  listForSession(sessionId: string): PrAutoDriveRow[] {
    return getConnection()
      .prepare(
        `SELECT ${COLUMNS} FROM pr_auto_drives
         WHERE session_id = ?
         ORDER BY updated_at DESC, rowid DESC`,
      )
      .all(sessionId) as PrAutoDriveRow[];
  },

  listForSessions(sessionIds: string[]): PrAutoDriveRow[] {
    if (sessionIds.length === 0) return [];
    const select = getConnection().prepare(
      `SELECT ${COLUMNS} FROM pr_auto_drives WHERE session_id = ? ORDER BY updated_at DESC, rowid DESC`,
    );
    return [...new Set(sessionIds)].flatMap((sessionId) => select.all(sessionId) as PrAutoDriveRow[]);
  },

  listActive(): PrAutoDriveRow[] {
    return getConnection()
      .prepare(
        `SELECT ${COLUMNS} FROM pr_auto_drives
         WHERE ${ACTIVE_WHERE}
         ORDER BY COALESCE(last_checked_at, '') ASC, updated_at ASC`,
      )
      .all() as PrAutoDriveRow[];
  },

  /** The drive whose background worker is this session, if any. */
  getByWorkerSessionId(workerSessionId: string): PrAutoDriveRow | null {
    return (
      getConnection()
        .prepare(`SELECT ${COLUMNS} FROM pr_auto_drives WHERE worker_session_id = ? ORDER BY updated_at DESC LIMIT 1`)
        .get(workerSessionId) as PrAutoDriveRow | undefined
    ) ?? null;
  },

  /** The most recent deployment map a worker wrote for this repository, for its next deployment check. */
  findLatestDeployMap(repository: string, excludeId: string): string | null {
    const rows = getConnection()
      .prepare(
        `SELECT deploy_report_json FROM pr_auto_drives
         WHERE repository = ? AND id != ? AND deploy_report_json IS NOT NULL
         ORDER BY updated_at DESC
         LIMIT 10`,
      )
      .all(repository, excludeId) as Array<{ deploy_report_json: string }>;
    for (const row of rows) {
      try {
        const map = (JSON.parse(row.deploy_report_json) as Partial<PrDeployReport>).map;
        if (typeof map === 'string' && map.trim()) return map;
      } catch {
        // A damaged report has no map to offer.
      }
    }
    return null;
  },

  /** The latest review request another drive of the same PR got into the chat, if any. */
  findSentReviewRequest(prUrl: string, excludeId: string): PrAutoDriveRow | null {
    return (
      getConnection()
        .prepare(
          `SELECT ${COLUMNS} FROM pr_auto_drives
           WHERE lower(pr_url) = lower(?) AND id != ? AND review_request_state IN ('sent', 'already_posted')
           ORDER BY review_request_at DESC
           LIMIT 1`,
        )
        .get(prUrl, excludeId) as PrAutoDriveRow | undefined
    ) ?? null;
  },

  /** Stops PR driving and rollout tracking, also a rollout that waits for the user or got stuck; a merged PR stays merged. */
  stop(sessionId: string, prUrl?: string): PrAutoDriveRow[] {
    const db = getConnection();
    const matches = prUrl
      ? (db
        .prepare(`SELECT ${COLUMNS} FROM pr_auto_drives WHERE session_id = ? AND pr_url = ?`)
        .all(sessionId, prUrl) as PrAutoDriveRow[])
      : (db
        .prepare(
          `SELECT ${COLUMNS} FROM pr_auto_drives
           WHERE session_id = ? AND ${ACTIVE_WHERE}`,
        )
        .all(sessionId) as PrAutoDriveRow[]);

    if (matches.length === 0) {
      return [];
    }

    const update = db.prepare(
      `UPDATE pr_auto_drives
       SET status = CASE WHEN status IN ('merged', 'closed') THEN status ELSE 'stopped' END,
           deploy_status = CASE WHEN deploy_status IN ('tracking', 'needs_human', 'failed', 'error') THEN 'stopped' ELSE deploy_status END,
           deploy_next_check_at = NULL,
           worker_turn = NULL,
           last_error = NULL,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
    );
    const select = db.prepare(`SELECT ${COLUMNS} FROM pr_auto_drives WHERE id = ?`);
    const updated: PrAutoDriveRow[] = [];
    for (const row of matches) {
      update.run(row.id);
      const next = select.get(row.id) as PrAutoDriveRow | undefined;
      if (next) updated.push(next);
    }
    return updated;
  },

  updateInspection(
    id: string,
    patch: {
      status?: PrAutoDriveStatus;
      title?: string | null;
      repository?: string | null;
      lastHeadSha?: string | null;
      lastFingerprint?: string | null;
      lastCheckedAt?: string;
      lastWakeupAt?: string;
      incrementWakeups?: boolean;
      lastSummary?: PrAutoDriveSummary | null;
      lastError?: string | null;
      workerSessionId?: string | null;
      workerTurn?: PrAutoDriveWorkerTurn | null;
      workerTurnAt?: string | null;
      mergeCommitSha?: string | null;
      deployStatus?: PrDeployStatus | null;
      deployReport?: PrDeployReport | null;
      incrementDeployWakeups?: boolean;
      deployFailures?: number;
      deployStartedAt?: string | null;
      deployNextCheckAt?: string | null;
      deployMarkedDoneAt?: string | null;
      config?: PrAutoDriveConfig;
      reviewRequestState?: PrReviewRequestRowState | null;
      reviewRequestAt?: string | null;
      reviewRequestJson?: string | null;
    },
  ): PrAutoDriveRow | null {
    const db = getConnection();
    const assignments: string[] = [];
    const values: unknown[] = [];
    const set = (column: string, value: unknown) => {
      if (value === undefined) return;
      assignments.push(`${column} = ?`);
      values.push(value);
    };

    set('status', patch.status);
    set('title', patch.title);
    set('repository', patch.repository);
    set('last_head_sha', patch.lastHeadSha);
    set('last_fingerprint', patch.lastFingerprint);
    set('last_checked_at', patch.lastCheckedAt);
    set('last_wakeup_at', patch.lastWakeupAt);
    if (patch.incrementWakeups) assignments.push('wakeups = wakeups + 1');
    set('last_summary_json', patch.lastSummary === undefined ? undefined : (patch.lastSummary ? JSON.stringify(patch.lastSummary) : null));
    set('last_error', patch.lastError);
    set('worker_session_id', patch.workerSessionId);
    set('worker_turn', patch.workerTurn);
    set('worker_turn_at', patch.workerTurnAt);
    set('merge_commit_sha', patch.mergeCommitSha);
    set('deploy_status', patch.deployStatus);
    set('deploy_report_json', patch.deployReport === undefined ? undefined : (patch.deployReport ? JSON.stringify(patch.deployReport) : null));
    if (patch.incrementDeployWakeups) assignments.push('deploy_wakeups = deploy_wakeups + 1');
    set('deploy_failures', patch.deployFailures);
    set('deploy_started_at', patch.deployStartedAt);
    set('deploy_next_check_at', patch.deployNextCheckAt);
    set('deploy_marked_done_at', patch.deployMarkedDoneAt);
    set('config_json', patch.config === undefined ? undefined : JSON.stringify(patch.config));
    set('review_request_state', patch.reviewRequestState);
    set('review_request_at', patch.reviewRequestAt);
    set('review_request_json', patch.reviewRequestJson);
    assignments.push('updated_at = CURRENT_TIMESTAMP');

    db.prepare(`UPDATE pr_auto_drives SET ${assignments.join(', ')} WHERE id = ?`).run(...values, id);
    return (db.prepare(`SELECT ${COLUMNS} FROM pr_auto_drives WHERE id = ?`).get(id) as PrAutoDriveRow | undefined) ?? null;
  },
};

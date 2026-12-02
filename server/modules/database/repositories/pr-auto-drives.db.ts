import { randomUUID } from 'node:crypto';

import { getConnection } from '@/modules/database/connection.js';
import type { PrAutoDriveConfig, PrAutoDriveStatus, PrAutoDriveSummary, PullRequestPlatform } from '@/shared/index.js';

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
  'created_at',
  'updated_at',
].join(', ');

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

  listActive(): PrAutoDriveRow[] {
    return getConnection()
      .prepare(
        `SELECT ${COLUMNS} FROM pr_auto_drives
         WHERE status IN ('watching', 'driving', 'waiting_approval')
         ORDER BY COALESCE(last_checked_at, '') ASC, updated_at ASC`,
      )
      .all() as PrAutoDriveRow[];
  },

  stop(sessionId: string, prUrl?: string): PrAutoDriveRow[] {
    const db = getConnection();
    const matches = prUrl
      ? (db
        .prepare(`SELECT ${COLUMNS} FROM pr_auto_drives WHERE session_id = ? AND pr_url = ?`)
        .all(sessionId, prUrl) as PrAutoDriveRow[])
      : (db
        .prepare(
          `SELECT ${COLUMNS} FROM pr_auto_drives
           WHERE session_id = ? AND status IN ('watching', 'driving', 'waiting_approval')`,
        )
        .all(sessionId) as PrAutoDriveRow[]);

    if (matches.length === 0) {
      return [];
    }

    const update = db.prepare(
      `UPDATE pr_auto_drives
       SET status = 'stopped',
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
    },
  ): PrAutoDriveRow | null {
    const db = getConnection();
    const current = db.prepare(`SELECT ${COLUMNS} FROM pr_auto_drives WHERE id = ?`).get(id) as PrAutoDriveRow | undefined;
    if (!current) {
      return null;
    }

    const nextStatus = patch.status ?? current.status;
    const nextTitle = patch.title !== undefined ? patch.title : current.title;
    const nextRepo = patch.repository !== undefined ? patch.repository : current.repository;
    const nextHeadSha = patch.lastHeadSha !== undefined ? patch.lastHeadSha : current.last_head_sha;
    const nextFingerprint = patch.lastFingerprint !== undefined ? patch.lastFingerprint : current.last_fingerprint;
    const nextCheckedAt = patch.lastCheckedAt ?? current.last_checked_at;
    const nextWakeupAt = patch.lastWakeupAt ?? current.last_wakeup_at;
    const nextWakeups = patch.incrementWakeups ? current.wakeups + 1 : current.wakeups;
    const nextSummaryJson = patch.lastSummary !== undefined
      ? (patch.lastSummary ? JSON.stringify(patch.lastSummary) : null)
      : current.last_summary_json;
    const nextError = patch.lastError !== undefined ? patch.lastError : current.last_error;

    db.prepare(
      `UPDATE pr_auto_drives
       SET status = ?,
           title = ?,
           repository = ?,
           last_head_sha = ?,
           last_fingerprint = ?,
           last_checked_at = ?,
           last_wakeup_at = ?,
           wakeups = ?,
           last_summary_json = ?,
           last_error = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
    ).run(
      nextStatus,
      nextTitle,
      nextRepo,
      nextHeadSha,
      nextFingerprint,
      nextCheckedAt,
      nextWakeupAt,
      nextWakeups,
      nextSummaryJson,
      nextError,
      id,
    );

    return (db.prepare(`SELECT ${COLUMNS} FROM pr_auto_drives WHERE id = ?`).get(id) as PrAutoDriveRow | undefined) ?? null;
  },
};

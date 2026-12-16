import { getConnection } from '@/modules/database/connection.js';

export type PrReportOutboxRow = {
  session_id: string;
  dirty_at: number | null;
  changed_at: number | null;
  reported_hash: string | null;
  /** Whether the session is still in `sessions`; a deleted one is reported as having no PRs. */
  present: 0 | 1;
};

const MARK = `dirty_at = COALESCE(pr_report_outbox.dirty_at, excluded.dirty_at), changed_at = excluded.changed_at`;

/** This node's sessions whose PRs still have to reach the main node. */
export const prReportOutboxDb = {
  /**
   * Marks sessions that may have changed: new ones, ones active since they
   * were last looked at, and deleted ones that had PRs reported.
   */
  sweep(nowMs: number): number {
    const db = getConnection();
    return db.transaction(() => {
      let marked = db.prepare(
        `INSERT INTO pr_report_outbox (session_id, dirty_at, changed_at, seen_updated_at)
         SELECT s.session_id, ?, ?, s.updated_at FROM sessions s
         WHERE s.is_ephemeral = 0
         ON CONFLICT(session_id) DO UPDATE SET ${MARK}, seen_updated_at = excluded.seen_updated_at
         WHERE pr_report_outbox.seen_updated_at IS NOT excluded.seen_updated_at`,
      ).run(nowMs, nowMs).changes;
      marked += db.prepare(
        `UPDATE pr_report_outbox SET dirty_at = ?, changed_at = ?
         WHERE dirty_at IS NULL AND reported_hash IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.session_id = pr_report_outbox.session_id)`,
      ).run(nowMs, nowMs).changes;
      // Deleted sessions with nothing reported are forgotten.
      db.prepare(
        `DELETE FROM pr_report_outbox WHERE reported_hash IS NULL AND dirty_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.session_id = pr_report_outbox.session_id)`,
      ).run();
      return marked;
    })();
  },

  /** Marks sessions changed by hand (a link, an Auto-Land drive); `immediate` skips the quiet period. */
  markDirty(sessionIds: string[], nowMs: number, immediate = false): void {
    if (sessionIds.length === 0) return;
    const db = getConnection();
    const upsert = db.prepare(
      `INSERT INTO pr_report_outbox (session_id, dirty_at, changed_at) VALUES (?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET ${MARK}`,
    );
    db.transaction(() => {
      for (const id of new Set(sessionIds)) upsert.run(id, nowMs, immediate ? 0 : nowMs);
    })();
  },

  /** PRs are now read from transcripts differently: every session is looked at again once it is quiet. */
  markAllDirty(nowMs: number): number {
    return getConnection()
      .prepare('UPDATE pr_report_outbox SET dirty_at = COALESCE(dirty_at, ?), changed_at = COALESCE(changed_at, ?)')
      .run(nowMs, nowMs).changes;
  },

  /** Dirty sessions quiet since `quietSince`, or dirty since `overdueSince` however busy, oldest first. */
  listDue(quietSince: number, overdueSince: number, limit: number): PrReportOutboxRow[] {
    return getConnection()
      .prepare(
        `SELECT o.session_id, o.dirty_at, o.changed_at, o.reported_hash,
                EXISTS (SELECT 1 FROM sessions s WHERE s.session_id = o.session_id) AS present
         FROM pr_report_outbox o
         WHERE o.dirty_at IS NOT NULL AND (o.changed_at <= ? OR o.dirty_at <= ?)
         ORDER BY o.dirty_at ASC LIMIT ?`,
      )
      .all(quietSince, overdueSince, limit) as PrReportOutboxRow[];
  },

  countDirty(): number {
    return (getConnection().prepare('SELECT COUNT(*) AS n FROM pr_report_outbox WHERE dirty_at IS NOT NULL').get() as { n: number }).n;
  },

  /**
   * Records what was reported (`hash`, null for nothing), and that the session
   * is done unless it changed again meanwhile; a deleted session is forgotten.
   */
  settle(row: Pick<PrReportOutboxRow, 'session_id' | 'changed_at' | 'present'>, hash: string | null, nowMs: number): void {
    const db = getConnection();
    if (!row.present) {
      db.prepare('DELETE FROM pr_report_outbox WHERE session_id = ? AND changed_at IS ?').run(row.session_id, row.changed_at);
      return;
    }
    db.prepare(
      `UPDATE pr_report_outbox
       SET reported_hash = ?, reported_at = ?,
           dirty_at = CASE WHEN changed_at IS ? THEN NULL ELSE dirty_at END,
           changed_at = CASE WHEN changed_at IS ? THEN NULL ELSE changed_at END
       WHERE session_id = ?`,
    ).run(hash, nowMs, row.changed_at, row.changed_at, row.session_id);
  },

  /** A new main node has none of this node's reports: every session with PRs goes again, right away. */
  forgetReported(nowMs: number): number {
    return getConnection()
      .prepare(
        `UPDATE pr_report_outbox
         SET reported_hash = NULL, dirty_at = COALESCE(dirty_at, ?), changed_at = 0
         WHERE reported_hash IS NOT NULL`,
      )
      .run(nowMs).changes;
  },
};

export type PrRegistrySessionRow = { node_id: string; session_id: string; payload_json: string; reported_at: number };
export type PrRegistrySourceRow = { node_id: string; reported_at: number; complete_at: number | null };

/** On the main node: what each source node reported about its sessions' PRs. */
export const prRegistryDb = {
  /**
   * Stores reported sessions; one with nothing to list is removed. `reset`
   * drops what the source reported before (it reports everything again);
   * `complete` records that it has now reported every session.
   */
  putSessions(
    owner: string,
    nodeId: string,
    sessions: Array<{ sessionId: string; projectPath: string | null; payload: unknown | null }>,
    options: { nowMs: number; complete: boolean; reset: boolean },
  ): void {
    const db = getConnection();
    const upsert = db.prepare(
      `INSERT INTO pr_registry_sessions (owner, node_id, session_id, project_path, payload_json, reported_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(owner, node_id, session_id) DO UPDATE SET
         project_path = excluded.project_path, payload_json = excluded.payload_json, reported_at = excluded.reported_at`,
    );
    const remove = db.prepare('DELETE FROM pr_registry_sessions WHERE owner = ? AND node_id = ? AND session_id = ?');
    const source = db.prepare(
      `INSERT INTO pr_registry_sources (owner, node_id, reported_at, complete_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(owner, node_id) DO UPDATE SET
         reported_at = excluded.reported_at,
         complete_at = COALESCE(pr_registry_sources.complete_at, excluded.complete_at)`,
    );
    db.transaction(() => {
      if (options.reset) {
        db.prepare('DELETE FROM pr_registry_sessions WHERE owner = ? AND node_id = ?').run(owner, nodeId);
        db.prepare('DELETE FROM pr_registry_sources WHERE owner = ? AND node_id = ?').run(owner, nodeId);
      }
      for (const session of sessions) {
        if (session.payload === null) remove.run(owner, nodeId, session.sessionId);
        else upsert.run(owner, nodeId, session.sessionId, session.projectPath, JSON.stringify(session.payload), options.nowMs);
      }
      source.run(owner, nodeId, options.nowMs, options.complete ? options.nowMs : null);
    })();
  },

  getSessions(owner: string, keys: Array<{ nodeId: string; sessionId: string }>): PrRegistrySessionRow[] {
    const select = getConnection().prepare(
      'SELECT node_id, session_id, payload_json, reported_at FROM pr_registry_sessions WHERE owner = ? AND node_id = ? AND session_id = ?',
    );
    const rows: PrRegistrySessionRow[] = [];
    for (const key of keys) {
      const row = select.get(owner, key.nodeId, key.sessionId) as PrRegistrySessionRow | undefined;
      if (row) rows.push(row);
    }
    return rows;
  },

  getSources(owner: string): PrRegistrySourceRow[] {
    return getConnection()
      .prepare('SELECT node_id, reported_at, complete_at FROM pr_registry_sources WHERE owner = ?')
      .all(owner) as PrRegistrySourceRow[];
  },
};

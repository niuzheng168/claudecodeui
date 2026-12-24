import { getConnection } from '@/modules/database/connection.js';

export type ActivitySessionChangeKind = 'archived' | 'restored' | 'deleted';

/** The latest archive, restore or deletion of one session the Portal has not taken yet. */
export type ActivitySessionChange = {
  sessionId: string;
  provider: 'claude' | 'codex' | 'copilot';
  change: ActivitySessionChangeKind;
  /** Grows with every change of the session, so a newer one is not acknowledged by an older report. */
  revision: number;
};

const initialized = new WeakSet<object>();

/**
 * The activity reporter's outbox of Claude, Codex and Copilot sessions archived,
 * restored or deleted here, so the Codey Portal's overview stops listing a
 * session put away (docs/codey-project-overview-design.md §4.1). SQL triggers
 * catch every way it happens: the session menu, Claude Desktop's archive, a
 * running turn restoring one, a transcript gone, a project deleted. Only the
 * latest change of each session is kept, until the Portal has it.
 */
export const activityChangesDb = {
  initialize(): void {
    const db = getConnection();
    if (initialized.has(db)) return;
    // Triggers go with the sessions table when a migration rebuilds it, so they are made on every start.
    db.exec(`CREATE TABLE IF NOT EXISTS activity_session_changes (
        session_id TEXT PRIMARY KEY, provider TEXT NOT NULL,
        change TEXT NOT NULL CHECK (change IN ('archived', 'restored', 'deleted')), revision INTEGER NOT NULL
      );
      DROP TRIGGER IF EXISTS activity_session_archive;
      CREATE TRIGGER activity_session_archive AFTER UPDATE OF isArchived ON sessions
      WHEN OLD.isArchived <> NEW.isArchived AND NEW.is_ephemeral = 0 AND NEW.provider IN ('claude', 'codex', 'copilot')
        AND (NEW.isArchived = 1 OR NOT EXISTS (SELECT 1 FROM projects p WHERE p.project_path = NEW.project_path AND p.isArchived = 1)) BEGIN
        INSERT INTO activity_session_changes (session_id, provider, change, revision)
          VALUES (NEW.session_id, NEW.provider, CASE WHEN NEW.isArchived THEN 'archived' ELSE 'restored' END, 1)
          ON CONFLICT (session_id) DO UPDATE SET provider = excluded.provider, change = excluded.change, revision = revision + 1;
      END;
      DROP TRIGGER IF EXISTS activity_project_archive;
      CREATE TRIGGER activity_project_archive AFTER UPDATE OF isArchived ON projects
      WHEN OLD.isArchived <> NEW.isArchived BEGIN
        INSERT INTO activity_session_changes (session_id, provider, change, revision)
          SELECT s.session_id, s.provider, CASE WHEN NEW.isArchived THEN 'archived' ELSE 'restored' END, 1
          FROM sessions s
          WHERE s.project_path = NEW.project_path
            AND s.isArchived = 0
            AND s.is_ephemeral = 0
            AND s.provider IN ('claude', 'codex', 'copilot')
          ON CONFLICT (session_id) DO UPDATE SET provider = excluded.provider, change = excluded.change, revision = revision + 1;
      END;
      DROP TRIGGER IF EXISTS activity_session_delete;
      CREATE TRIGGER activity_session_delete AFTER DELETE ON sessions
      WHEN OLD.is_ephemeral = 0 AND OLD.provider IN ('claude', 'codex', 'copilot') BEGIN
        INSERT INTO activity_session_changes (session_id, provider, change, revision)
          VALUES (OLD.session_id, OLD.provider, 'deleted', 1)
          ON CONFLICT (session_id) DO UPDATE SET provider = excluded.provider, change = 'deleted', revision = revision + 1;
      END;
      DROP TRIGGER IF EXISTS activity_session_return;
      CREATE TRIGGER activity_session_return AFTER INSERT ON sessions
      WHEN NEW.is_ephemeral = 0 BEGIN
        UPDATE activity_session_changes
          SET change = CASE WHEN NEW.isArchived THEN 'archived' ELSE 'restored' END, revision = revision + 1
          WHERE session_id = NEW.session_id AND change = 'deleted';
      END;`);
    initialized.add(db);
  },

  /** Changes the Portal does not have yet, oldest first. */
  pending(limit: number): ActivitySessionChange[] {
    this.initialize();
    return getConnection().prepare(`SELECT session_id AS sessionId, provider, change, revision
      FROM activity_session_changes ORDER BY rowid LIMIT ?`).all(limit) as ActivitySessionChange[];
  },

  /** The Portal has these; a session changed again since keeps its newer change. */
  acknowledge(changes: Array<Pick<ActivitySessionChange, 'sessionId' | 'revision'>>): void {
    const db = getConnection();
    const remove = db.prepare('DELETE FROM activity_session_changes WHERE session_id = ? AND revision = ?');
    db.transaction(() => {
      for (const change of changes) remove.run(change.sessionId, change.revision);
    })();
  },
};

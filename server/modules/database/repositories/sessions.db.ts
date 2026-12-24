import { getConnection } from '@/modules/database/connection.js';
import { projectsDb } from '@/modules/database/repositories/projects.db.js';
import { normalizeProjectPath } from '@/shared/index.js';
import type { ClearedContextSegment, SessionForkAncestor } from '@/shared/index.js';

type SessionRow = {
  session_id: string;
  provider: string;
  provider_session_id: string | null;
  project_path: string | null;
  jsonl_path: string | null;
  custom_name: string | null;
  /** Only explicit Codey renames are user-owned; generated/imported names are automatic. */
  custom_name_source: 'auto' | 'user';
  /** Original pre-provenance Codex title, retained for upgrade recovery only. */
  legacy_custom_name: string | null;
  /** Model this session runs with; NULL until the app records one for it. */
  model: string | null;
  /** Reasoning effort this session runs with; NULL until the app records one. */
  effort: string | null;
  /** Permission mode this session runs with; NULL until the app records one. */
  permission_mode: string | null;
  /** The app session this one was branched from; NULL unless it is a fork. */
  forked_from_session_id: string | null;
  /** Canonical parent session id for nested display & cascading archive; NULL when top-level or detached. */
  parent_session_id: string | null;
  /** 1 once the user explicitly detached this session so native scans never re-attach it. */
  parent_detached: number;
  /** 1 for throwaway side-chat sessions excluded from all listings, search, archives, and reporting. */
  is_ephemeral?: number;
  isArchived: number;
  created_at: string;
  updated_at: string;
};

type RecentSessionsPage = {
  sessions: SessionRow[];
  total: number;
};

// The caller's transaction replaces a duplicate row; preserve pin ordering and
// collapse per-user duplicates after the canonical target exists.
function preservePinsOnReplacement(sourceId: string, targetId: string, replace: () => void): void {
  const db = getConnection();
  const pins = sourceId === targetId ? [] : db.prepare(
    'SELECT pin_id, user_id FROM session_pins WHERE session_id = ?'
  ).all(sourceId) as Array<{ pin_id: number; user_id: number }>;
  replace();
  const restore = db.prepare('INSERT OR IGNORE INTO session_pins (pin_id, user_id, session_id) VALUES (?, ?, ?)');
  for (const pin of pins) restore.run(pin.pin_id, pin.user_id, targetId);
}

const SESSION_ROW_COLUMNS =
  'session_id, provider, provider_session_id, project_path, jsonl_path, custom_name, custom_name_source, legacy_custom_name, model, effort, permission_mode, forked_from_session_id, parent_session_id, parent_detached, is_ephemeral, isArchived, created_at, updated_at';

const SQLITE_UTC_TIMESTAMP_REGEX = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
const MAX_PARENT_TRAVERSAL_DEPTH = 64;

function normalizeTimestamp(value?: string): string | null {
  if (!value) return null;

  // SQLite CURRENT_TIMESTAMP is stored as UTC without a timezone suffix.
  // Normalize it here so every session reader returns canonical ISO strings
  // and the sidebar never interprets fresh rows as local-time "hours old".
  const normalizedValue = SQLITE_UTC_TIMESTAMP_REGEX.test(value)
    ? `${value.replace(' ', 'T')}Z`
    : value;

  const parsed = new Date(normalizedValue);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }

  return parsed.toISOString();
}

function normalizeSessionRow<T extends SessionRow | null | undefined>(row: T): T {
  if (!row) {
    return row;
  }

  return {
    ...row,
    created_at: normalizeTimestamp(row.created_at) ?? row.created_at,
    updated_at: normalizeTimestamp(row.updated_at) ?? row.updated_at,
  };
}

function normalizeSessionRows(rows: SessionRow[]): SessionRow[] {
  return rows.map((row) => normalizeSessionRow(row) as SessionRow);
}

function normalizeProjectPathForProvider(provider: string, projectPath: string): string {
  void provider;
  return normalizeProjectPath(projectPath);
}

/**
 * Resolves a parent candidate (app session id, provider-native id, or superseded
 * provider id) to the canonical app `session_id` when known, guarding against
 * attaching a session to itself.
 */
function resolveCanonicalParentSessionId(
  db: ReturnType<typeof getConnection>,
  candidate: string | null | undefined,
  selfSessionId: string,
  selfProviderSessionId?: string | null,
): string | null {
  const trimmed = typeof candidate === 'string' ? candidate.trim() : '';
  if (!trimmed || trimmed === selfSessionId || (selfProviderSessionId && trimmed === selfProviderSessionId)) {
    return null;
  }

  const bySessionId = db
    .prepare('SELECT session_id FROM sessions WHERE session_id = ? LIMIT 1')
    .get(trimmed) as { session_id: string } | undefined;
  if (bySessionId) {
    return bySessionId.session_id === selfSessionId ? null : bySessionId.session_id;
  }

  const byProviderId = db
    .prepare(
      `SELECT session_id FROM sessions
       WHERE provider_session_id = ?
       ORDER BY updated_at DESC
       LIMIT 1`
    )
    .get(trimmed) as { session_id: string } | undefined;
  if (byProviderId) {
    return byProviderId.session_id === selfSessionId ? null : byProviderId.session_id;
  }

  const bySuperseded = db
    .prepare(
      `SELECT session_id FROM superseded_provider_sessions
       WHERE provider_session_id = ?
       LIMIT 1`
    )
    .get(trimmed) as { session_id: string } | undefined;
  if (bySuperseded) {
    return bySuperseded.session_id === selfSessionId ? null : bySuperseded.session_id;
  }

  return trimmed;
}

function wouldCreateParentCycle(
  db: ReturnType<typeof getConnection>,
  sessionId: string,
  parentSessionId: string,
): boolean {
  if (sessionId === parentSessionId) {
    return true;
  }

  const visited = new Set<string>([sessionId]);
  let current: string | null = parentSessionId;
  let depth = 0;

  while (current && depth < MAX_PARENT_TRAVERSAL_DEPTH) {
    if (visited.has(current)) {
      return true;
    }
    visited.add(current);
    const row = db
      .prepare('SELECT parent_session_id FROM sessions WHERE session_id = ? LIMIT 1')
      .get(current) as { parent_session_id: string | null } | undefined;
    current = row?.parent_session_id ?? null;
    depth += 1;
  }

  return depth >= MAX_PARENT_TRAVERSAL_DEPTH;
}

/**
 * Rewrites child pointers from a merged/watcher provider id onto the canonical
 * app session id while refusing self-links and cycles.
 */
function repointChildSessions(
  db: ReturnType<typeof getConnection>,
  fromParentId: string | null | undefined,
  toParentId: string,
): void {
  if (!fromParentId || fromParentId === toParentId) {
    return;
  }

  const children = db
    .prepare('SELECT session_id FROM sessions WHERE parent_session_id = ?')
    .all(fromParentId) as Array<{ session_id: string }>;

  for (const child of children) {
    if (child.session_id === toParentId || wouldCreateParentCycle(db, child.session_id, toParentId)) {
      db.prepare('UPDATE sessions SET parent_session_id = NULL WHERE session_id = ?').run(child.session_id);
    } else {
      db.prepare('UPDATE sessions SET parent_session_id = ? WHERE session_id = ?').run(toParentId, child.session_id);
    }
  }
}

/**
 * Orders a project's active sessions in parent-first tree order (roots ordered by
 * their own recency, followed immediately by their active descendants in DFS
 * pre-order) and records each root subtree's exclusive end index so paginated
 * reads return complete subtrees without skipping rows on subsequent offsets.
 */
function orderSessionsInParentTree(rows: SessionRow[]): { ordered: SessionRow[]; subtreeEnd: number[] } {
  const byId = new Map<string, SessionRow>();
  for (const row of rows) {
    byId.set(row.session_id, row);
  }

  const childrenByParent = new Map<string, SessionRow[]>();
  const roots: SessionRow[] = [];

  for (const row of rows) {
    const parentId = row.parent_session_id;
    if (parentId && parentId !== row.session_id && byId.has(parentId)) {
      const siblings = childrenByParent.get(parentId);
      if (siblings) {
        siblings.push(row);
      } else {
        childrenByParent.set(parentId, [row]);
      }
    } else {
      roots.push(row);
    }
  }

  const ordered: SessionRow[] = [];
  const subtreeEnd: number[] = [];
  const visited = new Set<string>();

  const emitSubtree = (root: SessionRow) => {
    const startIndex = ordered.length;
    const visit = (node: SessionRow) => {
      if (visited.has(node.session_id)) {
        return;
      }
      visited.add(node.session_id);
      ordered.push(node);
      const children = childrenByParent.get(node.session_id);
      if (children) {
        for (const child of children) {
          visit(child);
        }
      }
    };
    visit(root);
    const endIndex = ordered.length;
    for (let index = startIndex; index < endIndex; index += 1) {
      subtreeEnd[index] = endIndex;
    }
  };

  for (const root of roots) {
    emitSubtree(root);
  }
  // Emit any rows trapped in a corrupted cycle so pagination never drops rows.
  for (const row of rows) {
    if (!visited.has(row.session_id)) {
      emitSubtree(row);
    }
  }

  return { ordered, subtreeEnd };
}

/** Providers, Projects and WebSocket persist sessions; File Tree verifies native image ownership. */
export const sessionsDb = {
  /**
   * Upserts one session row discovered on disk by a provider synchronizer.
   *
   * The given id is the provider-native session id. Rows are keyed by
   * `provider_session_id` so a session that was first created by the app
   * (with an app-allocated `session_id`) is updated in place once its
   * transcript shows up on disk, instead of producing a duplicate row.
   * Explicit local renames always survive indexing, including a rename racing
   * a synchronizer's async reads. Codex and Claude automatic titles follow
   * native names even on app-created rows; other providers retain their
   * app-title policy. Passing no name always keeps the current one.
   */
  createSession(
    providerSessionId: string,
    provider: string,
    projectPath: string,
    customName?: string,
    createdAt?: string,
    updatedAt?: string,
    jsonlPath?: string | null
  ): string {
    const db = getConnection();
    const createdAtValue = normalizeTimestamp(createdAt);
    const updatedAtValue = normalizeTimestamp(updatedAt);
    const normalizedProjectPath = normalizeProjectPathForProvider(provider, projectPath);

    // First, ensure the project path is recorded in the projects table,
    // since it's a foreign key in the sessions table.
    projectsDb.createProjectPath(normalizedProjectPath);

    const existing = db
      .prepare(
        `SELECT session_id FROM sessions
         WHERE provider_session_id = ? AND provider = ?
         LIMIT 1`
      )
      .get(providerSessionId, provider) as { session_id: string } | undefined;

    if (existing) {
      db.prepare(
        `UPDATE sessions SET
           provider = ?,
           updated_at = COALESCE(?, CURRENT_TIMESTAMP),
           project_path = ?,
           jsonl_path = ?,
           isArchived = CASE WHEN ? IS NULL OR julianday(?) > julianday(updated_at) THEN 0 ELSE isArchived END,
           custom_name = CASE
             WHEN custom_name_source = 'user' THEN custom_name
             WHEN provider NOT IN ('codex', 'claude') AND session_id <> provider_session_id AND custom_name IS NOT NULL THEN custom_name
             ELSE COALESCE(?, custom_name)
           END
         WHERE session_id = ?`
      ).run(
        provider,
        updatedAtValue,
        normalizedProjectPath,
        jsonlPath ?? null,
        updatedAtValue,
        updatedAtValue,
        customName ?? null,
        existing.session_id
      );

      if (existing.session_id !== providerSessionId) {
        repointChildSessions(db, providerSessionId, existing.session_id);
      }

      return existing.session_id;
    }

    // Sessions created outside the app (directly via the provider CLI) are
    // keyed by the provider-native id for both columns. The ON CONFLICT path
    // covers legacy rows that predate the provider_session_id mapping.
    db.prepare(
      `INSERT INTO sessions (session_id, provider, provider_session_id, custom_name, project_path, jsonl_path, isArchived, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, COALESCE(?, CURRENT_TIMESTAMP), COALESCE(?, CURRENT_TIMESTAMP))
       ON CONFLICT(session_id) DO UPDATE SET
         provider = excluded.provider,
         provider_session_id = excluded.provider_session_id,
         updated_at = excluded.updated_at,
         project_path = excluded.project_path,
         jsonl_path = excluded.jsonl_path,
         isArchived = CASE WHEN ? IS NULL OR julianday(excluded.updated_at) > julianday(sessions.updated_at) THEN 0 ELSE sessions.isArchived END,
         custom_name = CASE
           WHEN sessions.custom_name_source = 'user' THEN sessions.custom_name
           WHEN sessions.provider NOT IN ('codex', 'claude') AND sessions.session_id <> sessions.provider_session_id AND sessions.custom_name IS NOT NULL
             THEN sessions.custom_name
           ELSE COALESCE(excluded.custom_name, sessions.custom_name)
         END`
    ).run(
      providerSessionId,
      provider,
      providerSessionId,
      customName ?? null,
      normalizedProjectPath,
      jsonlPath ?? null,
      createdAtValue,
      updatedAtValue,
      updatedAtValue
    );

    return providerSessionId;
  },

  /**
   * Inserts one app-allocated session row before any provider run happens.
   *
   * The session gateway uses this when the frontend starts a brand-new chat:
   * `session_id` is the stable app-facing id, while `provider_session_id`
   * stays NULL until the provider runtime announces its own id and
   * `assignProviderSessionId` records the mapping. `customName` is derived
   * from the first visible CloudCLI message by the sessions service.
   */
  createAppSession(
    sessionId: string,
    provider: string,
    projectPath: string,
    customName?: string,
    parentSessionId?: string | null,
  ): string {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPathForProvider(provider, projectPath);

    projectsDb.createProjectPath(normalizedProjectPath);

    const resolvedParentId = resolveCanonicalParentSessionId(db, parentSessionId, sessionId);
    const safeParentId = resolvedParentId && !wouldCreateParentCycle(db, sessionId, resolvedParentId)
      ? resolvedParentId
      : null;

    db.prepare(
      `INSERT INTO sessions (session_id, provider, provider_session_id, custom_name, project_path, jsonl_path, parent_session_id, parent_detached, isArchived, created_at, updated_at)
       VALUES (?, ?, NULL, ?, ?, NULL, ?, 0, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
    ).run(sessionId, provider, customName ?? null, normalizedProjectPath, safeParentId);

    return sessionId;
  },

  /**
   * Inserts a session that already has its provider artifact on disk.
   *
   * Unlike `createAppSession` this writes `provider_session_id` and
   * `jsonl_path` immediately, because a fork's transcript file exists before
   * the row does — and the filesystem watcher would otherwise index it as an
   * unrelated session under its own id.
   */
  createForkedSession(input: {
    sessionId: string;
    provider: string;
    projectPath: string;
    customName: string | null;
    providerSessionId: string;
    jsonlPath: string;
    forkedFromSessionId: string;
    model: string | null;
    effort: string | null;
    customNameSource?: 'auto' | 'user';
    isEphemeral?: boolean;
    permissionMode?: string | null;
  }): string {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPathForProvider(input.provider, input.projectPath);

    projectsDb.createProjectPath(normalizedProjectPath);

    // The watcher may already have created a row for the new transcript. Its
    // id is the provider-native one, which is what this row claims, so replace
    // it rather than leaving two sidebar entries for one conversation.
    db.transaction(() => preservePinsOnReplacement(input.providerSessionId, input.sessionId, () => {
      repointChildSessions(db, input.providerSessionId, input.sessionId);
      db.prepare('DELETE FROM sessions WHERE session_id = ? AND session_id <> ?')
        .run(input.providerSessionId, input.sessionId);
      const resolvedParentId = resolveCanonicalParentSessionId(
        db,
        input.forkedFromSessionId,
        input.sessionId,
        input.providerSessionId,
      );
      const safeParentId = resolvedParentId && !wouldCreateParentCycle(db, input.sessionId, resolvedParentId)
        ? resolvedParentId
        : null;
      db.prepare(
        `INSERT INTO sessions (session_id, provider, provider_session_id, custom_name, project_path, jsonl_path, model, effort, permission_mode, forked_from_session_id, parent_session_id, parent_detached, custom_name_source, is_ephemeral, isArchived, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
      ).run(
        input.sessionId,
        input.provider,
        input.providerSessionId,
        input.customName,
        normalizedProjectPath,
        input.jsonlPath,
        input.model,
        input.effort,
        input.permissionMode ?? null,
        input.forkedFromSessionId,
        safeParentId,
        input.customNameSource ?? 'auto',
        input.isEphemeral ? 1 : 0,
      );
    }))();

    return input.sessionId;
  },

  /**
   * Records the provider-native session id for one app-allocated session.
   *
   * If the filesystem watcher indexed the provider transcript before this
   * mapping was recorded (a duplicate row keyed by the provider id exists),
   * the duplicate is merged into the app row: its transcript path and name
   * are adopted and the duplicate row is removed. Runs in a transaction so
   * the sidebar can never observe both rows at once.
   */
  assignProviderSessionId(sessionId: string, providerSessionId: string): void {
    const db = getConnection();

    const merge = db.transaction(() => {
      const target = db
        .prepare(`SELECT ${SESSION_ROW_COLUMNS} FROM sessions WHERE session_id = ? LIMIT 1`)
        .get(sessionId) as SessionRow | undefined;

      const duplicate = db
        .prepare(
          `SELECT ${SESSION_ROW_COLUMNS} FROM sessions
           WHERE (session_id = ? OR provider_session_id = ?)
             AND session_id <> ?
           LIMIT 1`
        )
        .get(providerSessionId, providerSessionId, sessionId) as SessionRow | undefined;

      repointChildSessions(db, providerSessionId, sessionId);
      if (duplicate) {
        preservePinsOnReplacement(duplicate.session_id, sessionId, () => {
          repointChildSessions(db, duplicate.session_id, sessionId);
          db.prepare('DELETE FROM sessions WHERE session_id = ?').run(duplicate.session_id);

          const mergedDetached = (target?.parent_detached === 1 || duplicate.parent_detached === 1) ? 1 : 0;
          let mergedParentId: string | null = null;
          if (!mergedDetached) {
            const candidateParent = target?.parent_session_id ?? duplicate.parent_session_id;
            const resolvedParent = resolveCanonicalParentSessionId(db, candidateParent, sessionId, providerSessionId);
            if (resolvedParent && !wouldCreateParentCycle(db, sessionId, resolvedParent)) {
              mergedParentId = resolvedParent;
            }
          }

          db.prepare(
            `UPDATE sessions SET
               provider_session_id = ?,
               jsonl_path = COALESCE(jsonl_path, ?),
               parent_session_id = ?,
               parent_detached = ?,
               custom_name = CASE
                 WHEN custom_name_source = 'user' THEN custom_name
                 WHEN ? = 'user' THEN ?
                 ELSE COALESCE(custom_name, ?)
               END,
               custom_name_source = CASE
                 WHEN custom_name_source = 'user' OR ? = 'user' THEN 'user'
                 ELSE 'auto'
               END,
               legacy_custom_name = COALESCE(legacy_custom_name, ?),
               updated_at = CURRENT_TIMESTAMP
             WHERE session_id = ?`
          ).run(
            providerSessionId, duplicate.jsonl_path, mergedParentId, mergedDetached,
            duplicate.custom_name_source, duplicate.custom_name, duplicate.custom_name,
            duplicate.custom_name_source, duplicate.legacy_custom_name, sessionId,
          );
        });
        return;
      }

      const clearedSelfParent =
        target?.parent_session_id === sessionId || target?.parent_session_id === providerSessionId;

      db.prepare(
        `UPDATE sessions SET
           provider_session_id = ?,
           parent_session_id = CASE WHEN ? = 1 THEN NULL ELSE parent_session_id END,
           updated_at = CURRENT_TIMESTAMP
         WHERE session_id = ?`
      ).run(providerSessionId, clearedSelfParent ? 1 : 0, sessionId);
    });

    merge();
  },

  /**
   * Moves one session onto a different provider session and transcript.
   *
   * Only editing a message on a provider that has to branch to rewind (Codex)
   * does this — an ordinary run keeps the same provider session for its whole
   * life. `assignProviderSessionId` cannot be used for it: that one keeps the
   * existing `jsonl_path` on purpose, so a session repointed with it would
   * claim the new thread while still reading the old transcript.
   *
   * The watcher may already have indexed the new transcript under its own id.
   * That row is the same conversation this one is about to become, so it is
   * replaced rather than left behind as a second sidebar entry.
   */
  repointSessionToProviderSession(
    sessionId: string,
    input: { providerSessionId: string; jsonlPath: string; updatedAt?: string },
  ): void {
    const db = getConnection();
    const updatedAtValue = normalizeTimestamp(input.updatedAt);

    db.transaction(() => preservePinsOnReplacement(input.providerSessionId, sessionId, () => {
      repointChildSessions(db, input.providerSessionId, sessionId);
      db.prepare('DELETE FROM sessions WHERE session_id = ? AND session_id <> ?')
        .run(input.providerSessionId, sessionId);
      db.prepare(
        `UPDATE sessions SET
           provider_session_id = ?,
           jsonl_path = ?,
           updated_at = COALESCE(?, CURRENT_TIMESTAMP)
         WHERE session_id = ?`
      ).run(input.providerSessionId, input.jsonlPath, updatedAtValue, sessionId);
    }))();
  },

  /**
   * Records parent lineage discovered from native fork metadata or a session-start
   * hook, without overwriting an existing parent or re-attaching a session the
   * user explicitly detached.
   */
  setSessionParentIfUnset(sessionId: string, parentSessionIdOrProviderId: string): boolean {
    const db = getConnection();
    return db.transaction(() => {
      const child = db
        .prepare('SELECT session_id, provider_session_id, parent_session_id, parent_detached FROM sessions WHERE session_id = ? LIMIT 1')
        .get(sessionId) as {
          session_id: string;
          provider_session_id: string | null;
          parent_session_id: string | null;
          parent_detached: number;
        } | undefined;
      if (!child || child.parent_detached === 1 || child.parent_session_id) {
        return false;
      }

      const resolvedParent = resolveCanonicalParentSessionId(
        db,
        parentSessionIdOrProviderId,
        child.session_id,
        child.provider_session_id,
      );
      if (!resolvedParent || wouldCreateParentCycle(db, child.session_id, resolvedParent)) {
        return false;
      }

      return db
        .prepare(
          `UPDATE sessions
           SET parent_session_id = ?
           WHERE session_id = ? AND parent_session_id IS NULL AND parent_detached = 0`
        )
        .run(resolvedParent, child.session_id).changes > 0;
    })();
  },

  /**
   * Explicitly detaches a child session from its parent so it becomes a top-level
   * session permanently (future synchronizer scans see `parent_detached = 1`).
   */
  detachSession(sessionId: string): boolean {
    const db = getConnection();
    return db
      .prepare(
        `UPDATE sessions
         SET parent_session_id = NULL, parent_detached = 1
         WHERE session_id = ?`
      )
      .run(sessionId).changes > 0;
  },

  /**
   * Returns all descendant session ids beneath `sessionId` in breadth-first order,
   * cycle-safe. Used to archive child sessions together with their parent.
   */
  getDescendantSessionIds(sessionId: string, options: { activeOnly?: boolean } = {}): string[] {
    const db = getConnection();
    const stmt = db.prepare(
      options.activeOnly
        ? 'SELECT session_id FROM sessions WHERE parent_session_id = ? AND isArchived = 0 AND is_ephemeral = 0'
        : 'SELECT session_id FROM sessions WHERE parent_session_id = ? AND is_ephemeral = 0',
    );
    const visited = new Set<string>([sessionId]);
    const queue: string[] = [sessionId];
    const descendants: string[] = [];

    while (queue.length > 0 && descendants.length < 10_000) {
      const current = queue.shift()!;
      const rows = stmt.all(current) as Array<{ session_id: string }>;
      for (const row of rows) {
        if (visited.has(row.session_id)) {
          continue;
        }
        visited.add(row.session_id);
        descendants.push(row.session_id);
        queue.push(row.session_id);
      }
    }

    return descendants;
  },

  /**
   * The sessions started under one session (a PR drive's background worker,
   * a session another one created), newest activity first. Archived and
   * ephemeral ones (side chats) are left out.
   */
  listChildSessions(sessionId: string, limit = 50): SessionRow[] {
    const rows = getConnection()
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE parent_session_id = ? AND isArchived = 0 AND is_ephemeral = 0
         ORDER BY COALESCE(updated_at, created_at) DESC
         LIMIT ?`
      )
      .all(sessionId, limit) as SessionRow[];
    return normalizeSessionRows(rows);
  },

  /**
   * Detaches a session from its provider session so the next run starts a new
   * one.
   *
   * Used when an edit replaces the very first prompt: there is no conversation
   * left to branch from, so the session starts over instead.
   */
  detachProviderSession(sessionId: string): void {
    const db = getConnection();
    db.prepare(
      `UPDATE sessions SET
         provider_session_id = NULL,
         jsonl_path = NULL,
         updated_at = CURRENT_TIMESTAMP
       WHERE session_id = ?`
    ).run(sessionId);
  },

  /**
   * Clears a session's context: retires its provider session as an earlier
   * part of the conversation and detaches the session, so the next run starts
   * a new provider session that knows nothing of what came before.
   *
   * One transaction, so the session is never seen detached from a transcript
   * that is not yet recorded as its history — a reader in between would show
   * an empty conversation, and the indexer would take the transcript for a
   * session of its own. Returns false, changing nothing, when the session has
   * no provider session to retire.
   */
  clearProviderSessionContext(sessionId: string): boolean {
    const db = getConnection();

    return db.transaction(() => {
      const session = db
        .prepare('SELECT provider, provider_session_id, jsonl_path FROM sessions WHERE session_id = ?')
        .get(sessionId) as Pick<SessionRow, 'provider' | 'provider_session_id' | 'jsonl_path'> | undefined;
      if (!session?.provider_session_id) {
        return false;
      }

      sessionsDb.markProviderSessionSuperseded({
        providerSessionId: session.provider_session_id,
        provider: session.provider,
        sessionId,
        jsonlPath: session.jsonl_path,
        reason: 'context_cleared',
      });
      sessionsDb.detachProviderSession(sessionId);
      return true;
    })();
  },

  /**
   * The provider sessions a session's context was cleared off, oldest first:
   * the earlier parts of its conversation, in the order they happened.
   */
  getClearedContextSegments(sessionId: string): ClearedContextSegment[] {
    const db = getConnection();
    const rows = db
      .prepare(
        `SELECT provider_session_id, jsonl_path, created_at FROM superseded_provider_sessions
         WHERE session_id = ? AND reason = 'context_cleared'
         ORDER BY created_at ASC, rowid ASC`
      )
      .all(sessionId) as Array<{ provider_session_id: string; jsonl_path: string | null; created_at: string }>;

    return rows.map((row) => ({
      providerSessionId: row.provider_session_id,
      jsonlPath: row.jsonl_path,
      clearedAt: normalizeTimestamp(row.created_at) ?? row.created_at,
    }));
  },

  /**
   * Records that a session has left a provider session behind for good.
   *
   * The transcript stays on disk, which is deliberate — the abandoned attempt
   * is recoverable — but the indexer must not offer it back, and on a session
   * discovered from disk (whose app id *is* the provider id) rediscovering it
   * would repoint the row at the conversation the user edited away from.
   */
  markProviderSessionSuperseded(input: {
    providerSessionId: string;
    provider: string;
    sessionId: string;
    jsonlPath: string | null;
    /** Defaults to 'edit': a discarded version, never read back as history. */
    reason?: 'edit' | 'context_cleared' | 'detached_desktop';
  }): void {
    const db = getConnection();
    db.prepare(
      `INSERT INTO superseded_provider_sessions (provider_session_id, provider, session_id, jsonl_path, reason)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(provider_session_id, provider) DO UPDATE SET
         session_id = excluded.session_id,
         jsonl_path = excluded.jsonl_path,
         reason = excluded.reason,
         created_at = CURRENT_TIMESTAMP`
    ).run(input.providerSessionId, input.provider, input.sessionId, input.jsonlPath, input.reason ?? 'edit');
  },

  /**
   * Fills in the transcript path of a provider session a session has left,
   * when it was left before the indexer had seen its file.
   *
   * A session can be cleared seconds after its first turn, while its row
   * still has no \`jsonl_path\`; the record of what it left behind then has
   * none either, and that path is the only way the earlier conversation is
   * read back and, later, deleted from disk. A path already recorded is kept.
   */
  recordSupersededTranscriptPath(providerSessionId: string, provider: string, jsonlPath: string): void {
    const db = getConnection();
    db.prepare(
      `UPDATE superseded_provider_sessions SET jsonl_path = ?
       WHERE provider_session_id = ? AND provider = ? AND jsonl_path IS NULL`
    ).run(jsonlPath, providerSessionId, provider);
  },

  isProviderSessionSuperseded(providerSessionId: string, provider: string): boolean {
    const db = getConnection();
    const row = db
      .prepare(
        `SELECT 1 AS found FROM superseded_provider_sessions
         WHERE provider_session_id = ? AND provider = ?
         LIMIT 1`
      )
      .get(providerSessionId, provider) as { found: number } | undefined;

    return Boolean(row);
  },

  /**
   * Transcripts one session has left behind, for the caller that deletes a
   * conversation from disk.
   *
   * A conversation edited more than once has lived in more than one file, and
   * the session row only ever points at the newest.
   */
  getSupersededTranscriptPaths(sessionId: string): string[] {
    const db = getConnection();
    const rows = db
      .prepare(
        `SELECT jsonl_path FROM superseded_provider_sessions
         WHERE session_id = ? AND jsonl_path IS NOT NULL`
      )
      .all(sessionId) as Array<{ jsonl_path: string }>;

    return rows.map((row) => row.jsonl_path);
  },

  /**
   * The provider conversations one session has left behind, for the caller
   * that must know whose transcripts it would delete with it.
   */
  getSupersededProviderSessionIds(sessionId: string, provider: string): string[] {
    const db = getConnection();
    const rows = db
      .prepare(
        `SELECT provider_session_id FROM superseded_provider_sessions
         WHERE session_id = ? AND provider = ?`
      )
      .all(sessionId, provider) as Array<{ provider_session_id: string }>;

    return rows.map((row) => row.provider_session_id);
  },

  /** Records that a provider session worked for a session on the side (see SESSION_SIDE_WORK_TABLE_SCHEMA_SQL). */
  recordSideWork(providerSessionId: string, sessionId: string): void {
    getConnection().prepare(
      `INSERT INTO session_side_work (provider_session_id, session_id) VALUES (?, ?)
       ON CONFLICT(provider_session_id) DO UPDATE SET session_id = excluded.session_id`
    ).run(providerSessionId, sessionId);
  },

  /**
   * The session each provider session belongs to, by the provider session's id:
   * the one that runs on it, that left it behind (an edited message, a cleared
   * context), or that it worked for on the side. Ids of no session still
   * indexed are missing from the result.
   */
  getSessionsByProviderSessionIds(providerSessionIds: string[]): Map<string, SessionRow> {
    const rows = getConnection()
      .prepare(
        `SELECT wanted.value AS wanted_id, ${SESSION_ROW_COLUMNS}
         FROM json_each(?) AS wanted
         JOIN sessions ON session_id = COALESCE(
           (SELECT session_id FROM sessions WHERE provider_session_id = wanted.value LIMIT 1),
           (SELECT session_id FROM sessions WHERE session_id = wanted.value),
           (SELECT session_id FROM session_side_work WHERE provider_session_id = wanted.value),
           (SELECT session_id FROM superseded_provider_sessions WHERE provider_session_id = wanted.value LIMIT 1)
         )`
      )
      .all(JSON.stringify(providerSessionIds)) as Array<SessionRow & { wanted_id: string }>;

    return new Map(rows.map(({ wanted_id: wantedId, ...row }) => [wantedId, normalizeSessionRow(row as SessionRow)]));
  },

  /**
   * Forgets what a session left behind, once the session itself is gone.
   *
   * Without this the record outlives the row it was written for and keeps the
   * indexer refusing a transcript that no longer belongs to anything — a
   * conversation invisible to the app and impossible to delete through it.
   *
   * Exclusions recorded with `reason = 'detached_desktop'` are preserved so
   * permanently deleting a Codey session detached from Antigravity Desktop
   * does not cause Desktop's still-existing conversation to reappear on the
   * next poll.
   */
  clearSupersededProviderSessions(sessionId: string): void {
    const db = getConnection();
    db.prepare(
      `DELETE FROM superseded_provider_sessions
       WHERE session_id = ? AND reason <> 'detached_desktop'`
    ).run(sessionId);
  },

  /**
   * Records the model one session runs with.
   *
   * Called both when the user picks a model for the session and on every send,
   * so the row always reflects what the session last ran with and reopening it
   * restores that model instead of a catalog default.
   */
  setSessionModel(sessionId: string, model: string): void {
    const db = getConnection();
    db.prepare(
      `UPDATE sessions
       SET model = ?
       WHERE session_id = ?`
    ).run(model, sessionId);
  },

  /**
   * Records the reasoning effort one session runs with.
   *
   * `default` is stored as an explicit choice rather than NULL so reopening
   * the session does not inherit a later per-provider effort preference.
   */
  setSessionEffort(sessionId: string, effort: string): void {
    const db = getConnection();
    db.prepare(
      `UPDATE sessions
       SET effort = ?
       WHERE session_id = ?`
    ).run(effort, sessionId);
  },

  /** Records the permission mode one session runs with, like `setSessionEffort`. */
  setSessionPermissionMode(sessionId: string, permissionMode: string): void {
    const db = getConnection();
    db.prepare(
      `UPDATE sessions
       SET permission_mode = ?
       WHERE session_id = ?`
    ).run(permissionMode, sessionId);
  },

  /**
   * The selection of the provider's most recently active session in a project,
   * which a new chat in that project starts from.
   */
  getLatestProjectSelection(
    projectPath: string,
    provider: string,
  ): Pick<SessionRow, 'model' | 'effort' | 'permission_mode'> | null {
    const db = getConnection();
    const row = db
      .prepare(
        `SELECT model, effort, permission_mode
         FROM sessions
         WHERE project_path = ?
           AND provider = ?
           AND isArchived = 0
           AND COALESCE(is_ephemeral, 0) = 0
           AND (model IS NOT NULL OR permission_mode IS NOT NULL)
         ORDER BY julianday(COALESCE(updated_at, created_at)) DESC, session_id DESC
         LIMIT 1`
      )
      .get(normalizeProjectPathForProvider(provider, projectPath), provider) as
      Pick<SessionRow, 'model' | 'effort' | 'permission_mode'> | undefined;

    return row ?? null;
  },

  /** Records an explicit local rename, not a synchronizer's cached title. */
  updateSessionCustomName(sessionId: string, customName: string): void {
    const db = getConnection();
    db.prepare(
      `UPDATE sessions
       SET custom_name = ?, custom_name_source = 'user'
       WHERE session_id = ?`
    ).run(customName, sessionId);
  },

  /**
   * Refreshes a provider-owned title without changing recency or local lifecycle.
   * Used by Codex's name index and Codex/Claude/Antigravity/Copilot background title generation
   * when no transcript has changed. A generated name can pin the expected
   * native ID so a concurrently repointed conversation never receives the old
   * title. The SQL guard preserves a concurrent manual rename and other
   * providers' existing app-created-title policy.
   */
  updateSessionSyncedName(sessionId: string, name: string, expectedProviderSessionId?: string): boolean {
    return getConnection().prepare(`
      UPDATE sessions SET custom_name = ?
      WHERE session_id = ? AND custom_name_source = 'auto' AND isArchived = 0 AND is_ephemeral = 0
        AND (provider IN ('codex', 'claude', 'antigravity', 'copilot') OR session_id = provider_session_id)
        AND (? IS NULL OR provider_session_id = ?)
        AND custom_name IS NOT ?
    `).run(name, sessionId, expectedProviderSessionId ?? null, expectedProviderSessionId ?? null, name).changes > 0;
  },

  getSessionById(sessionId: string): SessionRow | null {
    const db = getConnection();
    const row = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE session_id = ?
         ORDER BY updated_at DESC
         LIMIT 1`
      )
      .get(sessionId) as SessionRow | undefined;

    return normalizeSessionRow(row) ?? null;
  },

  /**
   * Projects and WebSocket summaries use this context to connect a paginated
   * fork to its parents without adding those parents to the page itself.
   * UNION deduplicates rows even if damaged metadata contains a cycle. Stop
   * at archived, missing, cross-project or cross-provider parents.
   */
  getForkAncestors(sessionId: string): SessionForkAncestor[] {
    const rows = getConnection().prepare(
      `WITH RECURSIVE fork_ancestors AS (
         SELECT * FROM sessions WHERE session_id = ? AND isArchived = 0
         UNION
         SELECT parent.* FROM sessions AS parent
         JOIN fork_ancestors AS child
           ON parent.session_id = child.forked_from_session_id
          AND parent.project_path = child.project_path
          AND parent.provider = child.provider
         WHERE parent.isArchived = 0
       )
       SELECT ${SESSION_ROW_COLUMNS} FROM fork_ancestors WHERE session_id <> ?`
    ).all(sessionId, sessionId) as SessionRow[];

    return normalizeSessionRows(rows).map((row) => ({
      id: row.session_id,
      provider: row.provider as SessionForkAncestor['provider'],
      summary: row.custom_name || '',
      lastActivity: row.updated_at ?? row.created_at,
      forkedFromSessionId: row.forked_from_session_id,
    }));
  },

  /**
   * Resolves one session row through the provider-native id.
   *
   * The filesystem watcher only knows provider ids (they come from transcript
   * file names), so it uses this lookup to translate disk artifacts back to
   * the app-facing session row before broadcasting sidebar updates.
   */
  getSessionByProviderSessionId(providerSessionId: string): SessionRow | null {
    const db = getConnection();
    const row = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE provider_session_id = ?
         ORDER BY updated_at DESC
         LIMIT 1`
      )
      .get(providerSessionId) as SessionRow | undefined;

    return normalizeSessionRow(row) ?? null;
  },

  /**
   * Finds the newest app-created session for a project that is still waiting
   * for its provider-native id to be recorded.
   *
   * Primary intention: OpenCode can expose a new session in its shared
   * `opencode.db` before the websocket runtime reports that same provider id
   * back to our app. At that moment the sidebar already has an optimistic
   * app-owned session row, but the watcher only knows the provider-native id.
   *
   * Without this lookup, the synchronizer would insert a second row keyed by
   * the provider id, then `assignProviderSessionId()` would merge it a moment
   * later. That eventually self-heals, but on slow networks the user can still
   * briefly see two sidebar sessions for the same conversation.
   *
   * This helper lets the synchronizer claim the pending app row first, so the
   * provider id is attached before any watcher-created row exists. The result
   * is simpler than frontend dedupe and keeps the race resolved at the source.
   */
  findLatestPendingAppSession(provider: string, projectPath: string): SessionRow | null {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPathForProvider(provider, projectPath);
    const row = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE provider = ?
           AND project_path = ?
           AND provider_session_id IS NULL
           AND isArchived = 0
           AND is_ephemeral = 0
         ORDER BY datetime(COALESCE(updated_at, created_at)) DESC, session_id DESC
         LIMIT 1`
      )
      .get(provider, normalizedProjectPath) as SessionRow | undefined;

    return normalizeSessionRow(row) ?? null;
  },

  getAllSessions(): SessionRow[] {
    const db = getConnection();
    const rows = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE isArchived = 0
           AND is_ephemeral = 0`
      )
      .all() as SessionRow[];

    return normalizeSessionRows(rows);
  },

  /**
   * Returns one globally ordered page of visible conversations.
   *
   * Pagination happens after archived sessions and sessions belonging to an
   * archived project have been excluded. This keeps the sidebar feed complete
   * and correctly ordered across projects instead of flattening only the
   * per-project slices already loaded by the client.
   */
  getRecentSessionsPage(limit: number, offset: number): RecentSessionsPage {
    const db = getConnection();
    const visibilityClause = `
      sessions.isArchived = 0
      AND sessions.is_ephemeral = 0
      AND (projects.isArchived IS NULL OR projects.isArchived = 0)
    `;
    const rows = db
      .prepare(
        `SELECT sessions.*
         FROM sessions
         LEFT JOIN projects ON projects.project_path = sessions.project_path
         WHERE ${visibilityClause}
         ORDER BY julianday(COALESCE(sessions.updated_at, sessions.created_at)) DESC,
                  sessions.session_id DESC
         LIMIT ? OFFSET ?`
      )
      .all(limit, offset) as SessionRow[];
    const countRow = db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM sessions
         LEFT JOIN projects ON projects.project_path = sessions.project_path
         WHERE ${visibilityClause}`
      )
      .get() as { count: number } | undefined;

    return {
      sessions: normalizeSessionRows(rows),
      total: Number(countRow?.count ?? 0),
    };
  },

  /**
   * Archived rows are intentionally queried separately so the caller can render
   * them in a dedicated view without reintroducing them into active session lists.
   */
  getArchivedSessions(): SessionRow[] {
    const db = getConnection();
    const rows = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE isArchived = 1
           AND is_ephemeral = 0
         ORDER BY datetime(COALESCE(updated_at, created_at)) DESC, session_id DESC`
      )
      .all() as SessionRow[];

    return normalizeSessionRows(rows);
  },

  getSessionsByProjectPath(projectPath: string): SessionRow[] {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPath(projectPath);
    const rows = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE project_path = ?
           AND isArchived = 0
           AND is_ephemeral = 0`
      )
      .all(normalizedProjectPath) as SessionRow[];

    return normalizeSessionRows(rows);
  },

  /**
   * Permanent project deletion must see every session row for the path,
   * including archived ones, so their transcript files can be cleaned up.
   */
  getSessionsByProjectPathIncludingArchived(projectPath: string): SessionRow[] {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPath(projectPath);
    const rows = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE project_path = ?
           AND is_ephemeral = 0`
      )
      .all(normalizedProjectPath) as SessionRow[];

    return normalizeSessionRows(rows);
  },

  /**
   * Lists ephemeral (side-chat) rows — optionally filtered by project path —
   * so startup orphan cleanup and permanent project deletion can purge them
   * without leaking them into any user-facing session list.
   */
  getEphemeralSessions(projectPath?: string): SessionRow[] {
    const db = getConnection();
    if (projectPath) {
      const normalizedProjectPath = normalizeProjectPath(projectPath);
      const rows = db
        .prepare(
          `SELECT ${SESSION_ROW_COLUMNS}
           FROM sessions
           WHERE project_path = ?
             AND is_ephemeral = 1`
        )
        .all(normalizedProjectPath) as SessionRow[];
      return normalizeSessionRows(rows);
    }

    const rows = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE is_ephemeral = 1`
      )
      .all() as SessionRow[];
    return normalizeSessionRows(rows);
  },

  getSessionsByProjectPathPage(projectPath: string, limit: number, offset: number): SessionRow[] {
    if (limit <= 0) {
      return [];
    }
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPath(projectPath);
    const rows = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE project_path = ?
           AND isArchived = 0
           AND is_ephemeral = 0
         ORDER BY datetime(COALESCE(updated_at, created_at)) DESC, session_id DESC`
      )
      .all(normalizedProjectPath) as SessionRow[];

    const { ordered, subtreeEnd } = orderSessionsInParentTree(rows);
    const start = Math.max(0, offset);
    if (start >= ordered.length) {
      return [];
    }
    let end = Math.min(ordered.length, start + limit);
    if (end > start) {
      end = Math.max(end, subtreeEnd[end - 1]);
    }

    return normalizeSessionRows(ordered.slice(start, end));
  },

  countSessionsByProjectPath(projectPath: string): number {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPath(projectPath);
    const row = db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM sessions
         WHERE project_path = ?
           AND isArchived = 0
           AND is_ephemeral = 0`
      )
      .get(normalizedProjectPath) as { count: number } | undefined;

    return Number(row?.count ?? 0);
  },

  deleteSessionsByProjectPath(projectPath: string): void {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPath(projectPath);
    db.prepare(`DELETE FROM sessions WHERE project_path = ?`).run(normalizedProjectPath);
  },

  getSessionName(sessionId: string, provider: string): string | null {
    const db = getConnection();
    const row = db
      .prepare(
        `SELECT custom_name
         FROM sessions
         WHERE session_id = ? AND provider = ?`
      )
      .get(sessionId, provider) as { custom_name: string | null } | undefined;

    return row?.custom_name ?? null;
  },

  /**
   * Soft-delete and restore both use the same flag update so callers keep the
   * row, metadata, and file path intact while toggling visibility.
   */
  updateSessionIsArchived(sessionId: string, isArchived: boolean): void {
    const db = getConnection();
    db.prepare(
      `UPDATE sessions
       SET isArchived = ?
       WHERE session_id = ?`
    ).run(isArchived ? 1 : 0, sessionId);
  },
  /** Providers repair a native archive move without changing visibility or activity timestamps. */
  updateSessionTranscriptPath(sessionId: string, jsonlPath: string): void {
    getConnection().prepare('UPDATE sessions SET jsonl_path=? WHERE session_id=?').run(jsonlPath,sessionId);
  },

  /**
   * Moves a session's `updated_at` back to `updatedAt`; a later date is left
   * alone, and so is every other column, the archive flag included.
   * Used by the Claude session synchronizer to re-date sessions that were
   * indexed by their transcript's modification time.
   */
  moveSessionUpdatedAtBack(sessionId: string, updatedAt: string): boolean {
    const db = getConnection();
    return db.prepare(
      `UPDATE sessions
       SET updated_at = ?
       WHERE session_id = ? AND julianday(?) < julianday(updated_at)`
    ).run(updatedAt, sessionId, updatedAt).changes > 0;
  },

  deleteSessionById(sessionId: string): boolean {
    const db = getConnection();
    return db.prepare('DELETE FROM sessions WHERE session_id = ?').run(sessionId).changes > 0;
  },

  /** Used by the OpenCode synchronizer to remove indexed child sessions by their native id. */
  deleteSessionByProviderSessionId(providerSessionId: string, provider: string): boolean {
    const db = getConnection();
    return db
      .prepare('DELETE FROM sessions WHERE provider_session_id = ? AND provider = ?')
      .run(providerSessionId, provider).changes > 0;
  },

  /**
   * Lists every indexed session that claims a transcript file on disk.
   *
   * Only rows with a `jsonl_path` are returned, which deliberately excludes
   * app-created sessions still waiting for their first provider write and
   * OpenCode rows (whose transcripts all live inside one shared sqlite file).
   * Used by the session synchronizer to find rows whose transcript has been
   * deleted underneath the index, and by the Claude session synchronizer to
   * re-date its sessions from their transcripts.
   */
  getSessionsWithTranscriptPath(): Array<{
    session_id: string;
    provider: string;
    provider_session_id: string | null;
    jsonl_path: string;
  }> {
    const db = getConnection();
    return db
      .prepare(
        `SELECT session_id, provider, provider_session_id, jsonl_path
         FROM sessions
         WHERE jsonl_path IS NOT NULL AND jsonl_path <> ''`
      )
      .all() as Array<{ session_id: string; provider: string; provider_session_id: string | null; jsonl_path: string }>;
  },
};

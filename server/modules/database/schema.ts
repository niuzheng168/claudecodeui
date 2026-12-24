const USER_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    last_login DATETIME,
    is_active BOOLEAN DEFAULT 1,
    git_name TEXT,
    git_email TEXT,
    has_completed_onboarding BOOLEAN DEFAULT 0
);
`;

export const API_KEYS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS api_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    key_name TEXT NOT NULL,
    api_key TEXT UNIQUE NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    last_used DATETIME,
    is_active BOOLEAN DEFAULT 1,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

export const USER_CREDENTIALS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS user_credentials (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    credential_name TEXT NOT NULL,
    credential_type TEXT NOT NULL, -- 'github_token', 'gitlab_token', 'bitbucket_token', etc.
    credential_value TEXT NOT NULL,
    description TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    is_active BOOLEAN DEFAULT 1,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

export const USER_NOTIFICATION_PREFERENCES_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS user_notification_preferences (
    user_id INTEGER PRIMARY KEY,
    preferences_json TEXT NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

export const VAPID_KEYS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS vapid_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    public_key TEXT NOT NULL,
    private_key TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
`;

export const PUSH_SUBSCRIPTIONS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS push_subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    endpoint TEXT NOT NULL UNIQUE,
    keys_p256dh TEXT NOT NULL,
    keys_auth TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

export const NOTIFICATION_CHANNEL_ENDPOINTS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS notification_channel_endpoints (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    channel TEXT NOT NULL,
    endpoint_id TEXT NOT NULL,
    label TEXT,
    metadata_json TEXT,
    enabled BOOLEAN DEFAULT 1,
    last_seen_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(user_id, channel, endpoint_id),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

export const PROJECTS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS projects (
    project_id TEXT PRIMARY KEY NOT NULL,
    project_path TEXT NOT NULL UNIQUE,
    custom_project_name TEXT DEFAULT NULL,
    isStarred BOOLEAN DEFAULT 0,
    isArchived BOOLEAN DEFAULT 0
);
`;

export const SCHEDULED_MESSAGES_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS scheduled_messages (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    session_id TEXT NOT NULL,
    content TEXT NOT NULL,
    -- Composer preferences (model, effort, permission mode, attachments) as
    -- they were when the message was scheduled, so it runs the way the user
    -- set it up rather than however the session is configured hours later.
    options TEXT NOT NULL DEFAULT '{}',
    -- UTC. The client sends an absolute instant so the schedule does not move
    -- when the user changes time zone between scheduling and firing.
    scheduled_for DATETIME NOT NULL,
    -- pending | sent | failed | cancelled
    status TEXT NOT NULL DEFAULT 'pending',
    -- Why a failed one failed, shown next to it in the composer.
    failure_reason TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
);
`;

/** Used by database initialization and migrations to store app session metadata. */
export const SESSIONS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sessions (
    session_id TEXT NOT NULL,
    provider TEXT NOT NULL DEFAULT 'claude',
    -- The session id used by the provider CLI/SDK on disk (JSONL file name,
    -- store.db folder, sqlite row id, ...). \`session_id\` is the stable
    -- app-facing id that the frontend uses for the whole session lifetime;
    -- \`provider_session_id\` is filled in once the provider announces its own
    -- id mid-run, or equals \`session_id\` for sessions discovered on disk.
    provider_session_id TEXT,
    custom_name TEXT,
    -- Only an explicit local rename overrides the provider's current name.
    custom_name_source TEXT NOT NULL DEFAULT 'auto' CHECK (custom_name_source IN ('auto', 'user')),
    -- Upgrade recovery: old releases did not distinguish cached and user names.
    legacy_custom_name TEXT,
    project_path TEXT,
    jsonl_path TEXT,
    -- Model and reasoning effort this session runs with. Written when the user
    -- changes either selection and on every send, so reopening a session
    -- restores its exact runtime configuration instead of provider defaults.
    model TEXT,
    effort TEXT,
    -- Permission mode this session runs with, recorded the same way so it
    -- follows the session to every browser instead of living in one.
    permission_mode TEXT,
    -- The app session this one was branched from, NULL for sessions created
    -- normally. Informational only: a fork is a fully independent provider
    -- session, and deleting the source does not affect it.
    forked_from_session_id TEXT,
    -- Canonical app session id of the parent session (forks and standalone
    -- child sessions spawned by a main session). Cleared when detached.
    parent_session_id TEXT,
    -- 1 once explicitly detached so future native lineage scans never re-attach.
    parent_detached INTEGER NOT NULL DEFAULT 0,
    -- 1 for throwaway side-chat sessions: hidden from sidebars, search, archives,
    -- memory, and Portal reporting, and destroyed on close rather than archived.
    is_ephemeral INTEGER NOT NULL DEFAULT 0,
    isArchived BOOLEAN DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (session_id),
    FOREIGN KEY (project_path) REFERENCES projects(project_path)
    ON DELETE SET NULL
    ON UPDATE CASCADE
);
`;

export const LAST_SCANNED_AT_SQL = `
CREATE TABLE IF NOT EXISTS scan_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_scanned_at TIMESTAMP NULL
);
`;

export const APP_CONFIG_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS app_config (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
`;

/**
 * Persistent custom-model library used by the Providers module.
 *
 * Only user-created models are stored here. Predefined models remain source-
 * controlled in each provider's `-models.provider.ts` adapter so they can be
 * updated without migrating application data. `model_id` is unique only within
 * a provider because different CLIs can accept the same identifier.
 *
 * `effort_values` (JSON array of level ids) and `effort_default` hold the
 * reasoning-effort levels the user declared for the model; both stay NULL when
 * none were declared. They sit after the timestamps so fresh installs match the
 * column order that `runMigrations` produces on upgraded databases.
 */
export const PROVIDER_MODELS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS provider_models (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    provider TEXT NOT NULL CHECK (provider IN ('claude', 'cursor', 'codex', 'opencode', 'antigravity', 'copilot')),
    model_id TEXT NOT NULL,
    model_name TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    effort_values TEXT DEFAULT NULL,
    effort_default TEXT DEFAULT NULL,
    UNIQUE(provider, model_id)
);
`;

/**
 * Per-user application preferences that used to live in browser localStorage.
 *
 * One row per (user, key); `preference_value` is always a JSON document so a
 * key can hold a scalar (`"dark"`), a flag (`false`) or a whole settings blob
 * without the schema having to know which. Keeping them server-side is what
 * makes a preference follow the user from one device to another.
 */
export const USER_PREFERENCES_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS user_preferences (
    user_id INTEGER NOT NULL,
    preference_key TEXT NOT NULL,
    preference_value TEXT NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, preference_key),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

/**
 * Unsent composer text and queued messages, per user and per chat scope.
 *
 * `draft_scope` is a session id, or `project:<projectId>` for a chat that has
 * not been sent yet and therefore has no session. Storing this server-side is
 * what lets a message typed on a laptop be finished on a phone.
 */
export const SESSION_DRAFTS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS session_drafts (
    user_id INTEGER NOT NULL,
    draft_scope TEXT NOT NULL,
    draft_text TEXT NOT NULL DEFAULT '',
    queued_message TEXT,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, draft_scope),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

/**
 * Provider sessions an app session has moved off, and must never move back to.
 *
 * Editing a message on a provider that cannot resume a transcript partway
 * (Codex) is done by branching: the conversation is copied up to the edited
 * turn and the app session follows the copy. The original transcript is left
 * on disk untouched — nothing is deleted — but it is no longer the session's,
 * and the indexer would otherwise rediscover it on its next full scan and hand
 * the session back to the version the user edited away from.
 *
 * Clearing a session's context leaves a provider session behind the same way,
 * with one difference recorded in \`reason\`: that transcript is still part of
 * the conversation the user sees, only no longer part of what the model reads.
 */
export const SUPERSEDED_PROVIDER_SESSIONS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS superseded_provider_sessions (
    provider_session_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    session_id TEXT NOT NULL,
    -- The transcript the session left behind. Recorded because the session row
    -- stops pointing at it, and "delete this conversation from disk" has to
    -- reach every file the conversation ever lived in.
    jsonl_path TEXT,
    -- Why the session left it. 'edit' transcripts are a discarded version of
    -- the conversation and are never shown again; 'context_cleared' ones are
    -- earlier parts of the same conversation, still read back as its history.
    reason TEXT NOT NULL DEFAULT 'edit',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (provider_session_id, provider)
);
`;

/**
 * Provider sessions that worked for a session on the side and leave no row of
 * their own: a side chat once it is closed, and the copy of the conversation a
 * side question is asked on. The model gateway records tokens under the
 * provider session's id, so this is what still says whose tokens they were.
 */
export const SESSION_SIDE_WORK_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS session_side_work (
    provider_session_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
`;

/**
 * Session messages the Portal delivered here through `/api/codey/v1/messages`,
 * by the Portal's message ID. The Portal retries a delivery it could not
 * confirm; this row is what makes the retry return the first result instead
 * of starting a second turn. `result` is null while a delivery is under way.
 */
export const CODEY_INBOUND_MESSAGES_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS codey_inbound_messages (
    message_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    result TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
`;

/**
 * Whether Claude Desktop on this computer had each Claude Code session
 * archived when it was last looked at, so only a change is carried into
 * Codey: a session the user brings back in Codey is not archived again for an
 * archive made in Desktop before. `pending` stays set until a change to a
 * session Desktop runs on another machine over SSH has reached that machine.
 * `desktop_activity_at` is Desktop's own last activity in the session (ms);
 * a session with newer messages in Codey was continued here and stays.
 */
export const CLAUDE_DESKTOP_ARCHIVE_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS claude_desktop_archive (
    provider_session_id TEXT PRIMARY KEY,
    archived INTEGER NOT NULL,
    pending INTEGER NOT NULL DEFAULT 0,
    desktop_activity_at INTEGER,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
`;

/**
 * Backend-monitored PR Auto-Drive loops attached to a session.
 *
 * One row per (session_id, pr_url). While active (`watching`, `driving`, or
 * `waiting_approval`), the PR auto-drive poller periodically inspects the PR's
 * CI checks, review threads, merge conflicts, and approval/auto-merge state,
 * and only when actionable blockers appear or change runs a turn in the
 * drive's background worker session (`worker_session_id`, a child of
 * `session_id`), so the owning session is never interrupted. With deployment
 * tracking (深化落实) the row stays active after the merge while
 * `deploy_status` is `tracking`: the worker checks the rollout on a schedule
 * and its reports land in `deploy_report_json`. Once the PR only waits for
 * approval, a review request goes to the user's Teams review chat;
 * `review_request_state` records whether it was sent (`review_request_json`
 * holds the chat, the message and the last error).
 */
export const PR_AUTO_DRIVES_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS pr_auto_drives (
    id TEXT PRIMARY KEY NOT NULL,
    user_id INTEGER NOT NULL,
    session_id TEXT NOT NULL,
    pr_url TEXT NOT NULL,
    platform TEXT NOT NULL CHECK (platform IN ('github', 'ado')),
    pr_number INTEGER NOT NULL,
    repository TEXT,
    title TEXT,
    status TEXT NOT NULL DEFAULT 'watching' CHECK (
      status IN ('watching', 'driving', 'waiting_approval', 'merged', 'closed', 'stopped', 'error')
    ),
    config_json TEXT NOT NULL DEFAULT '{}',
    wakeups INTEGER NOT NULL DEFAULT 0,
    max_wakeups INTEGER NOT NULL DEFAULT 10,
    last_head_sha TEXT,
    last_fingerprint TEXT,
    last_checked_at DATETIME,
    last_wakeup_at DATETIME,
    last_summary_json TEXT,
    last_error TEXT,
    worker_session_id TEXT,
    worker_turn TEXT,
    worker_turn_at DATETIME,
    merge_commit_sha TEXT,
    deploy_status TEXT,
    deploy_report_json TEXT,
    deploy_wakeups INTEGER NOT NULL DEFAULT 0,
    deploy_failures INTEGER NOT NULL DEFAULT 0,
    deploy_started_at DATETIME,
    deploy_next_check_at DATETIME,
    deploy_marked_done_at DATETIME,
    review_request_state TEXT,
    review_request_at DATETIME,
    review_request_json TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(session_id, pr_url),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
);
`;

/**
 * Pull requests the user linked to a session by hand, next to the ones found
 * in its transcript. `pr_url` is the canonical browser URL.
 */
export const SESSION_PR_LINKS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS session_pr_links (
    session_id TEXT NOT NULL,
    pr_url TEXT NOT NULL,
    platform TEXT NOT NULL CHECK (platform IN ('github', 'ado')),
    pr_number INTEGER NOT NULL,
    repository TEXT,
    title TEXT,
    user_id INTEGER,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (session_id, pr_url),
    FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE ON UPDATE CASCADE
);
`;

/**
 * The PRs last found in each session's transcript, so a project's PR list
 * does not re-read every transcript. `signature` names the transcript state
 * the list was read from (file, mtime, size); a different one re-reads it.
 */
export const SESSION_PR_INDEX_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS session_pr_index (
    session_id TEXT PRIMARY KEY NOT NULL,
    signature TEXT NOT NULL,
    pull_requests_json TEXT NOT NULL,
    indexed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE ON UPDATE CASCADE
);
`;

/**
 * What this node reported to the owner's main node (through the Portal) about
 * each session's PRs. `dirty_at` (ms) is when something first may have
 * changed them since the last report, `changed_at` the latest such change;
 * both are cleared once a report went out. `seen_updated_at` is the session's
 * `updated_at` when last looked at, so any later activity marks it again;
 * `reported_hash` is what was reported, so an unchanged list is not sent.
 */
export const PR_REPORT_OUTBOX_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS pr_report_outbox (
    session_id TEXT PRIMARY KEY NOT NULL,
    dirty_at INTEGER,
    changed_at INTEGER,
    seen_updated_at TEXT,
    reported_hash TEXT,
    reported_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_pr_report_outbox_dirty ON pr_report_outbox(dirty_at);
`;

/**
 * On the main node: the PRs every session of the owner's machines reported,
 * one row per (owner, node, session) that has any, and per source node when
 * it last reported and since when it has reported all its sessions. A session
 * of a complete source without a row has no PRs.
 */
export const PR_REGISTRY_TABLES_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS pr_registry_sessions (
    owner TEXT NOT NULL,
    node_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    project_path TEXT,
    payload_json TEXT NOT NULL,
    reported_at INTEGER NOT NULL,
    PRIMARY KEY (owner, node_id, session_id)
);
CREATE TABLE IF NOT EXISTS pr_registry_sources (
    owner TEXT NOT NULL,
    node_id TEXT NOT NULL,
    reported_at INTEGER NOT NULL,
    complete_at INTEGER,
    PRIMARY KEY (owner, node_id)
);
`;

/**
 * Each PR's last known live status, keyed by its lower-cased URL. A merged or
 * closed PR does not change again, so it is never asked about twice.
 */
export const PULL_REQUEST_STATES_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS pull_request_states (
    pr_key TEXT PRIMARY KEY NOT NULL,
    title TEXT,
    status_json TEXT NOT NULL,
    checked_at DATETIME NOT NULL
);
`;

/** Database initialization and migrations create the per-user session bookmarks. */
export const SESSION_PINS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS session_pins (
    pin_id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE ON UPDATE CASCADE,
    UNIQUE(user_id, session_id)
);
CREATE INDEX IF NOT EXISTS idx_session_pins_user_order ON session_pins(user_id, pin_id DESC);
`;

export const INIT_SCHEMA_SQL = `
-- Initialize authentication database
PRAGMA foreign_keys = ON;

${USER_TABLE_SCHEMA_SQL}
-- Indexes for performance for user lookups
CREATE INDEX IF NOT EXISTS idx_users_username ON users(username);
CREATE INDEX IF NOT EXISTS idx_users_active ON users(is_active);

${API_KEYS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_api_keys_key ON api_keys(api_key);
CREATE INDEX IF NOT EXISTS idx_api_keys_user_id ON api_keys(user_id);
CREATE INDEX IF NOT EXISTS idx_api_keys_active ON api_keys(is_active);

${USER_CREDENTIALS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_user_credentials_user_id ON user_credentials(user_id);
CREATE INDEX IF NOT EXISTS idx_user_credentials_type ON user_credentials(credential_type);
CREATE INDEX IF NOT EXISTS idx_user_credentials_active ON user_credentials(is_active);

${USER_NOTIFICATION_PREFERENCES_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_user_notification_preferences_user_id ON user_notification_preferences(user_id);

${VAPID_KEYS_TABLE_SCHEMA_SQL}

${PUSH_SUBSCRIPTIONS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user_id ON push_subscriptions(user_id);

${NOTIFICATION_CHANNEL_ENDPOINTS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_notification_channel_endpoints_user_channel ON notification_channel_endpoints(user_id, channel);
CREATE INDEX IF NOT EXISTS idx_notification_channel_endpoints_enabled ON notification_channel_endpoints(enabled);

${PROJECTS_TABLE_SCHEMA_SQL}
-- NOTE: These indexes are created in migrations after legacy table-shape repairs.
-- Creating them here can fail on upgraded installs where projects lacks those columns.

${SESSIONS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_session_ids_lookup ON sessions(session_id);
-- NOTE: This index is created in migrations after sessions is rebuilt to include project_path.
-- Creating it here can fail on upgraded installs where the legacy sessions table has no project_path.

${LAST_SCANNED_AT_SQL}

${APP_CONFIG_TABLE_SCHEMA_SQL}

${PROVIDER_MODELS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_provider_models_provider_order
ON provider_models(provider, sort_order, id);

${USER_PREFERENCES_TABLE_SCHEMA_SQL}

${SESSION_DRAFTS_TABLE_SCHEMA_SQL}

${SUPERSEDED_PROVIDER_SESSIONS_TABLE_SCHEMA_SQL}

${SESSION_SIDE_WORK_TABLE_SCHEMA_SQL}

${CODEY_INBOUND_MESSAGES_TABLE_SCHEMA_SQL}

${CLAUDE_DESKTOP_ARCHIVE_TABLE_SCHEMA_SQL}
`;

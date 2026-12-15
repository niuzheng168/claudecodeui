import { getConnection } from '@/modules/database/connection.js';
import type { PullRequestLiveStatus, SessionPullRequest } from '@/shared/index.js';

type IndexRow = { signature: string; pull_requests_json: string };
type StateRow = { pr_key: string; title: string | null; status_json: string; checked_at: string };

/** One PR's last known live status. */
export type StoredPullRequestState = {
  title: string | null;
  status: PullRequestLiveStatus;
  checkedAt: string;
};

/**
 * The PRs last read from each session's transcript, and each PR's last known
 * status, so listing a whole project's PRs stays cheap.
 */
export const sessionPrIndexDb = {
  /** The stored list when it was read from the transcript state `signature` names, else null. */
  get(sessionId: string, signature: string): SessionPullRequest[] | null {
    const row = getConnection()
      .prepare('SELECT signature, pull_requests_json FROM session_pr_index WHERE session_id = ?')
      .get(sessionId) as IndexRow | undefined;
    if (!row || row.signature !== signature) return null;
    try {
      const parsed = JSON.parse(row.pull_requests_json) as unknown;
      return Array.isArray(parsed) ? parsed as SessionPullRequest[] : null;
    } catch {
      return null;
    }
  },

  put(sessionId: string, signature: string, pullRequests: SessionPullRequest[]): void {
    // Live status goes stale; it is kept per PR in pull_request_states instead.
    const stored = pullRequests.map(({ status: _status, ...pr }) => pr);
    getConnection()
      .prepare(
        `INSERT INTO session_pr_index (session_id, signature, pull_requests_json, indexed_at)
         VALUES (?, ?, ?, CURRENT_TIMESTAMP)
         ON CONFLICT(session_id) DO UPDATE SET
           signature = excluded.signature,
           pull_requests_json = excluded.pull_requests_json,
           indexed_at = CURRENT_TIMESTAMP`,
      )
      .run(sessionId, signature, JSON.stringify(stored));
  },

  getStates(keys: string[]): Map<string, StoredPullRequestState> {
    const states = new Map<string, StoredPullRequestState>();
    if (keys.length === 0) return states;
    const select = getConnection().prepare(
      'SELECT pr_key, title, status_json, checked_at FROM pull_request_states WHERE pr_key = ?',
    );
    for (const key of new Set(keys)) {
      const row = select.get(key) as StateRow | undefined;
      if (!row) continue;
      try {
        states.set(key, {
          title: row.title,
          status: JSON.parse(row.status_json) as PullRequestLiveStatus,
          checkedAt: row.checked_at,
        });
      } catch {
        // A damaged row is asked about again.
      }
    }
    return states;
  },

  putState(key: string, state: { title?: string | null; status: PullRequestLiveStatus }): void {
    getConnection()
      .prepare(
        `INSERT INTO pull_request_states (pr_key, title, status_json, checked_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(pr_key) DO UPDATE SET
           title = COALESCE(excluded.title, pull_request_states.title),
           status_json = excluded.status_json,
           checked_at = excluded.checked_at`,
      )
      .run(key, state.title ?? null, JSON.stringify(state.status), state.status.checkedAt ?? new Date().toISOString());
  },
};

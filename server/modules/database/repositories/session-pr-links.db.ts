import { getConnection } from '@/modules/database/connection.js';
import type { PullRequestPlatform } from '@/shared/index.js';

export type SessionPrLinkRow = {
  session_id: string;
  pr_url: string;
  platform: PullRequestPlatform;
  pr_number: number;
  repository: string | null;
  title: string | null;
  user_id: number | null;
  created_at: string;
};

const COLUMNS = 'session_id, pr_url, platform, pr_number, repository, title, user_id, created_at';

/** PRs the user linked to a session by hand; the transcript's own PRs are found elsewhere. */
export const sessionPrLinksDb = {
  /** Adds links, keeping an existing link (and the time it was made) as it is. */
  add(
    sessionId: string,
    links: Array<{
      prUrl: string;
      platform: PullRequestPlatform;
      prNumber: number;
      repository?: string | null;
      title?: string | null;
    }>,
    userId: number | null,
  ): void {
    const db = getConnection();
    const insert = db.prepare(
      `INSERT INTO session_pr_links (session_id, pr_url, platform, pr_number, repository, title, user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id, pr_url) DO UPDATE SET
         title = COALESCE(excluded.title, session_pr_links.title),
         repository = COALESCE(excluded.repository, session_pr_links.repository)`,
    );
    db.transaction(() => {
      for (const link of links) {
        insert.run(
          sessionId,
          link.prUrl,
          link.platform,
          link.prNumber,
          link.repository ?? null,
          link.title ?? null,
          userId,
        );
      }
    })();
  },

  remove(sessionId: string, prUrl: string): boolean {
    const result = getConnection()
      .prepare('DELETE FROM session_pr_links WHERE session_id = ? AND lower(pr_url) = lower(?)')
      .run(sessionId, prUrl);
    return result.changes > 0;
  },

  setTitle(prUrl: string, title: string): void {
    getConnection()
      .prepare('UPDATE session_pr_links SET title = ? WHERE lower(pr_url) = lower(?)')
      .run(title, prUrl);
  },

  listForSession(sessionId: string): SessionPrLinkRow[] {
    return getConnection()
      .prepare(`SELECT ${COLUMNS} FROM session_pr_links WHERE session_id = ? ORDER BY created_at DESC, rowid DESC`)
      .all(sessionId) as SessionPrLinkRow[];
  },
};

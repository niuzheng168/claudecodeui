import Database from 'better-sqlite3';

/** One line of the checklist card, in the vocabulary every harness's list uses. */
type ChecklistItem = { content: string; status: 'pending' | 'in_progress' | 'completed' };

// The tables Copilot creates in each session's own database.
const SCHEMA = `
  CREATE TABLE todos (id TEXT PRIMARY KEY, title TEXT, description TEXT, status TEXT DEFAULT 'pending',
    created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP);
  CREATE TABLE todo_deps (todo_id TEXT, depends_on TEXT, PRIMARY KEY (todo_id, depends_on));
`;

// Splits on semicolons outside comments, strings and quoted names.
const STATEMENTS = /(?:--[^\n]*|'(?:[^']|'')*'|"(?:[^"]|"")*"|[^;'"-]|-)+/g;
const CHANGES_ROWS = /^(?:\s|--[^\n]*\n)*(?:INSERT|REPLACE|UPDATE|DELETE)\b/i;

const ITEM_STATUS: Record<string, ChecklistItem['status']> = { in_progress: 'in_progress', done: 'completed', completed: 'completed' };

/**
 * Copilot keeps its checklist in a SQL table and records only the statements
 * that change it, never the list. The event reader replays them, in memory,
 * to draw the list each one left. Statements that change no rows, or
 * could run without end, are not replayed.
 */
export function createCopilotChecklist() {
  let database: Database.Database | null = null;

  return {
    /** The list after a query that touched it, or null for a query about something else. */
    apply(query: string): ChecklistItem[] | null {
      const statements = (query.match(STATEMENTS) ?? [])
        .filter((statement) => CHANGES_ROWS.test(statement) && /\btodos\b|\btodo_deps\b/i.test(statement));
      if (!statements.some((statement) => /\btodos\b/i.test(statement))) return null;
      if (!database) {
        database = new Database(':memory:');
        database.exec(SCHEMA);
      }
      for (const statement of statements) {
        if (/\bRECURSIVE\b/i.test(statement)) continue;
        try {
          database.prepare(statement).run();
        } catch {
          // Written for tables this session made itself; the rest of the list still stands.
        }
      }
      return (database.prepare('SELECT id, title, status FROM todos ORDER BY rowid').all() as Array<{ id: string; title: string | null; status: string | null }>)
        .map((row) => ({ content: row.title || String(row.id), status: ITEM_STATUS[row.status ?? ''] ?? 'pending' }));
    },
    close(): void {
      database?.close();
      database = null;
    },
  };
}

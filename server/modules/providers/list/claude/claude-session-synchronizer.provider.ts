import os from 'node:os';
import path from 'node:path';
import { createReadStream } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import readline from 'node:readline';

import { appConfigDb, sessionsDb } from '@/modules/database/index.js';
import { applyDiscoveredSessionParent } from '@/modules/providers/services/session-lineage.service.js';
import {
  buildLookupMap,
  findFilesRecursivelyCreatedAfter,
  normalizeSessionName,
  readFileTimestamps,
} from '@/shared/utils.js';
import type { IProviderSessionSynchronizer } from '@/shared/interfaces.js';

type ParsedSession = {
  sessionId: string;
  projectPath: string;
  sessionName?: string;
  parentSessionId?: string;
};

type TranscriptIdentity = {
  sessionId: string;
  projectPath: string;
  /** The session a CLI fork copied its history from, when the file is one. */
  copiedFrom?: string;
};

// The longest transcript tail read to find the session's last message.
const LAST_MESSAGE_TAIL_BYTES = 1024 * 1024;
// `app_config` key set once the sessions indexed before dates came from
// messages have been re-dated (see redateIndexedSessions).
const REDATED_BY_LAST_MESSAGE_KEY = 'claude_sessions_redated_by_last_message';
// `app_config` key set once the forks indexed under their source session have
// been indexed as themselves (see reindexForkedTranscripts).
const FORKS_REINDEXED_KEY = 'claude_forked_transcripts_reindexed';
// `app_config` key set once existing indexed Claude transcripts have had their
// native fork / hook parent lineage backfilled onto `parent_session_id`.
const PARENTS_INDEXED_KEY = 'claude_sessions_parents_indexed_v1';
// Claude Code names each top-level transcript `<session id>.jsonl`.
const SESSION_TRANSCRIPT_NAME = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

/**
 * Which session a transcript holds and the directory that session runs in.
 *
 * The file name says which session it is, not the first row. A fork made by
 * the Claude CLI (`--resume <id> --fork-session`, which Claude Desktop's fork
 * runs, often in a new worktree) begins with a copy of the source conversation
 * whose rows keep the source's `sessionId` and `cwd`; only the rows after it
 * carry the fork's own. Read by its first row, the fork was indexed as its
 * source: it never appeared, and the source's row pointed at the fork's file.
 * So the directory comes from the session's own first row, and from the copy
 * only while the fork has no turn of its own yet.
 * A transcript not named by a session id is identified by its first row.
 */
async function readTranscriptIdentity(filePath: string): Promise<TranscriptIdentity | null> {
  const fileSessionId = SESSION_TRANSCRIPT_NAME.exec(path.basename(filePath))?.[1];
  let copied: TranscriptIdentity | undefined;

  const fileStream = createReadStream(filePath);
  const lines = readline.createInterface({ input: fileStream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      let row: unknown;
      try {
        row = JSON.parse(line);
      } catch {
        // A blank, partially written or unrelated line.
        continue;
      }
      const data = row && typeof row === 'object' ? row as Record<string, unknown> : undefined;
      const sessionId = typeof data?.sessionId === 'string' ? data.sessionId : undefined;
      const projectPath = typeof data?.cwd === 'string' ? data.cwd : undefined;
      if (!sessionId || !projectPath) {
        continue;
      }
      if (!fileSessionId || sessionId === fileSessionId) {
        return { sessionId: fileSessionId ?? sessionId, projectPath, copiedFrom: copied?.copiedFrom };
      }
      copied ??= { sessionId: fileSessionId, projectPath, copiedFrom: sessionId };
    }
  } catch {
    // A missing or unreadable transcript is skipped so scans keep going.
    return null;
  } finally {
    lines.close();
    fileStream.destroy();
  }
  return copied ?? null;
}

/**
 * When the session last had a message: the `timestamp` of the transcript's
 * newest user or assistant row, as an ISO string. Claude Code also appends
 * rows when nothing is said: titles, the last prompt, the mode, and the cost
 * so far as its process exits. Claude Desktop ends that process when its user
 * archives the session there. Dated by the file instead, a session archived
 * days after its last message would turn recent, and the newer date would undo
 * an archive made in Codey (`sessionsDb.createSession`).
 * Undefined when the tail holds no message, such as a transcript with only
 * metadata so far; the file's modification time stands in then.
 * Also used by the Claude Desktop archive sync (claude-desktop-archive.service.ts)
 * to tell whether a session went on after Desktop last used it.
 */
export async function readLastMessageTime(filePath: string): Promise<string | undefined> {
  let tail: string;
  let partialFirstLine: boolean;
  try {
    const file = await open(filePath, 'r');
    try {
      const { size } = await file.stat();
      const length = Math.min(size, LAST_MESSAGE_TAIL_BYTES);
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await file.read(buffer, 0, length, size - length);
      tail = buffer.subarray(0, bytesRead).toString('utf8');
      partialFirstLine = length < size;
    } finally {
      await file.close();
    }
  } catch {
    return undefined;
  }

  const lines = tail.split('\n');
  for (let index = lines.length - 1; index >= (partialFirstLine ? 1 : 0); index -= 1) {
    let row: unknown;
    try {
      row = JSON.parse(lines[index]);
    } catch {
      // A line still being written, or not JSON.
      continue;
    }
    const data = row && typeof row === 'object' ? row as Record<string, unknown> : undefined;
    if (data?.type !== 'user' && data?.type !== 'assistant') {
      continue;
    }
    const time = typeof data.timestamp === 'string' ? Date.parse(data.timestamp) : Number.NaN;
    if (Number.isFinite(time)) {
      return new Date(time).toISOString();
    }
  }
  return undefined;
}

/**
 * Returns the newest non-empty `field` of this session's `type` metadata rows.
 * Claude appends each as one small JSON line, so only lines containing the
 * quoted type are parsed instead of every message in a long transcript.
 */
function findNewestMetadataValue(
  content: string,
  sessionId: string,
  type: string,
  field: string,
): string | undefined {
  const marker = `"${type}"`;
  for (let index = content.lastIndexOf(marker); index >= 0;) {
    const start = content.lastIndexOf('\n', index) + 1;
    const end = content.indexOf('\n', index);
    let row: unknown;
    try {
      row = JSON.parse(content.slice(start, end < 0 ? undefined : end));
    } catch {
      // A partially written or unrelated line.
    }
    const data = row && typeof row === 'object' ? row as Record<string, unknown> : undefined;
    const value = data?.type === type && data.sessionId === sessionId ? data[field] : undefined;
    if (typeof value === 'string' && value.trim()) {
      return value;
    }
    index = start > 0 ? content.lastIndexOf(marker, start - 1) : -1;
  }
  return undefined;
}

/**
 * Session indexer for Claude transcript artifacts.
 */
export class ClaudeSessionSynchronizer implements IProviderSessionSynchronizer {
  private readonly provider = 'claude' as const;
  private readonly claudeHome = path.join(os.homedir(), '.claude');

  /**
   * Returns true when a JSONL file is a subagent transcript or tool result
   * rather than a top-level session.
   *
   * Claude stores subagent transcripts under a `subagents/` directory and
   * tool results under a `tool-results/` directory, e.g.
   * `~/.claude/projects/<encoded-cwd>/<session-id>/subagents/agent-<id>.jsonl`.
   * Those files repeat the parent session's `sessionId`, so indexing them as
   * standalone sessions overwrites the parent row's `jsonl_path` and corrupts
   * the main session record. The recursive scan in `synchronize()` reaches
   * them, so both entry points must skip them.
   */
  private isSubagentTranscript(filePath: string): boolean {
    const pathParts = path.normalize(filePath).split(path.sep);
    return pathParts.includes('subagents') || pathParts.includes('tool-results');
  }

  /**
   * Scans ~/.claude/projects and upserts discovered sessions into DB.
   */
  async synchronize(since?: Date): Promise<number> {
    const nameMap = await buildLookupMap(path.join(this.claudeHome, 'history.jsonl'), 'sessionId', 'display');
    const files = await findFilesRecursivelyCreatedAfter(
      path.join(this.claudeHome, 'projects'),
      '.jsonl',
      since ?? null
    );

    let processed = 0;
    for (const filePath of files) {
      if (this.isSubagentTranscript(filePath)) {
        continue;
      }

      const parsed = await this.processSessionFile(filePath, nameMap);
      if (!parsed) {
        continue;
      }

      const timestamps = await this.readSessionTimestamps(filePath);
      const appSessionId = sessionsDb.createSession(
        parsed.sessionId,
        this.provider,
        parsed.projectPath,
        parsed.sessionName,
        timestamps.createdAt,
        timestamps.updatedAt,
        filePath
      );
      await applyDiscoveredSessionParent(appSessionId, this.provider, parsed.sessionId, parsed.parentSessionId);
      processed += 1;
    }

    if (!appConfigDb.get(REDATED_BY_LAST_MESSAGE_KEY)) {
      await this.redateIndexedSessions();
      appConfigDb.set(REDATED_BY_LAST_MESSAGE_KEY, new Date().toISOString());
    }

    if (!appConfigDb.get(FORKS_REINDEXED_KEY)) {
      await this.reindexForkedTranscripts();
      appConfigDb.set(FORKS_REINDEXED_KEY, new Date().toISOString());
    }

    if (!appConfigDb.get(PARENTS_INDEXED_KEY)) {
      await this.backfillSessionParents();
      appConfigDb.set(PARENTS_INDEXED_KEY, new Date().toISOString());
    }

    return processed;
  }

  /**
   * Parses and upserts one Claude session JSONL file.
   */
  async synchronizeFile(filePath: string): Promise<string | null> {
    if (!filePath.endsWith('.jsonl')) {
      return null;
    }
    if (this.isSubagentTranscript(filePath)) {
      return null;
    }

    const nameMap = await buildLookupMap(path.join(this.claudeHome, 'history.jsonl'), 'sessionId', 'display');
    const parsed = await this.processSessionFile(filePath, nameMap);
    if (!parsed) {
      return null;
    }

    const timestamps = await this.readSessionTimestamps(filePath);
    const appSessionId = sessionsDb.createSession(
      parsed.sessionId,
      this.provider,
      parsed.projectPath,
      parsed.sessionName,
      timestamps.createdAt,
      timestamps.updatedAt,
      filePath
    );
    await applyDiscoveredSessionParent(appSessionId, this.provider, parsed.sessionId, parsed.parentSessionId);
    return appSessionId;
  }

  /**
   * A session is created with its transcript file and updated at its last
   * message (see readLastMessageTime).
   */
  private async readSessionTimestamps(filePath: string): Promise<{ createdAt?: string; updatedAt?: string }> {
    const timestamps = await readFileTimestamps(filePath);
    return {
      createdAt: timestamps.createdAt,
      updatedAt: (await readLastMessageTime(filePath)) ?? timestamps.updatedAt,
    };
  }

  /**
   * Sessions indexed before dates came from messages carry their transcript's
   * modification time, which an exiting process can move days past the last
   * message. Scans index only transcripts created since the previous scan, and
   * the watcher only those that change, so a transcript that stays as it is
   * would keep that date; each session is moved back to its last message once
   * here. Only the date changes: indexing the transcript again would also
   * restore an archived project (`projectsDb.createProjectPath`).
   */
  private async redateIndexedSessions(): Promise<void> {
    for (const session of sessionsDb.getSessionsWithTranscriptPath()) {
      if (session.provider !== this.provider) {
        continue;
      }
      const lastMessageAt = await readLastMessageTime(session.jsonl_path);
      if (lastMessageAt) {
        sessionsDb.moveSessionUpdatedAtBack(session.session_id, lastMessageAt);
      }
    }
  }

  /**
   * Earlier versions indexed a CLI fork as the session it was copied from (see
   * readTranscriptIdentity). Scans only reach transcripts created since the
   * previous one, so a fork that stopped changing would stay hidden, and its
   * source would keep pointing at the fork's file until its own transcript
   * changed. Once, each fork is indexed as itself, then each session whose
   * transcript is not its own file is indexed again from that file.
   */
  private async reindexForkedTranscripts(): Promise<void> {
    const transcripts = (await findFilesRecursivelyCreatedAfter(path.join(this.claudeHome, 'projects'), '.jsonl', null))
      .filter((filePath) => !this.isSubagentTranscript(filePath));
    const transcriptByName = new Map(transcripts.map((filePath) => [path.basename(filePath), filePath]));

    for (const filePath of transcripts) {
      if ((await readTranscriptIdentity(filePath))?.copiedFrom) {
        await this.synchronizeFile(filePath);
      }
    }

    for (const session of sessionsDb.getSessionsWithTranscriptPath()) {
      if (session.provider !== this.provider || !session.provider_session_id) {
        continue;
      }
      const ownName = `${session.provider_session_id}.jsonl`;
      const ownTranscript = transcriptByName.get(ownName);
      if (path.basename(session.jsonl_path) !== ownName && ownTranscript) {
        await this.synchronizeFile(ownTranscript);
      }
    }
  }

  /**
   * One-time backfill of `parent_session_id` for existing native Claude CLI /
   * Desktop forks already in the database so they nest under their parent
   * without touching archive flags or timestamps.
   */
  private async backfillSessionParents(): Promise<void> {
    for (const session of sessionsDb.getSessionsWithTranscriptPath()) {
      if (session.provider !== this.provider) {
        continue;
      }
      const row = sessionsDb.getSessionById(session.session_id);
      if (!row || row.parent_session_id || row.parent_detached === 1) {
        continue;
      }
      try {
        const identity = await readTranscriptIdentity(session.jsonl_path);
        const providerSessionId = session.provider_session_id ?? identity?.sessionId ?? session.session_id;
        await applyDiscoveredSessionParent(
          session.session_id,
          this.provider,
          providerSessionId,
          identity?.copiedFrom,
        );
      } catch {
        // Skip unreadable/deleted transcripts during backfill.
      }
    }
  }

  /**
   * Extracts session metadata from one Claude JSONL session file.
   */
  private async processSessionFile(
    filePath: string,
    nameMap: Map<string, string>
  ): Promise<ParsedSession | null> {
    const identity = await readTranscriptIdentity(filePath);
    if (!identity) {
      return null;
    }
    const parsed: ParsedSession = {
      sessionId: identity.sessionId,
      projectPath: identity.projectPath,
      ...(identity.copiedFrom ? { parentSessionId: identity.copiedFrom } : {}),
    };

    // A transcript a session's context was cleared off stays on disk as an
    // earlier part of that conversation. Re-indexing it would list it as a
    // session of its own — and for a session discovered from disk, whose app
    // id is that transcript's id, it would hand the row back to the context
    // the user cleared.
    if (sessionsDb.isProviderSessionSuperseded(parsed.sessionId, this.provider)) {
      // Cleared before this file was ever indexed: its path is not on record
      // yet, and the history reader needs it to show that part.
      sessionsDb.recordSupersededTranscriptPath(parsed.sessionId, this.provider, filePath);
      return null;
    }

    // App-created sessions are keyed by an app id, so disk-discovered provider
    // ids must be resolved through the provider-id mapping first.
    const existingSession = sessionsDb.getSessionByProviderSessionId(parsed.sessionId)
      ?? sessionsDb.getSessionById(parsed.sessionId);
    // The upsert keeps the stored name when none is given, so an explicit
    // rename, or an automatic name written after this read, is never reverted.
    if (existingSession?.custom_name_source === 'user') {
      return parsed;
    }

    let content: string | undefined;
    try {
      content = await readFile(filePath, 'utf8');
    } catch {
      // Ignore missing/unreadable files so sync can continue.
    }

    // Like Claude Code, a native /rename outranks its generated title. Both
    // replace automatic names, including Codey's own generated title.
    const nativeTitle = content && (
      findNewestMetadataValue(content, parsed.sessionId, 'custom-title', 'customTitle')
      ?? findNewestMetadataValue(content, parsed.sessionId, 'ai-title', 'aiTitle')
    );
    if (nativeTitle) {
      return { ...parsed, sessionName: normalizeSessionName(nativeTitle, 'Untitled Claude Session') };
    }

    // The prompt fallbacks only name a session that has no name yet.
    const existingSessionName = existingSession?.custom_name;
    if (existingSessionName && existingSessionName !== 'Untitled Claude Session') {
      return parsed;
    }

    const sessionName = nameMap.get(parsed.sessionId)
      || (content && findNewestMetadataValue(content, parsed.sessionId, 'last-prompt', 'lastPrompt'));

    return {
      ...parsed,
      sessionName: normalizeSessionName(sessionName || undefined, 'Untitled Claude Session'),
    };
  }
}

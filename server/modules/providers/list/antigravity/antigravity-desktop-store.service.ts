import { open, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

import Database from 'better-sqlite3';

import {
  antigravityDesktopHome,
  antigravityDesktopProjectsDir,
} from '@/modules/providers/list/antigravity/antigravity-settings.service.js';
import {
  antigravityDesktopClient,
  parseFileUriToPath,
  readAntigravityDesktopProjectMap,
  type AntigravityDesktopClient,
} from '@/modules/providers/list/antigravity/antigravity-desktop.client.js';
import { createNormalizedMessage, readObjectRecord, readOptionalString } from '@/shared/index.js';
import type { AnyRecord, NormalizedMessage } from '@/shared/index.js';

const CONVERSATION_ID_RE = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const USER_REQUEST_TAG_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/;

export type DesktopConversationSummary = {
  id: string;
  title: string;
  projectPath: string;
  projectId?: string;
  createdAt: string;
  updatedAt: string;
  archived: boolean;
  running: boolean;
  parentConversationId?: string;
  transcriptPath: string;
  dbPath: string;
};

export type DesktopTranscriptRow = {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  model?: string;
  content?: string;
  thinking?: string;
  error?: string;
  input_tokens?: number;
  cache_read_tokens?: number;
  output_tokens?: number;
  tool_calls?: Array<{ name?: string; args?: unknown; id?: string }>;
};

export function isValidAntigravityConversationId(id: string): boolean {
  return CONVERSATION_ID_RE.test(id);
}

/** Path to a Desktop conversation's readable full transcript JSONL. */
export function desktopTranscriptPath(conversationId: string, desktopHome = antigravityDesktopHome()): string {
  if (!CONVERSATION_ID_RE.test(conversationId)) {
    throw new Error('Invalid Antigravity conversation ID.');
  }
  return path.join(desktopHome, 'brain', conversationId, '.system_generated', 'logs', 'transcript_full.jsonl');
}

/** Path to a Desktop conversation's SQLite trajectory database. */
export function desktopConversationDbPath(conversationId: string, desktopHome = antigravityDesktopHome()): string {
  if (!CONVERSATION_ID_RE.test(conversationId)) {
    throw new Error('Invalid Antigravity conversation ID.');
  }
  return path.join(desktopHome, 'conversations', `${conversationId}.db`);
}

/** Path to a Desktop conversation's brain directory. */
export function desktopBrainDir(conversationId: string, desktopHome = antigravityDesktopHome()): string {
  if (!CONVERSATION_ID_RE.test(conversationId)) {
    throw new Error('Invalid Antigravity conversation ID.');
  }
  return path.join(desktopHome, 'brain', conversationId);
}

/**
 * Checks whether a transcript path points to an Antigravity Desktop brain log
 * (`~/.gemini/antigravity/brain/<uuid>/.system_generated/logs/transcript_full.jsonl`)
 * rather than a Codey-owned SDK journal (`~/.local/share/codey-antigravity/sessions/<uuid>/messages.jsonl`).
 */
export function isDesktopTranscriptPath(
  filePath: string | null | undefined,
  desktopHome = antigravityDesktopHome(),
): boolean {
  if (!filePath) return false;
  const resolved = path.resolve(filePath);
  const brainRoot = path.resolve(desktopHome, 'brain');
  const relative = path.relative(brainRoot, resolved);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    return false;
  }
  const segments = relative.split(path.sep);
  return segments.length === 4
    && CONVERSATION_ID_RE.test(segments[0])
    && segments[1] === '.system_generated'
    && segments[2] === 'logs'
    && segments[3] === 'transcript_full.jsonl';
}

/** Extracts the conversation UUID from a Desktop `transcript_full.jsonl` path. */
export function extractConversationIdFromDesktopTranscript(
  filePath: string,
  desktopHome = antigravityDesktopHome(),
): string | null {
  if (!isDesktopTranscriptPath(filePath, desktopHome)) return null;
  const relative = path.relative(path.resolve(desktopHome, 'brain'), path.resolve(filePath));
  return relative.split(path.sep)[0] ?? null;
}

/**
 * Strips Antigravity Desktop's synthetic XML envelope (`<USER_REQUEST>...</USER_REQUEST>`,
 * `<ADDITIONAL_METADATA>`, `<USER_SETTINGS_CHANGE>`) from `USER_INPUT` content.
 */
export function extractDesktopUserPromptText(rawContent: string): string {
  const match = USER_REQUEST_TAG_RE.exec(rawContent);
  if (match) return match[1].trim();
  const stripped = rawContent
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
    .trim();
  return stripped || rawContent.trim();
}

/**
 * Strips the leading `Created At: ...\nCompleted At: ...` header lines that
 * Antigravity's `GENERIC` tool result rows emit.
 */
function stripToolResultTimestamps(raw: string): string {
  const lines = raw.split(/\r?\n/);
  let index = 0;
  while (index < lines.length && /^(?:Created At|Completed At):\s+\d{4}-\d{2}-\d{2}T/.test(lines[index])) {
    index += 1;
  }
  return lines.slice(index).join('\n').trim();
}

/** Parses `annotations/<uuid>.pbtxt` for `title` and `archived` flags. */
export function parseAnnotationPbtxt(text: string): { title?: string; archived: boolean } {
  let title: string | undefined;
  const titleMatch = /\btitle:\s*"((?:[^"\\]|\\.)*)"/.exec(text);
  if (titleMatch) {
    try {
      title = JSON.parse(`"${titleMatch[1]}"`) as string;
    } catch {
      title = titleMatch[1];
    }
  }
  const archived = /\barchived:\s*true\b/.test(text);
  return { title, archived };
}

async function readDesktopAnnotation(
  conversationId: string,
  desktopHome: string,
): Promise<{ title?: string; archived: boolean }> {
  try {
    const text = await readFile(path.join(desktopHome, 'annotations', `${conversationId}.pbtxt`), 'utf8');
    return parseAnnotationPbtxt(text);
  } catch {
    return { archived: false };
  }
}

function normalizeIsoTimestamp(value: string | undefined | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  // SQLite rows look like `2026-12-02 11:36:50.146343886+00:00` (9-digit nanos).
  // Truncate fractional seconds to ms so Date.parse handles every runtime cleanly.
  const normalized = trimmed
    .replace(' ', 'T')
    .replace(/(\.\d{3})\d+/, '$1');
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function parseFirstWorkspaceUri(workspaceUrisJson: string | undefined | null): string | null {
  if (!workspaceUrisJson) return null;
  try {
    const parsed = JSON.parse(workspaceUrisJson);
    if (Array.isArray(parsed)) {
      for (const entry of parsed) {
        const resolved = parseFileUriToPath(typeof entry === 'string' ? entry : null);
        if (resolved) return resolved;
      }
    }
  } catch {
    // Fallback to plain URI string.
    return parseFileUriToPath(workspaceUrisJson);
  }
  return null;
}

function normalizeDesktopModel(rawModel: string | undefined): { model?: string; effort?: string } {
  if (!rawModel) return {};
  const trimmed = rawModel.trim();
  if (!trimmed) return {};
  const match = /^(gemini-[a-z0-9._-]+?)-(minimal|low|medium|high|xhigh|extra_high)$/i.exec(trimmed);
  if (!match) return { model: trimmed };
  const effort = match[2].toLowerCase() === 'xhigh' ? 'extra_high' : match[2].toLowerCase();
  return { model: match[1], effort };
}

/**
 * Reads the first timestamp from `transcript_full.jsonl` when `createdAt` is
 * unavailable from `ConversationService`.
 */
async function readTranscriptFirstTimestamp(transcriptPath: string): Promise<string | null> {
  let file;
  try {
    file = await open(transcriptPath, 'r');
    const buffer = Buffer.alloc(4096);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const firstLine = buffer.subarray(0, bytesRead).toString('utf8').split('\n')[0];
    if (!firstLine) return null;
    const row = readObjectRecord(JSON.parse(firstLine));
    return normalizeIsoTimestamp(readOptionalString(row?.created_at));
  } catch {
    return null;
  } finally {
    await file?.close().catch(() => undefined);
  }
}

type SqliteSummaryRow = {
  conversation_id: string;
  title: string;
  preview: string;
  last_modified_time: string;
  workspace_uris: string;
  status: string;
  project_id: string;
  parent_conversation_id: string;
  not_fully_idle: number;
};

function readSummariesFromSqlite(desktopHome: string): Map<string, SqliteSummaryRow> {
  const rows = new Map<string, SqliteSummaryRow>();
  const dbPath = path.join(desktopHome, 'conversation_summaries.db');
  let db: Database.Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const records = db.prepare(
      `SELECT conversation_id, title, preview, last_modified_time, workspace_uris,
              status, project_id, parent_conversation_id, not_fully_idle
       FROM conversation_summaries`,
    ).all() as SqliteSummaryRow[];
    for (const record of records) {
      if (typeof record.conversation_id === 'string' && CONVERSATION_ID_RE.test(record.conversation_id)) {
        rows.set(record.conversation_id, record);
      }
    }
  } catch {
    // Missing or unreadable summaries DB (e.g. Desktop not installed on this host).
  } finally {
    db?.close();
  }
  return rows;
}

/**
 * Lists top-level Antigravity Desktop conversations on this host by combining
 * `conversation_summaries.db`, `~/.gemini/config/projects/*.json`,
 * `annotations/*.pbtxt`, and (when running) `ConversationService/ListConversations`.
 *
 * Subagent conversations (`parent_conversation_id` set) are omitted so they do
 * not clutter the Codey sidebar as standalone sessions.
 */
export async function listDesktopConversations(options: {
  desktopHome?: string;
  projectsDir?: string;
  client?: AntigravityDesktopClient;
} = {}): Promise<DesktopConversationSummary[]> {
  const desktopHome = options.desktopHome ?? antigravityDesktopHome();
  const projectsDir = options.projectsDir ?? antigravityDesktopProjectsDir();
  const client = options.client ?? antigravityDesktopClient;

  const [projectMap, liveList] = await Promise.all([
    readAntigravityDesktopProjectMap(projectsDir),
    client.listConversations({ includeArchived: true }).catch(() => null),
  ]);
  const sqliteMap = readSummariesFromSqlite(desktopHome);

  const ids = new Set<string>();
  for (const id of sqliteMap.keys()) ids.add(id);
  for (const conv of liveList ?? []) {
    if (CONVERSATION_ID_RE.test(conv.id)) ids.add(conv.id);
  }
  const liveById = new Map((liveList ?? []).map((conv) => [conv.id, conv]));

  const results: DesktopConversationSummary[] = [];
  for (const id of ids) {
    const sqlite = sqliteMap.get(id);
    const live = liveById.get(id);

    const parentId = readOptionalString(live?.metadata?.parentConversationId)
      ?? readOptionalString(sqlite?.parent_conversation_id);
    if (parentId) continue; // Subagent conversation — never list as a top-level Codey session.

    const projectId = readOptionalString(live?.metadata?.projectId)
      ?? readOptionalString(sqlite?.project_id);
    const projectPath = parseFirstWorkspaceUri(sqlite?.workspace_uris)
      ?? (projectId ? projectMap.get(projectId)?.[0] ?? null : null);
    if (!projectPath) continue;

    const transcriptPath = desktopTranscriptPath(id, desktopHome);
    const dbPath = desktopConversationDbPath(id, desktopHome);
    let transcriptStat;
    try {
      transcriptStat = await stat(transcriptPath);
    } catch {
      transcriptStat = null;
    }
    let dbExists = false;
    try {
      await stat(dbPath);
      dbExists = true;
    } catch {
      dbExists = false;
    }
    if (!transcriptStat && !dbExists) continue;

    const annotation = live?.annotations
      ? { title: readOptionalString(live.annotations.title), archived: Boolean(live.annotations.archived) }
      : await readDesktopAnnotation(id, desktopHome);

    const title = annotation.title
      ?? readOptionalString(sqlite?.title)
      ?? readOptionalString(live?.state?.summary)
      ?? readOptionalString(sqlite?.preview)
      ?? 'Antigravity Session';

    const updatedAt = normalizeIsoTimestamp(live?.state?.updateTime)
      ?? normalizeIsoTimestamp(sqlite?.last_modified_time)
      ?? transcriptStat?.mtime.toISOString()
      ?? new Date().toISOString();

    const createdAt = normalizeIsoTimestamp(live?.metadata?.createTime)
      ?? (transcriptStat ? await readTranscriptFirstTimestamp(transcriptPath) : null)
      ?? updatedAt;

    const running = live?.state?.runState === 'RUN_STATE_RUNNING'
      || live?.state?.runState === 'RUN_STATE_CANCELLING'
      || (!live && (sqlite?.status === 'CASCADE_RUN_STATUS_RUNNING' || Boolean(sqlite?.not_fully_idle)));

    results.push({
      id,
      title,
      projectPath,
      projectId,
      createdAt,
      updatedAt,
      archived: annotation.archived,
      running,
      transcriptPath,
      dbPath,
    });
  }

  return results;
}

/**
 * Checks whether a single Desktop conversation exists on disk or in the live
 * `language_server` and returns its summary.
 */
export async function readDesktopConversationSummary(
  conversationId: string,
  options: {
    desktopHome?: string;
    projectsDir?: string;
    client?: AntigravityDesktopClient;
  } = {},
): Promise<DesktopConversationSummary | null> {
  if (!CONVERSATION_ID_RE.test(conversationId)) return null;
  const desktopHome = options.desktopHome ?? antigravityDesktopHome();
  const projectsDir = options.projectsDir ?? antigravityDesktopProjectsDir();
  const client = options.client ?? antigravityDesktopClient;

  const [projectMap, live] = await Promise.all([
    readAntigravityDesktopProjectMap(projectsDir),
    client.getConversation(conversationId).catch(() => null),
  ]);
  const sqlite = readSummariesFromSqlite(desktopHome).get(conversationId);
  if (!sqlite && !live) return null;

  const parentId = readOptionalString(live?.metadata?.parentConversationId)
    ?? readOptionalString(sqlite?.parent_conversation_id);
  if (parentId) return null;

  const projectId = readOptionalString(live?.metadata?.projectId)
    ?? readOptionalString(sqlite?.project_id);
  const projectPath = parseFirstWorkspaceUri(sqlite?.workspace_uris)
    ?? (projectId ? projectMap.get(projectId)?.[0] ?? null : null);
  if (!projectPath) return null;

  const transcriptPath = desktopTranscriptPath(conversationId, desktopHome);
  const dbPath = desktopConversationDbPath(conversationId, desktopHome);
  const transcriptStat = await stat(transcriptPath).catch(() => null);
  const dbStat = await stat(dbPath).catch(() => null);
  if (!transcriptStat && !dbStat) return null;

  const annotation = live?.annotations
    ? { title: readOptionalString(live.annotations.title), archived: Boolean(live.annotations.archived) }
    : await readDesktopAnnotation(conversationId, desktopHome);

  const title = annotation.title
    ?? readOptionalString(sqlite?.title)
    ?? readOptionalString(live?.state?.summary)
    ?? readOptionalString(sqlite?.preview)
    ?? 'Antigravity Session';

  const updatedAt = normalizeIsoTimestamp(live?.state?.updateTime)
    ?? normalizeIsoTimestamp(sqlite?.last_modified_time)
    ?? transcriptStat?.mtime.toISOString()
    ?? new Date().toISOString();

  const createdAt = normalizeIsoTimestamp(live?.metadata?.createTime)
    ?? (transcriptStat ? await readTranscriptFirstTimestamp(transcriptPath) : null)
    ?? updatedAt;

  const running = live?.state?.runState === 'RUN_STATE_RUNNING'
    || live?.state?.runState === 'RUN_STATE_CANCELLING'
    || (!live && (sqlite?.status === 'CASCADE_RUN_STATUS_RUNNING' || Boolean(sqlite?.not_fully_idle)));

  return {
    id: conversationId,
    title,
    projectPath,
    projectId,
    createdAt,
    updatedAt,
    archived: annotation.archived,
    running,
    transcriptPath,
    dbPath,
  };
}

/**
 * Parses Antigravity Desktop's `transcript_full.jsonl` rows into Codey's
 * `NormalizedMessage[]` format with deterministic, stable IDs so live polling
 * updates replace/deduplicate cleanly across reloads.
 */
export function normalizeDesktopTranscriptRows(
  rows: DesktopTranscriptRow[],
  sessionId: string,
): {
  messages: NormalizedMessage[];
  latestModel?: string;
  latestEffort?: string;
  nativeUsage: {
    steps: Map<number, { input: number; output: number; cached: number }>;
    latestModel?: string;
  };
} {
  const messages: NormalizedMessage[] = [];
  const pendingTools: Array<{ toolId: string; toolName: string }> = [];
  const usageSteps = new Map<number, { input: number; output: number; cached: number }>();
  let latestModel: string | undefined;
  let latestEffort: string | undefined;
  let usageLatestModel: string | undefined;
  let usageNewestStep = -1;
  let fallbackIndex = 0;

  const validCount = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

  for (const row of rows) {
    const stepIndex = typeof row.step_index === 'number' && Number.isSafeInteger(row.step_index)
      ? row.step_index
      : fallbackIndex;
    fallbackIndex += 1;

    const timestamp = normalizeIsoTimestamp(row.created_at) ?? undefined;
    const type = typeof row.type === 'string' ? row.type : '';
    const source = typeof row.source === 'string' ? row.source : '';
    const status = typeof row.status === 'string' ? row.status : '';

    if (source === 'USER_EXPLICIT' && type === 'USER_INPUT') {
      pendingTools.length = 0;
      const content = extractDesktopUserPromptText(typeof row.content === 'string' ? row.content : '');
      if (content) {
        const messageId = `ag-step-${stepIndex}:user`;
        messages.push(createNormalizedMessage({
          id: messageId,
          forkAnchorId: messageId,
          provider: 'antigravity',
          sessionId,
          kind: 'text',
          role: 'user',
          content,
          timestamp,
        }));
      }
      continue;
    }

    if (source === 'MODEL' && type === 'PLANNER_RESPONSE') {
      pendingTools.length = 0;
      const parsedModel = normalizeDesktopModel(row.model);
      if (parsedModel.model) latestModel = parsedModel.model;
      if (parsedModel.effort) latestEffort = parsedModel.effort;

      const explicitStep = validCount(row.step_index);
      if (explicitStep !== undefined) {
        if (typeof row.model === 'string' && row.model.trim() && explicitStep >= usageNewestStep) {
          usageNewestStep = explicitStep;
          usageLatestModel = row.model.trim().replace(/-(?:minimal|low|medium|high|xhigh|extra_high)$/i, '');
        }
        const input = validCount(row.input_tokens);
        const output = validCount(row.output_tokens);
        const cached = validCount(row.cache_read_tokens) ?? 0;
        if (input !== undefined && output !== undefined && input + cached + output > 0) {
          usageSteps.set(explicitStep, { input: input + cached, output, cached });
        }
      }

      const thinking = typeof row.thinking === 'string' ? row.thinking.trim() : '';
      if (thinking) {
        messages.push(createNormalizedMessage({
          id: `ag-step-${stepIndex}:thinking`,
          provider: 'antigravity',
          sessionId,
          kind: 'thinking',
          content: thinking,
          model: parsedModel.model,
          timestamp,
        }));
      }

      const content = typeof row.content === 'string' ? row.content : '';
      if (content.trim()) {
        const messageId = `ag-step-${stepIndex}:assistant`;
        messages.push(createNormalizedMessage({
          id: messageId,
          forkAnchorId: messageId,
          provider: 'antigravity',
          sessionId,
          kind: 'text',
          role: 'assistant',
          content,
          model: parsedModel.model,
          timestamp,
        }));
      }

      if (Array.isArray(row.tool_calls)) {
        row.tool_calls.forEach((call, callIndex) => {
          const toolName = readOptionalString(call?.name) ?? 'tool';
          const toolId = readOptionalString(call?.id) ?? `ag-step-${stepIndex}-tc-${callIndex}`;
          pendingTools.push({ toolId, toolName });
          messages.push(createNormalizedMessage({
            id: `${toolId}:call`,
            provider: 'antigravity',
            sessionId,
            kind: 'tool_use',
            toolId,
            toolName,
            toolInput: call?.args ?? {},
            timestamp,
          }));
        });
      }
      continue;
    }

    if (source === 'MODEL' && type !== 'PLANNER_RESPONSE' && type !== 'USER_INPUT') {
      const matched = pendingTools.shift();
      if (!matched) continue;
      if (status === 'RUNNING') continue;
      const rawContent = typeof row.content === 'string' ? stripToolResultTimestamps(row.content) : '';
      const errorText = typeof row.error === 'string' ? row.error : '';
      const isError = status === 'ERROR' || Boolean(errorText);
      messages.push(createNormalizedMessage({
        id: `${matched.toolId}:result`,
        provider: 'antigravity',
        sessionId,
        kind: 'tool_result',
        toolId: matched.toolId,
        toolName: matched.toolName,
        content: errorText || rawContent,
        isError,
        timestamp,
      }));
      continue;
    }

    if (type === 'CHECKPOINT' || type === 'COMPACTION') {
      const content = typeof row.content === 'string' && row.content.trim()
        ? row.content.trim()
        : 'Context compacted.';
      const messageId = `ag-step-${stepIndex}:compact`;
      messages.push(createNormalizedMessage({
        id: messageId,
        forkAnchorId: messageId,
        provider: 'antigravity',
        sessionId,
        kind: 'text',
        role: 'assistant',
        content,
        compact: { phase: 'done' },
        isCompactSummary: true,
        timestamp,
      }));
      continue;
    }

    if (type === 'ERROR_MESSAGE') {
      const content = typeof row.content === 'string' ? row.content.trim() : '';
      if (content) {
        messages.push(createNormalizedMessage({
          id: `ag-step-${stepIndex}:error`,
          provider: 'antigravity',
          sessionId,
          kind: 'error',
          content,
          timestamp,
        }));
      }
    }
  }

  return {
    messages,
    latestModel,
    latestEffort,
    nativeUsage: { steps: usageSteps, latestModel: usageLatestModel },
  };
}

/**
 * Reads and parses a Desktop `transcript_full.jsonl` file into normalized Codey messages.
 */
export async function readDesktopTranscriptMessages(
  transcriptPath: string,
  sessionId: string,
): Promise<{
  messages: NormalizedMessage[];
  latestModel?: string;
  latestEffort?: string;
  nativeUsage: {
    steps: Map<number, { input: number; output: number; cached: number }>;
    latestModel?: string;
  };
  rowCount: number;
}> {
  let content: string;
  try {
    content = await readFile(transcriptPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { messages: [], rowCount: 0, nativeUsage: { steps: new Map() } };
    }
    throw error;
  }

  const rows: DesktopTranscriptRow[] = [];
  let start = 0;
  while (start < content.length) {
    const nl = content.indexOf('\n', start);
    const end = nl === -1 ? content.length : nl;
    const rawLine = end > start && content.charCodeAt(end - 1) === 13
      ? content.slice(start, end - 1)
      : content.slice(start, end);
    start = nl === -1 ? content.length : nl + 1;
    if (!rawLine || !rawLine.trim()) continue;
    try {
      const parsed = readObjectRecord(JSON.parse(rawLine));
      if (parsed) rows.push(parsed as unknown as DesktopTranscriptRow);
    } catch {
      // A live writer may still be appending the final line.
    }
  }

  const normalized = normalizeDesktopTranscriptRows(rows, sessionId);
  return { ...normalized, rowCount: rows.length };
}

/**
 * Lists currently running Antigravity Desktop conversations (used by
 * `sessionsService.listRunningSessions()` so active Desktop turns appear with
 * live running indicators in Codey's sidebar and Workbench).
 */
export async function listBusyAntigravityDesktopSessions(options: {
  desktopHome?: string;
  projectsDir?: string;
  client?: AntigravityDesktopClient;
} = {}): Promise<Array<{ providerSessionId: string; startedAt: number }>> {
  const summaries = await listDesktopConversations(options).catch(() => []);
  const busy: Array<{ providerSessionId: string; startedAt: number }> = [];
  for (const summary of summaries) {
    if (!summary.running) continue;
    const parsed = Date.parse(summary.updatedAt);
    busy.push({
      providerSessionId: summary.id,
      startedAt: Number.isFinite(parsed) ? parsed : Date.now(),
    });
  }
  return busy;
}

/**
 * Checks whether a given Antigravity conversation ID belongs to Antigravity Desktop
 * (as opposed to Codey's own SDK store).
 */
export async function hasDesktopConversation(
  conversationId: string,
  desktopHome = antigravityDesktopHome(),
): Promise<boolean> {
  if (!CONVERSATION_ID_RE.test(conversationId)) return false;
  const transcript = desktopTranscriptPath(conversationId, desktopHome);
  const db = desktopConversationDbPath(conversationId, desktopHome);
  const [hasTranscript, hasDb] = await Promise.all([
    stat(transcript).then(() => true, () => false),
    stat(db).then(() => true, () => false),
  ]);
  return hasTranscript || hasDb;
}

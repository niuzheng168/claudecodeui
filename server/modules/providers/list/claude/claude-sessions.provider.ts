import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

import type { IProviderSessions } from '@/shared/interfaces.js';
import type {
  AnyRecord,
  BackgroundTaskOutput,
  BackgroundTaskSummary,
  FetchHistoryOptions,
  FetchHistoryResult,
  NormalizedMessage,
  SubagentActivity,
  SubagentInfo,
  SubagentTranscript,
  SubagentTranscriptPageRequest,
  SubagentTranscriptStatus,
  TaskUsage,
  WorkflowAgentActivity,
  WorkflowAgentInfo,
  WorkflowAgentProgress,
  WorkflowInfo,
} from '@/shared/types.js';
import { parseFilesInputTag } from '@/shared/image-attachments.js';
import { prepareTranscriptMessages, truncateNestedOutput } from '@/shared/message-unification.js';
import {
  AppError,
  createNormalizedMessage,
  generateMessageId,
  isClaudeNonTurnMessageRow,
  isPathInsideDirectory,
  isPlaceholderProviderModel,
  pageSubagentTranscript,
  readObjectRecord,
  resolvePathUnderRoots,
  sliceTailPage,
  stripAnsiSequences,
  truncateSubagentActivity,
} from '@/shared/utils.js';
import { sessionsDb } from '@/modules/database/index.js';
import { getClaudeSDKSessionStartTime } from '@/modules/providers/list/claude/claude-runtime.provider.js';
import { findForeignSessionProcess } from '@/modules/providers/list/claude/claude-session-owner.service.js';
import {
  readClaudeSessionTokens,
  resolveClaudeContextWindow,
  summarizeClaudeTokenUsage,
} from '@/modules/providers/services/provider-token-usage.service.js';

const PROVIDER = 'claude';

/**
 * Upper bound on how much of a subagent's timeline is sent to the client. A
 * long-running agent can record hundreds of tool calls, and the transcript only
 * ever shows them behind a collapsed header, so shipping the whole history on
 * every load costs far more than it shows. The newest steps are the ones
 * kept: a running agent's timeline is polled for what it is doing now, and
 * the card says how many earlier ones were left out.
 */
const MAX_TRANSMITTED_SUBAGENT_ACTIVITIES = 200;

type ClaudeToolResult = {
  content: unknown;
  isError: boolean;
  subagentTools?: SubagentActivity[];
  subagent?: SubagentInfo;
  workflow?: WorkflowInfo;
  toolUseResult?: unknown;
};

type ClaudeHistoryResult =
  | AnyRecord[]
  | {
    messages?: AnyRecord[];
    total?: number;
    hasMore?: boolean;
  };

type ClaudeHistoryMessagesResult =
  | AnyRecord[]
  | {
    messages: AnyRecord[];
    total: number;
    hasMore: boolean;
    offset?: number;
    limit?: number | null;
  };

type ClaudeSubagentTranscript = {
  activity: SubagentActivity[];
  model?: string;
  /** When the agent's first row was written: the moment it was spawned. */
  startedAt?: string;
  /** The task the agent was spawned with: its transcript's first prompt. */
  prompt?: string;
};

/**
 * The text a user-role row of an agent transcript carries for the reader:
 * the task it was spawned with or a message sent to it later. Injected rows —
 * reminders, interruption banners, the notifications of the agent's own
 * background work — are bookkeeping and read as nothing.
 */
function readSubagentPromptText(content: unknown): string {
  const parts = typeof content === 'string'
    ? [content]
    : Array.isArray(content)
      ? content.filter((part: AnyRecord) => part?.type === 'text' && typeof part.text === 'string').map((part: AnyRecord) => String(part.text))
      : [];
  return parts
    .map((part) => unwrapPastedContent(part).trim())
    .filter((part) => part && !isInternalContent(part) && !part.startsWith('<task-notification>'))
    .join('\n\n');
}

/**
 * Flattens one subagent transcript into the shared activity timeline.
 *
 * Assistant prose and reasoning are kept alongside the tool calls so the
 * transcript can replay what the agent actually did rather than listing tool
 * names with no narrative. The turns the agent was sent — its task and any
 * `SendMessage` follow-up — are kept only for the full-transcript viewer
 * (`includeUserTurns`); the preview history attaches is the agent's own work.
 */
async function readClaudeSubagentTranscript(
  filePath: string,
  { includeUserTurns = false }: { includeUserTurns?: boolean } = {},
): Promise<ClaudeSubagentTranscript> {
  const activity: SubagentActivity[] = [];
  const transcript: ClaudeSubagentTranscript = { activity };
  const toolsById = new Map<string, SubagentActivity>();

  try {
    const fileStream = fs.createReadStream(filePath);
    const rl = readline.createInterface({
      input: fileStream,
      crlfDelay: Infinity,
    });

    for await (const line of rl) {
      if (!line.trim()) {
        continue;
      }

      try {
        const entry = JSON.parse(line) as AnyRecord;
        if (isClaudeNonTurnMessageRow(entry)) {
          continue;
        }
        const timestamp = typeof entry.timestamp === 'string' ? entry.timestamp : undefined;
        if (timestamp && !transcript.startedAt) {
          transcript.startedAt = timestamp;
        }

        if (entry.message?.role === 'assistant' && Array.isArray(entry.message?.content)) {
          if (typeof entry.message.model === 'string') {
            transcript.model = entry.message.model;
          }

          for (const part of entry.message.content as AnyRecord[]) {
            if (part.type === 'tool_use') {
              const tool: SubagentActivity = {
                kind: 'tool',
                toolId: String(part.id ?? ''),
                toolName: String(part.name ?? 'Tool'),
                toolInput: part.input,
                timestamp,
              };
              activity.push(tool);
              if (tool.toolId) {
                toolsById.set(tool.toolId, tool);
              }
              continue;
            }
            if (part.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
              activity.push({ kind: 'text', content: part.text, timestamp });
              continue;
            }
            if (part.type === 'thinking' && typeof part.thinking === 'string' && part.thinking.trim()) {
              activity.push({ kind: 'thinking', content: part.thinking, timestamp });
            }
          }
        }

        if (entry.message?.role === 'user' && entry.isMeta !== true) {
          const prompt = readSubagentPromptText(entry.message.content);
          if (prompt) {
            transcript.prompt ??= prompt;
            if (includeUserTurns) {
              activity.push({ kind: 'user', content: prompt, timestamp });
            }
          }
        }

        if (entry.message?.role === 'user' && Array.isArray(entry.message?.content)) {
          for (const part of entry.message.content as AnyRecord[]) {
            if (part.type !== 'tool_result') {
              continue;
            }

            const tool = toolsById.get(String(part.tool_use_id ?? ''));
            if (!tool) {
              continue;
            }

            // An agent the agent spawned writes a transcript of its own; its
            // id is what opens that one from this one.
            const nestedAgentId = readLaunchAgentId(entry.toolUseResult);
            if (nestedAgentId) {
              tool.agentId = nestedAgentId;
            }
            tool.toolResult = {
              content: typeof part.content === 'string'
                ? part.content
                : Array.isArray(part.content)
                  ? part.content
                    .map((contentPart: AnyRecord) => contentPart?.text || '')
                    .join('\n')
                  : JSON.stringify(part.content),
              isError: Boolean(part.is_error),
            };
          }
        }
      } catch {
        // Skip malformed lines that can happen during concurrent writes.
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`Error parsing agent file ${filePath}:`, message);
  }

  return transcript;
}

type ClaudeSubagentMeta = {
  agentType?: string;
  description?: string;
  /**
   * Set by current CLIs once the agent has finished. Older ones never write
   * it, so its absence says nothing on its own.
   */
  finished?: boolean;
};

/** Reads the sidecar `.meta.json` Claude writes next to a subagent transcript. */
async function readClaudeSubagentMeta(metaPath: string): Promise<ClaudeSubagentMeta> {
  try {
    const parsed = JSON.parse(await fsp.readFile(metaPath, 'utf8')) as AnyRecord;
    return {
      agentType: typeof parsed.agentType === 'string' ? parsed.agentType : undefined,
      description: typeof parsed.description === 'string' ? parsed.description : undefined,
      finished: parsed.finished === true ? true : undefined,
    };
  } catch {
    return {};
  }
}

/**
 * Resolves where a subagent's transcript lives.
 *
 * Current Claude versions write it to
 * `<projectDir>/<providerSessionId>/subagents/agent-<agentId>.jsonl`; older
 * ones dropped it next to the parent transcript. Both are checked, newest
 * layout first, because a project directory usually holds sessions from
 * several CLI versions.
 */
async function findClaudeSubagentTranscript(
  projectDirectory: string,
  providerSessionId: string,
  agentId: string,
): Promise<{ transcriptPath: string; metaPath: string } | null> {
  const candidates = [
    path.join(projectDirectory, providerSessionId, 'subagents', `agent-${agentId}.jsonl`),
    path.join(projectDirectory, `agent-${agentId}.jsonl`),
  ];

  for (const transcriptPath of candidates) {
    try {
      await fsp.access(transcriptPath);
      return { transcriptPath, metaPath: transcriptPath.replace(/\.jsonl$/, '.meta.json') };
    } catch {
      // Try the next layout.
    }
  }

  return null;
}

/**
 * Reads which agents a workflow run spawned and how far each got.
 *
 * The run appends one record per event to `<transcriptDir>/journal.jsonl`:
 * `started` names the agent (and the label and phase the script gave it, when
 * it gave any), `result` and `failed` settle it. The journal is what the
 * workflow itself resumes from, so it is the only record of an agent that is
 * still running — its transcript file is written, but nothing in it says the
 * agent is not done. A missing directory or journal means the run left no
 * record here (a fork copies only the parent's transcript), which reads as no
 * agents rather than an error.
 */
async function readWorkflowJournal(transcriptDir: string): Promise<WorkflowAgentInfo[]> {
  const agentsById = new Map<string, WorkflowAgentInfo>();

  let journal: string;
  try {
    journal = await fsp.readFile(path.join(transcriptDir, 'journal.jsonl'), 'utf8');
  } catch {
    return [];
  }

  for (const line of journal.split('\n')) {
    if (!line.trim()) {
      continue;
    }

    let entry: AnyRecord;
    try {
      entry = JSON.parse(line) as AnyRecord;
    } catch {
      // The workflow appends while this reads, so the last line can be partial.
      continue;
    }

    const agentId = typeof entry.agentId === 'string' ? entry.agentId : '';
    if (!agentId) {
      continue;
    }

    if (entry.type === 'started') {
      agentsById.set(agentId, {
        id: agentId,
        label: typeof entry.label === 'string' ? entry.label : undefined,
        phase: typeof entry.phase === 'string' ? entry.phase : undefined,
        status: 'running',
      });
      continue;
    }

    const agent = agentsById.get(agentId);
    if (!agent) {
      continue;
    }
    if (entry.type === 'result') {
      agent.status = 'completed';
    } else if (entry.type === 'failed') {
      agent.status = 'failed';
    }
  }

  return [...agentsById.values()];
}

/**
 * Which kind of background work a tool-result row launched, read off the
 * structured `toolUseResult` the CLI stores beside it.
 *
 * All three answer the same way — a launch acknowledgement now, a
 * `<task-notification>` later — but each is recognised by its own key: an
 * `Agent` by the `agentId` of the transcript it writes (or a `SendMessage`
 * that revives a stopped agent by `resumedAgentId` / `revivedAgentId`), a
 * `Workflow` by the `async_launched` status it shares with an agent launch (it
 * has no agent of its own), and a backgrounded `Bash` by the `backgroundTaskId`
 * the shell reports. A synchronous `Agent` also carries `agentId` and is
 * included here because its card is built the same way; only `isAsync` (or a
 * resumed-agent key) says it launched asynchronously.
 */
type ClaudeBackgroundLaunch = 'agent' | 'workflow' | 'bash';

function readLaunchAgentId(toolUseResult: unknown): string | null {
  const result = readObjectRecord(toolUseResult);
  if (!result) {
    return null;
  }
  const rawId = result.agentId ?? result.resumedAgentId ?? result.revivedAgentId;
  return typeof rawId === 'string' && rawId ? rawId : null;
}

function isResumedAgentLaunch(toolUseResult: unknown): boolean {
  const result = readObjectRecord(toolUseResult);
  if (!result) {
    return false;
  }
  return (typeof result.resumedAgentId === 'string' && result.resumedAgentId.length > 0)
    || (typeof result.revivedAgentId === 'string' && result.revivedAgentId.length > 0);
}

function readLaunchTaskId(launch: ClaudeBackgroundLaunch, toolUseResult: unknown): string | null {
  const result = readObjectRecord(toolUseResult);
  if (!result) {
    return null;
  }
  if (launch === 'agent') {
    return readLaunchAgentId(result);
  }
  if (launch === 'bash') {
    return typeof result.backgroundTaskId === 'string' && result.backgroundTaskId
      ? result.backgroundTaskId
      : null;
  }
  const taskId = result.taskId ?? result.runId;
  return typeof taskId === 'string' && taskId ? taskId : null;
}

function readBackgroundLaunch(toolUseResult: unknown): ClaudeBackgroundLaunch | null {
  const result = readObjectRecord(toolUseResult);
  if (!result) {
    return null;
  }
  if (readLaunchAgentId(result)) {
    return 'agent';
  }
  if (result.status === 'async_launched') {
    return 'workflow';
  }
  if (typeof result.backgroundTaskId === 'string' && result.backgroundTaskId) {
    return 'bash';
  }
  return null;
}

type ClaudeTaskNotification = {
  /**
   * `uuid`s of every transcript row that notified for this call, so all of
   * them can be dropped once the latest one is folded. A task that resumes or
   * is first reported as stopped and later as completed notifies more than
   * once, and every earlier row is superseded bookkeeping. Queue-operation
   * records carry no `uuid` and never render on their own, so they add
   * nothing here.
   */
  sourceUuids: string[];
  toolUseId: string;
  status: string;
  summary: string;
  result: string;
  /** Where the task wrote its output, when the notification names the file. */
  outputFile?: string;
};

type TaskNotificationEvent = {
  rowIndex: number;
  sourceUuid: string | null;
  toolUseId: string;
  taskId: string;
  status: string;
  summary: string;
  result: string;
  outputFile: string;
};

type BackgroundLaunchRecord = {
  rowIndex: number;
  message: AnyRecord;
  launch: ClaudeBackgroundLaunch;
  toolUseId: string | null;
  taskId: string | null;
  isAsync: boolean;
  isResumed: boolean;
};

function readTaggedValue(content: string, tagName: string): string {
  const match = new RegExp(`<${tagName}>([\\s\\S]*?)<\\/${tagName}>`).exec(content);
  return match ? match[1].trim() : '';
}

/**
 * Reads every `<task-notification>` payload one transcript row carries.
 *
 * Claude writes the same completion report in two shapes, and which one you get
 * depends only on when the agent happened to finish:
 *
 * - as an ordinary user-role turn, when the queued notification is delivered
 *   between turns (the harness also logs a contentless `dequeue` for it);
 * - as a top-level `queue-operation` record whose `content` holds the payload,
 *   when the harness consumes it inline while the parent turn is still running
 *   (`remove`), or when the session ends before it is ever delivered
 *   (`enqueue`).
 *
 * The operation names the queue's bookkeeping, not whether the agent finished,
 * so every queue-operation payload counts. Reading only the user-role shape
 * loses the majority of them: across the 919 transcripts this was measured on,
 * 31 of 56 background agent launches report *only* through a queue-operation
 * record, and their result and status were invisible to every consumer.
 */
function readTaskNotificationTexts(message: AnyRecord): string[] {
  if (message.type === 'queue-operation') {
    return typeof message.content === 'string' ? [message.content] : [];
  }

  if (message.message?.role !== 'user') {
    return [];
  }

  const content = message.message.content;
  if (typeof content === 'string') {
    return [content];
  }

  return Array.isArray(content)
    ? content.filter((part: AnyRecord) => part?.type === 'text').map((part: AnyRecord) => String(part.text ?? ''))
    : [];
}

/**
 * Collects every `<task-notification>` row in transcript order with both its
 * `<tool-use-id>` and `<task-id>` so notifications can be matched to the exact
 * launch window that produced them.
 */
function collectTaskNotificationEvents(messages: AnyRecord[]): TaskNotificationEvent[] {
  const events: TaskNotificationEvent[] = [];

  for (let rowIndex = 0; rowIndex < messages.length; rowIndex++) {
    const message = messages[rowIndex];
    for (const text of readTaskNotificationTexts(message)) {
      if (!text.trimStart().startsWith('<task-notification>')) {
        continue;
      }

      const toolUseId = readTaggedValue(text, 'tool-use-id');
      const taskId = readTaggedValue(text, 'task-id');
      if (!toolUseId && !taskId) {
        continue;
      }

      events.push({
        rowIndex,
        sourceUuid: typeof message.uuid === 'string' && message.uuid ? message.uuid : null,
        toolUseId,
        taskId,
        status: readTaggedValue(text, 'status') || 'completed',
        summary: readTaggedValue(text, 'summary'),
        result: readTaggedValue(text, 'result'),
        outputFile: readTaggedValue(text, 'output-file'),
      });
    }
  }

  return events;
}

/** Collects every background-capable launch row in transcript order. */
function collectBackgroundLaunches(messages: AnyRecord[]): BackgroundLaunchRecord[] {
  const launches: BackgroundLaunchRecord[] = [];
  for (let rowIndex = 0; rowIndex < messages.length; rowIndex++) {
    const message = messages[rowIndex];
    const launch = readBackgroundLaunch(message.toolUseResult);
    if (!launch) {
      continue;
    }
    const isResumed = launch === 'agent' && isResumedAgentLaunch(message.toolUseResult);
    const isAsync = launch !== 'agent' || message.toolUseResult?.isAsync === true || isResumed;
    launches.push({
      rowIndex,
      message,
      launch,
      toolUseId: readLaunchToolUseId(message),
      taskId: readLaunchTaskId(launch, message.toolUseResult),
      isAsync,
      isResumed,
    });
  }
  return launches;
}

/**
 * Matches each background launch row to the `<task-notification>` events that
 * settled THAT launch, keyed by the launch's `rowIndex`.
 *
 * When a completed agent is later revived via `SendMessage` (`resumedAgentId` /
 * `revivedAgentId`), the same `taskId` appears twice in one transcript. Pairing
 * notifications chronologically within `(launch.rowIndex, nextSameTaskLaunch)`
 * ensures:
 * - the pre-resume notification stays on the original `Agent` card and never
 *   falsely closes the resumed `SendMessage` launch;
 * - a post-resume notification folds onto the resumed card whether the CLI
 *   stamps the `SendMessage` tool-use id, reuses the original `Agent` tool-use
 *   id, or names only `<task-id>`.
 * - notifications that match no launch are left untouched so they still render
 *   on their own.
 */
function matchLaunchNotifications(
  launches: BackgroundLaunchRecord[],
  events: TaskNotificationEvent[],
): Map<number, ClaudeTaskNotification> {
  const matched = new Map<number, ClaudeTaskNotification>();

  for (let i = 0; i < launches.length; i++) {
    const launch = launches[i];
    if (!launch.isAsync) {
      continue;
    }

    let windowEnd = Number.POSITIVE_INFINITY;
    if (launch.taskId) {
      for (let j = i + 1; j < launches.length; j++) {
        if (launches[j].taskId === launch.taskId) {
          windowEnd = launches[j].rowIndex;
          break;
        }
      }
    }

    let latest: ClaudeTaskNotification | undefined;
    for (const event of events) {
      if (event.rowIndex <= launch.rowIndex || event.rowIndex >= windowEnd) {
        continue;
      }
      const matchesToolUseId = launch.toolUseId !== null && event.toolUseId === launch.toolUseId;
      const matchesTaskIdFallback = launch.taskId !== null
        && event.taskId === launch.taskId
        && (launch.isResumed || !event.toolUseId);
      if (!matchesToolUseId && !matchesTaskIdFallback) {
        continue;
      }

      const sourceUuids = latest?.sourceUuids ?? [];
      if (event.sourceUuid) {
        sourceUuids.push(event.sourceUuid);
      }
      latest = {
        sourceUuids,
        toolUseId: event.toolUseId || launch.toolUseId || '',
        status: event.status,
        summary: event.summary,
        result: event.result,
        outputFile: event.outputFile || latest?.outputFile,
      };
    }

    if (latest) {
      matched.set(launch.rowIndex, latest);
    }
  }

  return matched;
}

/** Indexes each `tool_use` block's name and input by its `id` for fallback descriptions. */
function indexToolUseBlocks(messages: AnyRecord[]): Map<string, { name: string; input: AnyRecord | null }> {
  const byId = new Map<string, { name: string; input: AnyRecord | null }>();
  for (const message of messages) {
    if (message.message?.role !== 'assistant' || !Array.isArray(message.message?.content)) {
      continue;
    }
    for (const part of message.message.content as AnyRecord[]) {
      if (part?.type === 'tool_use' && typeof part.id === 'string' && part.id) {
        byId.set(part.id, {
          name: typeof part.name === 'string' ? part.name : '',
          input: readObjectRecord(part.input),
        });
      }
    }
  }
  return byId;
}

/** Reads the `tool_use_id` off the tool-result row that launched background work. */
function readLaunchToolUseId(message: AnyRecord): string | null {
  const content = message.message?.content;
  if (!Array.isArray(content)) {
    return null;
  }

  for (const part of content) {
    if (part?.type === 'tool_result' && typeof part.tool_use_id === 'string') {
      return part.tool_use_id;
    }
  }

  return null;
}

/** Swaps a launch acknowledgement for the work's actual answer. */
function replaceLaunchToolResultContent(message: AnyRecord, replacement: string): void {
  const content = message.message?.content;
  if (!Array.isArray(content)) {
    return;
  }

  for (const part of content) {
    if (part?.type === 'tool_result') {
      part.content = replacement;
    }
  }
}

/**
 * Reads a Claude transcript's rows as a graph keyed by `uuid`.
 *
 * The file is append-only and every row names its predecessor in `parentUuid`,
 * so a conversation is a path through it rather than the whole file. Editing a
 * sent message makes a second path appear alongside the first.
 *
 * A fork made by the Claude CLI (`--fork-session`, as Claude Desktop forks)
 * starts with a copy of its source's rows, which keep the source's
 * `sessionId`, and its first turn parents onto the last of them. The CLI
 * replays them on resume like the fork's own, so they are read as its history.
 */
async function readTranscriptRows(jsonlPath: string): Promise<AnyRecord[]> {
  const rows: AnyRecord[] = [];
  const fileStream = fs.createReadStream(jsonlPath);
  const rl = readline.createInterface({ input: fileStream, crlfDelay: Infinity });

  for await (const line of rl) {
    if (!line.trim()) {
      continue;
    }
    try {
      const entry = JSON.parse(line) as AnyRecord;
      if (typeof entry.sessionId === 'string' && !isClaudeNonTurnMessageRow(entry)) {
        rows.push(entry);
      }
    } catch {
      // A row can be half-written while the CLI is streaming into the file.
    }
  }

  return rows;
}

/** True for a row the user typed, as opposed to a tool result or an injected note. */
function isUserPromptRow(row: AnyRecord): boolean {
  if (row.type !== 'user' || row.isMeta === true || row.isCompactSummary === true) {
    return false;
  }

  const content = row.message?.content;
  if (Array.isArray(content)) {
    return content.some((part: AnyRecord) => part?.type === 'text' || part?.type === 'image');
  }

  return typeof content === 'string' && content.length > 0;
}

/**
 * Returns the uuids on the chain the next `claude --resume` replays, from the
 * leaf it continues from back to the root.
 *
 * Mirrors the transcript loader of the Claude CLI, which the Agent SDK's
 * `resume` spawns as well. Every CLI process stamps a `last-prompt` row naming
 * the leaf it was on when it exits, so with two writers on one session it is
 * that stamp — not the newest row — that decides which branch is replayed. The
 * newest conversation row only takes over when it descends from the stamped
 * leaf (the stamping process kept going), or when the file carries no stamp.
 * A compact boundary clears the stamp, and `progress` rows are skipped over
 * when linking a row to its parent, as the CLI does.
 */
function resolveResumePath(rows: AnyRecord[]): Set<string> {
  const conversation = new Map<string, AnyRecord>();
  const progressParents = new Map<string, string | null>();
  const parentOf = (row: AnyRecord): string | undefined => {
    const parentUuid = typeof row.parentUuid === 'string' ? row.parentUuid : undefined;
    if (parentUuid && progressParents.has(parentUuid)) {
      return progressParents.get(parentUuid) ?? undefined;
    }
    return parentUuid;
  };

  let newestRow: string | undefined;
  let stampedLeaf: string | undefined;
  let stampIsExplicit = false;

  for (const row of rows) {
    if (row.type === 'progress' && typeof row.uuid === 'string') {
      progressParents.set(row.uuid, parentOf(row) ?? null);
      continue;
    }
    if (typeof row.uuid === 'string'
      && (row.type === 'user' || row.type === 'assistant' || row.type === 'attachment' || row.type === 'system')) {
      conversation.set(row.uuid, row);
      if (row.isSidechain !== true) {
        newestRow = row.uuid;
        stampIsExplicit = false;
      }
      if (row.type === 'system' && row.subtype === 'compact_boundary') {
        stampedLeaf = undefined;
        stampIsExplicit = false;
      }
    } else if (row.type === 'last-prompt' && typeof row.leafUuid === 'string' && row.leafUuid) {
      stampIsExplicit = row.explicit === true || (stampIsExplicit && row.leafUuid === stampedLeaf);
      stampedLeaf = row.leafUuid;
    }
  }

  const chainFrom = (leaf: string | undefined): string[] => {
    const chain: string[] = [];
    const seen = new Set<string>();
    let cursor = leaf;
    while (cursor && conversation.has(cursor) && !seen.has(cursor)) {
      seen.add(cursor);
      chain.push(cursor);
      cursor = parentOf(conversation.get(cursor) as AnyRecord);
    }
    return chain;
  };

  let leaf = stampedLeaf && conversation.has(stampedLeaf) ? stampedLeaf : undefined;
  if (leaf && !stampIsExplicit && newestRow && newestRow !== leaf && chainFrom(newestRow).includes(leaf)) {
    leaf = newestRow;
  }

  return new Set(chainFrom(leaf ?? newestRow));
}

/**
 * Maps each row's uuid to the file position of the newest row in its subtree.
 *
 * The transcript is append-only and a child is always written after its
 * parent, so one backward pass hands every row's position to its parent and
 * each uuid ends up holding the position of the last line its branch grew.
 * Rows after a compact boundary do not link back across it, so this only
 * orders branches within one compaction segment.
 */
function indexNewestRowPerBranch(rows: AnyRecord[]): Map<string, number> {
  const newestByUuid = new Map<string, number>();

  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (typeof row.uuid !== 'string') {
      continue;
    }
    const newest = newestByUuid.get(row.uuid) ?? index;
    newestByUuid.set(row.uuid, newest);
    if (typeof row.parentUuid === 'string' && (newestByUuid.get(row.parentUuid) ?? -1) < newest) {
      newestByUuid.set(row.parentUuid, newest);
    }
  }

  return newestByUuid;
}

/**
 * Drops the rows belonging to prompts the next resume will not replay.
 *
 * When a message is edited, Claude resumes the conversation partway and appends
 * the replacement, so two prompts end up sharing one parent and the file holds
 * both the abandoned attempt and the live one. A flat read would show them
 * stacked, which reads as the app having sent the message twice. The same shape
 * appears without an edit when a session is driven from Chat and from the
 * native `claude` CLI at once: both writers branch off the row each of them saw
 * last.
 *
 * Which sibling survives is decided by the branch the runtime will actually
 * resume: the sibling on the chain `resolveResumePath` returns. Going by the
 * newest prompt, or by the newest row, would show a branch the model was never
 * sent whenever the two writers exit in a different order than they wrote. A
 * fork that is not on that chain at all (one made before a compaction) keeps
 * the branch that was appended to last.
 *
 * Only sibling *prompts* are treated as a fork. Branch points made by parallel
 * tool calls are extremely common — one assistant turn writes several chained
 * rows and each tool result parents onto its own — and pruning those would
 * delete tool output from every transcript in the app.
 */
function dropSupersededPromptBranches(rows: AnyRecord[]): AnyRecord[] {
  const promptSiblings = new Map<string, AnyRecord[]>();
  for (const row of rows) {
    if (typeof row.parentUuid !== 'string' || !isUserPromptRow(row)) {
      continue;
    }
    const siblings = promptSiblings.get(row.parentUuid);
    if (siblings) {
      siblings.push(row);
    } else {
      promptSiblings.set(row.parentUuid, [row]);
    }
  }

  const forks = [...promptSiblings.values()].filter((siblings) => siblings.length > 1);
  if (forks.length === 0) {
    return rows;
  }

  const resumePath = resolveResumePath(rows);
  let newestByUuid: Map<string, number> | undefined;
  const newestRowOf = (row: AnyRecord): number => {
    newestByUuid ??= indexNewestRowPerBranch(rows);
    return typeof row.uuid === 'string' ? newestByUuid.get(row.uuid) ?? -1 : -1;
  };

  const supersededRoots = new Set<string>();
  for (const siblings of forks) {
    let live = siblings.find((row) => typeof row.uuid === 'string' && resumePath.has(row.uuid));
    if (!live) {
      live = siblings[0];
      for (const row of siblings) {
        if (newestRowOf(row) > newestRowOf(live)) {
          live = row;
        }
      }
    }
    for (const row of siblings) {
      if (row !== live && typeof row.uuid === 'string') {
        supersededRoots.add(row.uuid);
      }
    }
  }

  if (supersededRoots.size === 0) {
    return rows;
  }

  const abandoned = new Set(supersededRoots);
  // Rows are appended in order, so one forward pass propagates each superseded
  // root to its whole subtree.
  for (const row of rows) {
    if (typeof row.parentUuid === 'string' && abandoned.has(row.parentUuid) && typeof row.uuid === 'string') {
      abandoned.add(row.uuid);
    }
  }

  return rows.filter((row) => typeof row.uuid !== 'string' || !abandoned.has(row.uuid));
}

/** When the CLI run behind a session started (epoch ms), or null when none is up. */
type LiveRunStartTimeProbe = (sessionId: string) => number | null | Promise<number | null>;

/**
 * Resolves when the live Claude process owning a session started: Codey's own
 * SDK runtime first, else a live busy/waiting foreign process (Claude Desktop
 * or a terminal `claude` registered in `~/.claude/sessions/<pid>.json`).
 *
 * A foreign process whose status has returned to `idle` — or exited — returns
 * null so unreported background launches drop cleanly to `stopped`.
 */
async function defaultLiveRunStartTime(sessionId: string): Promise<number | null> {
  const sdkStartedAt = getClaudeSDKSessionStartTime(sessionId);
  if (sdkStartedAt !== null) {
    return sdkStartedAt;
  }
  const foreign = await findForeignSessionProcess(sessionId);
  if (foreign && (foreign.status === 'busy' || foreign.status === 'waiting')) {
    return foreign.startedAt;
  }
  return null;
}

async function resolveLiveRunStartTime(
  probe: LiveRunStartTimeProbe,
  sessionId: string,
  providerSessionId: string,
): Promise<number | null> {
  const direct = await probe(sessionId);
  if (direct !== null) {
    return direct;
  }
  if (providerSessionId && providerSessionId !== sessionId) {
    return await probe(providerSessionId);
  }
  return null;
}

function readToolUseFallbackDescription(
  toolUse: { name: string; input: AnyRecord | null } | undefined,
  launch: ClaudeBackgroundLaunch,
  toolUseResult: AnyRecord | null,
): string | undefined {
  if (typeof toolUseResult?.description === 'string' && toolUseResult.description) {
    return toolUseResult.description;
  }
  if (launch === 'workflow' && typeof toolUseResult?.summary === 'string' && toolUseResult.summary) {
    return toolUseResult.summary;
  }
  const input = toolUse?.input;
  if (!input) {
    return undefined;
  }
  if (typeof input.description === 'string' && input.description) {
    return input.description;
  }
  if (typeof input.summary === 'string' && input.summary) {
    return input.summary;
  }
  if (launch === 'bash' && typeof input.command === 'string' && input.command) {
    return input.command.split('\n', 1)[0].trim();
  }
  return undefined;
}

/**
 * Whether the parent turn in a transcript has already finished after the last
 * open background launch — e.g. Claude ended its assistant turn and wrote
 * `stop_hook_summary` / `turn_duration` (or `assistant` with `end_turn`) while
 * the background agent keeps running.
 */
function hasParentTurnEndedAfter(messages: AnyRecord[], afterRowIndex: number): boolean {
  for (let i = messages.length - 1; i > afterRowIndex; i--) {
    const row = messages[i];
    if (row.type === 'system' && (row.subtype === 'stop_hook_summary' || row.subtype === 'turn_duration')) {
      return true;
    }
    if (row.type === 'assistant') {
      return row.message?.stop_reason === 'end_turn';
    }
    if (row.type === 'user') {
      return false;
    }
  }
  return false;
}

export type ForeignClaudeBackgroundWork = {
  tasks: BackgroundTaskSummary[];
  /** True when the parent turn ended after the last open launch and only background work remains. */
  parentTurnEnded: boolean;
};

type CachedForeignBackgroundWork = {
  mtimeMs: number;
  size: number;
  liveStartedAt: number;
  result: ForeignClaudeBackgroundWork;
};

const MAX_FOREIGN_BG_CACHE_ENTRIES = 32;
const foreignBackgroundWorkCache = new Map<string, CachedForeignBackgroundWork>();

/**
 * Inspects a live foreign Claude CLI session's transcript (stat-cached) for
 * background launches started by that process that have not yet reported back.
 *
 * Used by `sessionsService.listRunningSessions()` so background agents,
 * resumed agents (`SendMessage`), workflows, and backgrounded commands running
 * inside Claude Desktop or a terminal `claude` appear in Codey's activity
 * indicator, background tasks strip, and Workbench sidebar.
 */
export async function readForeignClaudeBackgroundWork(
  jsonlPath: string,
  providerSessionId: string,
  liveStartedAt: number,
): Promise<ForeignClaudeBackgroundWork> {
  let stat;
  try {
    stat = await fsp.stat(jsonlPath);
  } catch {
    foreignBackgroundWorkCache.delete(jsonlPath);
    return { tasks: [], parentTurnEnded: false };
  }
  if (!stat.isFile()) {
    foreignBackgroundWorkCache.delete(jsonlPath);
    return { tasks: [], parentTurnEnded: false };
  }

  const cached = foreignBackgroundWorkCache.get(jsonlPath);
  if (
    cached
    && cached.mtimeMs === stat.mtimeMs
    && cached.size === stat.size
    && cached.liveStartedAt === liveStartedAt
  ) {
    foreignBackgroundWorkCache.delete(jsonlPath);
    foreignBackgroundWorkCache.set(jsonlPath, cached);
    return cached.result;
  }

  let messages: AnyRecord[];
  try {
    messages = dropSupersededPromptBranches(await readTranscriptRows(jsonlPath));
  } catch {
    return { tasks: [], parentTurnEnded: false };
  }

  const launches = collectBackgroundLaunches(messages);
  const notificationEvents = collectTaskNotificationEvents(messages);
  const notificationsByLaunchRow = matchLaunchNotifications(launches, notificationEvents);
  const toolUseById = indexToolUseBlocks(messages);
  const projectDir = path.dirname(jsonlPath);

  const tasks: BackgroundTaskSummary[] = [];
  let lastOpenLaunchRowIndex = -1;

  for (const launchRecord of launches) {
    if (!launchRecord.isAsync) {
      continue;
    }
    if (notificationsByLaunchRow.has(launchRecord.rowIndex)) {
      continue;
    }
    const launchedAt = Date.parse(String(launchRecord.message.timestamp ?? ''));
    if (!Number.isFinite(launchedAt) || launchedAt < liveStartedAt) {
      continue;
    }

    const toolUseResult = readObjectRecord(launchRecord.message.toolUseResult);
    const taskId = launchRecord.taskId;
    const toolUseId = launchRecord.toolUseId;
    if (!taskId || !toolUseId) {
      continue;
    }

    const toolUse = toolUseById.get(toolUseId);
    let description = readToolUseFallbackDescription(toolUse, launchRecord.launch, toolUseResult) ?? '';
    if (launchRecord.launch === 'agent') {
      const located = await findClaudeSubagentTranscript(projectDir, providerSessionId, taskId);
      if (located) {
        const meta = await readClaudeSubagentMeta(located.metaPath);
        if (meta.description) {
          description = meta.description;
        }
      }
    }

    const taskType = launchRecord.launch === 'workflow'
      ? 'local_workflow'
      : launchRecord.launch === 'bash'
        ? 'local_bash'
        : 'local_agent';
    const workflowName = launchRecord.launch === 'workflow' && typeof toolUseResult?.workflowName === 'string' && toolUseResult.workflowName
      ? toolUseResult.workflowName
      : undefined;

    tasks.push({
      taskId,
      toolUseId,
      taskType,
      description,
      ...(workflowName ? { workflowName } : {}),
      startedAt: launchedAt,
      canStop: false,
    });
    lastOpenLaunchRowIndex = launchRecord.rowIndex;
  }

  const result: ForeignClaudeBackgroundWork = {
    tasks,
    parentTurnEnded: tasks.length > 0 && hasParentTurnEndedAfter(messages, lastOpenLaunchRowIndex),
  };

  foreignBackgroundWorkCache.delete(jsonlPath);
  foreignBackgroundWorkCache.set(jsonlPath, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    liveStartedAt,
    result,
  });
  while (foreignBackgroundWorkCache.size > MAX_FOREIGN_BG_CACHE_ENTRIES) {
    const oldestKey = foreignBackgroundWorkCache.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    foreignBackgroundWorkCache.delete(oldestKey);
  }

  return result;
}

/**
 * What one background launch row comes to, as the full-transcript viewer and
 * the output viewer need it: its kind, when it was launched, the notification
 * that settled it, and — for a command — where its output goes.
 */
type ClaudeLaunchSummary = {
  launch: ClaudeBackgroundLaunch;
  isAsync: boolean;
  launchedAt: number;
  notificationStatus?: string;
  outputFile?: string;
};

type CachedLaunchIndex = {
  mtimeMs: number;
  size: number;
  launches: Map<string, ClaudeLaunchSummary>;
};

const MAX_LAUNCH_INDEX_CACHE_ENTRIES = 16;
/**
 * A viewer polls an agent or a command every few seconds while it runs, and
 * each poll asks the session's transcript where that task stands. The file
 * rarely changes while only background work runs, so its launch index is kept
 * per path until it does.
 */
const launchIndexCache = new Map<string, CachedLaunchIndex>();

/** The text of a launch row's tool result: a backgrounded command's acknowledgement names its output file. */
function readLaunchAckText(message: AnyRecord): string {
  const content = message.message?.content;
  if (!Array.isArray(content)) {
    return '';
  }
  for (const part of content) {
    if (part?.type !== 'tool_result') {
      continue;
    }
    if (typeof part.content === 'string') {
      return part.content;
    }
    if (Array.isArray(part.content)) {
      return part.content.map((item: AnyRecord) => (typeof item?.text === 'string' ? item.text : '')).join('\n');
    }
  }
  return '';
}

const LAUNCH_ACK_OUTPUT_FILE = /Output is being written to:\s*(\S+?\.output)\b/;

/**
 * Indexes every background launch a transcript records by task id — the
 * latest launch of an id wins, as a revived agent's does on its card.
 * Cached by the file's identity; `prune` drops superseded prompt branches,
 * which only a session's own transcript has.
 */
async function readClaudeLaunchIndex(jsonlPath: string, prune: boolean): Promise<Map<string, ClaudeLaunchSummary>> {
  let stat;
  try {
    stat = await fsp.stat(jsonlPath);
  } catch {
    launchIndexCache.delete(jsonlPath);
    return new Map();
  }
  const cached = launchIndexCache.get(jsonlPath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    launchIndexCache.delete(jsonlPath);
    launchIndexCache.set(jsonlPath, cached);
    return cached.launches;
  }

  const rows = await readTranscriptRows(jsonlPath);
  const messages = prune ? dropSupersededPromptBranches(rows) : rows;
  const records = collectBackgroundLaunches(messages);
  const notifications = matchLaunchNotifications(records, collectTaskNotificationEvents(messages));
  const launches = new Map<string, ClaudeLaunchSummary>();
  for (const record of records) {
    if (!record.taskId) {
      continue;
    }
    const notification = notifications.get(record.rowIndex);
    const toolUseResult = readObjectRecord(record.message.toolUseResult);
    const outputFile = (typeof toolUseResult?.backgroundOutputPath === 'string' && toolUseResult.backgroundOutputPath)
      || notification?.outputFile
      || LAUNCH_ACK_OUTPUT_FILE.exec(readLaunchAckText(record.message))?.[1]
      || undefined;
    launches.set(record.taskId, {
      launch: record.launch,
      isAsync: record.isAsync,
      launchedAt: Date.parse(String(record.message.timestamp ?? '')),
      notificationStatus: notification?.status,
      ...(outputFile ? { outputFile } : {}),
    });
  }

  launchIndexCache.delete(jsonlPath);
  launchIndexCache.set(jsonlPath, { mtimeMs: stat.mtimeMs, size: stat.size, launches });
  while (launchIndexCache.size > MAX_LAUNCH_INDEX_CACHE_ENTRIES) {
    const oldestKey = launchIndexCache.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    launchIndexCache.delete(oldestKey);
  }
  return launches;
}

/**
 * Finds the launch of `taskId`: in the session's own transcript first, then —
 * for work a subagent launched — in the transcripts of the session's agents.
 * An agent file is only parsed when it mentions the id at all.
 */
async function findClaudeLaunch(
  jsonlPath: string,
  providerSessionId: string,
  taskId: string,
): Promise<ClaudeLaunchSummary | null> {
  const own = (await readClaudeLaunchIndex(jsonlPath, true)).get(taskId);
  if (own) {
    return own;
  }

  const subagentsDir = path.join(path.dirname(jsonlPath), providerSessionId, 'subagents');
  let entries: string[];
  try {
    entries = await fsp.readdir(subagentsDir);
  } catch {
    return null;
  }
  for (const name of entries) {
    if (!/^agent-[^/\\]+\.jsonl$/.test(name)) {
      continue;
    }
    const agentPath = path.join(subagentsDir, name);
    try {
      if (!(await fsp.readFile(agentPath, 'utf8')).includes(taskId)) {
        continue;
      }
    } catch {
      continue;
    }
    const nested = (await readClaudeLaunchIndex(agentPath, false)).get(taskId);
    if (nested) {
      return nested;
    }
  }
  return null;
}

/**
 * Where a launch stands, by the rule history applies to its card: the
 * notification's word when one exists; a synchronous launch's result is its
 * outcome; otherwise it is running only while the process that launched it
 * is, and `stopped` once that process is gone.
 */
function settleClaudeLaunchStatus(summary: ClaudeLaunchSummary, liveRunStartedAt: number | null): SubagentTranscriptStatus {
  if (summary.notificationStatus) {
    if (summary.notificationStatus === 'completed') {
      return 'completed';
    }
    return summary.notificationStatus === 'stopped' || summary.notificationStatus === 'killed' ? 'stopped' : 'failed';
  }
  if (!summary.isAsync) {
    return 'completed';
  }
  return liveRunStartedAt !== null && summary.launchedAt >= liveRunStartedAt ? 'running' : 'stopped';
}

/**
 * Roots a backgrounded command's output file may live under. The CLI writes
 * it to `<tmp>/claude-<uid>/<project>/<session>/tasks/<taskId>.output`; `/tmp`
 * is listed beside `os.tmpdir()` because the two differ on macOS.
 */
const CLAUDE_TASK_OUTPUT_ROOTS = [...new Set(['/tmp', os.tmpdir()])];

/**
 * Accepts an output path a transcript names only when it is the task's own
 * file under a Claude task directory, both as written and once symlinks
 * resolve. A file the command has not created yet is still its file, and
 * reads as empty.
 */
async function resolveClaudeTaskOutputPath(candidate: string, taskId: string): Promise<{ path: string; exists: boolean } | null> {
  if (!path.isAbsolute(candidate)) {
    return null;
  }
  const normalized = path.normalize(candidate);
  const segments = normalized.split(path.sep);
  if (
    path.basename(normalized) !== `${taskId}.output`
    || path.basename(path.dirname(normalized)) !== 'tasks'
    || !segments.some((segment) => segment.startsWith('claude-'))
    || !CLAUDE_TASK_OUTPUT_ROOTS.some((root) => isPathInsideDirectory(root, normalized))
  ) {
    return null;
  }

  const resolved = await resolvePathUnderRoots(normalized, CLAUDE_TASK_OUTPUT_ROOTS);
  if (resolved) {
    return { path: resolved, exists: true };
  }
  try {
    await fsp.lstat(normalized);
    // It exists but resolves elsewhere: a link out of the task directory.
    return null;
  } catch {
    return { path: normalized, exists: false };
  }
}

/** Reads the last `tailBytes` of a file, starting at a line boundary when it starts partway. */
async function readFileTail(filePath: string, tailBytes: number): Promise<{ content: string; truncated: boolean; size: number }> {
  const handle = await fsp.open(filePath, 'r');
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - tailBytes);
    const buffer = Buffer.alloc(size - start);
    await handle.read(buffer, 0, buffer.length, start);
    let content = buffer.toString('utf8');
    if (start > 0) {
      // The cut can fall inside a character or a line; start at the next line.
      const firstBreak = content.indexOf('\n');
      if (firstBreak !== -1 && firstBreak < 4096) {
        content = content.slice(firstBreak + 1);
      }
    }
    return { content: stripAnsiSequences(content), truncated: start > 0, size };
  } finally {
    await handle.close();
  }
}

async function getSessionMessages(
  sessionId: string,
  providerSessionId: string,
  limit: number | null,
  offset: number,
  getLiveRunStartTime: LiveRunStartTimeProbe,
  transcriptPath?: string,
): Promise<ClaudeHistoryMessagesResult> {
  try {
    // The DB row is keyed by the app-facing session id, while the JSONL rows
    // on disk carry the provider-native id — both ids are needed here. An
    // explicit path is an earlier part of the conversation (its context was
    // cleared since), which the row no longer points at.
    const jsonLPath = transcriptPath ?? sessionsDb.getSessionById(sessionId)?.jsonl_path;

    // No transcript has been recorded yet (the first turn is still starting),
    // so the conversation really is empty.
    if (!jsonLPath) {
      return { messages: [], total: 0, hasMore: false };
    }

    const projectDir = path.dirname(jsonLPath);

    const messages = dropSupersededPromptBranches(
      await readTranscriptRows(jsonLPath),
    );

    const launches = collectBackgroundLaunches(messages);
    const toolUseById = indexToolUseBlocks(messages);

    const agentIds = new Set<string>();
    for (const launchRecord of launches) {
      if (launchRecord.launch === 'agent' && launchRecord.taskId) {
        agentIds.add(launchRecord.taskId);
      }
    }

    // Read each spawned agent's own transcript once, then hang it off every
    // row that references it. Status is not part of this: the transcript
    // cannot say whether the agent finished (see the loop below).
    const subagentsById = new Map<string, {
      activity: SubagentActivity[];
      info: Omit<SubagentInfo, 'status'>;
    }>();
    for (const agentId of agentIds) {
      const located = await findClaudeSubagentTranscript(projectDir, providerSessionId, agentId);
      if (!located) {
        continue;
      }

      const [transcript, meta] = await Promise.all([
        readClaudeSubagentTranscript(located.transcriptPath),
        readClaudeSubagentMeta(located.metaPath),
      ]);

      subagentsById.set(agentId, {
        activity: transcript.activity
          .slice(-MAX_TRANSMITTED_SUBAGENT_ACTIVITIES)
          .map(truncateSubagentActivity),
        info: {
          id: agentId,
          name: meta.agentType,
          type: meta.agentType,
          description: meta.description,
          model: transcript.model,
          activityCount: transcript.activity.length,
        },
      });
    }

    // Read each workflow run's journal once, keyed by the directory the launch
    // row names. The journal is the only thing that says which of a run's
    // agents are still going — see `readWorkflowJournal`.
    const workflowAgentsByDir = new Map<string, WorkflowAgentInfo[]>();
    for (const launchRecord of launches) {
      const transcriptDir = launchRecord.message.toolUseResult?.transcriptDir;
      if (
        launchRecord.launch === 'workflow'
        && typeof transcriptDir === 'string'
        && transcriptDir
        && !workflowAgentsByDir.has(transcriptDir)
      ) {
        workflowAgentsByDir.set(transcriptDir, await readWorkflowJournal(transcriptDir));
      }
    }

    // A background launch's tool result is internal bookkeeping ("Async agent
    // launched successfully…", "Resuming agent …", "Workflow launched in
    // background. Task ID: …", "Command running in background with ID: …"); its
    // real answer arrives later as a separate `<task-notification>` turn.
    // Folding the notification back onto the tool call that started the work
    // keeps one card per launch instead of a card, an unrelated status line,
    // and a stray markdown reply.
    const notificationEvents = collectTaskNotificationEvents(messages);
    const notificationsByLaunchRow = matchLaunchNotifications(launches, notificationEvents);
    const foldedNotificationUuids = new Set<string>();

    // A background agent runs inside the CLI process that launched it, so once
    // that process is gone an agent that has not reported back never will. A
    // later run of the same session is a new process, so a launch row older
    // than the live run belongs to a process that has already exited. The
    // runtime keys its process map by the app session id when the chat gateway
    // starts a run and by the provider-native id when the agent API does (or
    // when a foreign process like Claude Desktop owns the session), so both are
    // asked.
    const liveRunStartedAt = await resolveLiveRunStartTime(getLiveRunStartTime, sessionId, providerSessionId);
    const launchedByLiveRun = (message: AnyRecord): boolean =>
      liveRunStartedAt !== null && Date.parse(String(message.timestamp ?? '')) >= liveRunStartedAt;

    for (const launchRecord of launches) {
      const { message, launch, toolUseId, isAsync: isAsyncLaunch } = launchRecord;
      const notification = notificationsByLaunchRow.get(launchRecord.rowIndex);

      // An async launch row never tells you it finished — only the later
      // notification does, so a missing notification means the outcome is
      // still unknown.
      //
      // The agent's own transcript cannot stand in for that. A background agent
      // routinely ends its turn cleanly while its work is still outstanding: it
      // replies "I've started that, waiting for it to finish" and stops, or it
      // has live background children of its own, which is precisely when the
      // harness holds the notification back. Treating a cleanly-ended timeline
      // as proof of completion therefore marked every background agent
      // `completed` the moment it launched, collapsing its card and dropping
      // its spinner while it was still working.
      //
      // "Unknown" only means "still outstanding" while the process the agent
      // runs in is alive. Once it is gone — the run was stopped or crashed, or
      // this transcript is a fork, which copies the parent's conversation rows
      // but not its agent files or queue-operation records — nothing can still
      // report, and reading that as `running` pinned a spinner on the card
      // forever.
      //
      // A synchronous agent hands its answer back inline on its own tool
      // result, so its status never depends on a notification or the process.
      const unreportedStatus = isAsyncLaunch
        ? launchedByLiveRun(message) ? 'running' : 'stopped'
        : 'completed';

      if (launch === 'agent') {
        const agentId = launchRecord.taskId ?? String(message.toolUseResult.agentId);
        const subagent = subagentsById.get(agentId);
        const status: SubagentInfo['status'] = notification
          ? notification.status === 'completed' ? 'completed' : 'failed'
          : unreportedStatus;

        if (subagent && subagent.activity.length > 0) {
          message.subagentTools = subagent.activity;
        }
        const toolUse = toolUseId ? toolUseById.get(toolUseId) : undefined;
        // The agent's own transcript names its type, model and timeline, but
        // it is not what says whether the agent finished, and it can be
        // missing — a fork copies only the parent's `.jsonl`. The card reads
        // its status off `subagent`, so the launch row publishes one with or
        // without it; otherwise a notification saying "completed" left the
        // card `running`.
        message.subagent = {
          id: agentId,
          ...subagent?.info,
          description: subagent?.info.description
            ?? readToolUseFallbackDescription(toolUse, 'agent', readObjectRecord(message.toolUseResult)),
          model: subagent?.info.model
            ?? (typeof message.toolUseResult?.resolvedModel === 'string' ? message.toolUseResult.resolvedModel : undefined),
          status,
        };
      } else if (launch === 'workflow') {
        // The notification's own word is kept here, `stopped` included: a
        // workflow the user stopped is not one that failed.
        const status: WorkflowInfo['status'] = notification
          ? notification.status === 'completed' || notification.status === 'stopped' ? notification.status : 'failed'
          : unreportedStatus;
        // The journal marks an agent `started` and later `result`/`failed`.
        // Once the run itself has settled, a `started` with no second record
        // is not still going: the run was stopped under it, or a resume re-ran
        // the step under a new id. Drawing those as running put a pulsing dot
        // on a finished card.
        const agents = (workflowAgentsByDir.get(String(message.toolUseResult.transcriptDir ?? '')) ?? [])
          .map((agent) => (status !== 'running' && agent.status === 'running' ? { ...agent, status: 'stopped' as const } : agent));
        const countWith = (agentStatus: WorkflowAgentInfo['status']) =>
          agents.filter((agent) => agent.status === agentStatus).length;

        message.workflow = {
          runId: String(message.toolUseResult.runId ?? ''),
          name: String(message.toolUseResult.workflowName ?? ''),
          description: typeof message.toolUseResult.summary === 'string' ? message.toolUseResult.summary : undefined,
          status,
          agents,
          agentCounts: {
            total: agents.length,
            completed: countWith('completed'),
            failed: countWith('failed'),
            running: countWith('running'),
            stopped: countWith('stopped'),
          },
          scriptPath: typeof message.toolUseResult.scriptPath === 'string' ? message.toolUseResult.scriptPath : undefined,
        };
      }

      if (notification) {
        replaceLaunchToolResultContent(message, notification.result || notification.summary);
        for (const sourceUuid of notification.sourceUuids) {
          foldedNotificationUuids.add(sourceUuid);
        }
      } else if (isAsyncLaunch && launch !== 'bash') {
        // Without a notification there is no answer to show, and an agent's
        // or workflow's launch acknowledgement is internal bookkeeping the
        // user must never read. A backgrounded command's acknowledgement is
        // different: it names the output file, which is the only handle on
        // the command's output until it reports, so it stays.
        replaceLaunchToolResultContent(message, '');
      }
    }

    const sortedMessages = messages
      .filter((message) => !foldedNotificationUuids.has(String(message.uuid ?? '')))
      .sort(
      (a, b) => new Date(a.timestamp || 0).getTime() - new Date(b.timestamp || 0).getTime(),
    );
    const total = sortedMessages.length;

    if (limit === null) {
      return sortedMessages;
    }

    const startIndex = Math.max(0, total - offset - limit);
    const endIndex = total - offset;
    const paginatedMessages = sortedMessages.slice(startIndex, endIndex);
    const hasMore = startIndex > 0;

    return {
      messages: paginatedMessages,
      total,
      hasMore,
      offset,
      limit,
    };
  } catch (error) {
    // A recorded transcript that is missing or cannot be read is not an empty
    // conversation. Returning [] would let the history cache keep the failure
    // as this session's history until the file next changed. Half-written rows
    // never get here: readTranscriptRows skips them.
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[ClaudeProvider] Failed to load session ${sessionId}:`, message);
    throw new AppError('Cannot read this Claude conversation. Check the node and retry loading its history.', {
      code: 'CLAUDE_HISTORY_UNAVAILABLE', statusCode: 503,
    });
  }
}

/**
 * Claude writes a mix of truly internal transcript rows and "UI-hidden" local
 * command artifacts into the same JSONL stream.
 *
 * Important distinction:
 * - system reminders / caveats / interruption banners should stay hidden
 * - local command payloads (`<command-name>...`) and stdout wrappers
 *   (`<local-command-stdout>...`) should be remapped into normal chat messages
 *   instead of being discarded as internal content
 *
 * Skill bodies belong in the first group. When a skill is invoked, Claude
 * injects the entire SKILL.md as a synthetic user turn. Persisted transcripts
 * tag it `isMeta: true`, but the live SDK stream does not, so without a
 * content-level check the same payload renders as a huge user bubble during the
 * run and then vanishes on reload. The skill is already represented by the
 * `Skill` tool call, so it is never user-visible content.
 */
const INTERNAL_CONTENT_PREFIXES = [
  '<system-reminder>',
  'Caveat:',
  '[Request interrupted',
  'Base directory for this skill:',
] as const;

/**
 * Claude Code 2.1.282+ writes pasted text into the transcript already wrapped as
 * `<pasted_content id="ID">\nBODY\n</pasted_content id="ID">`. The closing tag
 * carries the id too, so a generic closing-tag stripper misses it.
 */
const PASTED_CONTENT =
  /<pasted_content id="([^"]*)">\n?([\s\S]*?)\n?<\/pasted_content(?: id="\1")?>/g;

/**
 * Replaces each well-formed `<pasted_content>` wrapper with its body so a user
 * message shows the text that was pasted. Unclosed or mismatched-id wrappers are
 * left untouched, and a message with no wrapper is returned unchanged.
 */
function unwrapPastedContent(text: string): string {
  let unwrapped = false;
  const result = text.replace(PASTED_CONTENT, (_match, _id: string, body: string) => {
    unwrapped = true;
    return body;
  });

  if (!unwrapped) return text;
  return result.replace(/^[\r\n]+|[\r\n]+$/g, '');
}

function isInternalContent(content: string): boolean {
  return INTERNAL_CONTENT_PREFIXES.some((prefix) => content.startsWith(prefix));
}

/**
 * Claude wraps local slash-command metadata in lightweight XML-like tags inside
 * a plain string payload. We intentionally parse only the small tag surface we
 * care about instead of introducing a generic XML parser for untrusted history.
 */
function extractTaggedContent(content: string, tagName: string): string | null {
  const escapedTagName = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`<${escapedTagName}>([\\s\\S]*?)<\\/${escapedTagName}>`).exec(content);
  return match ? match[1] : null;
}

type ClaudeLocalCommandPayload = {
  commandName: string;
  commandMessage: string;
  commandArgs: string;
};

/**
 * Converts Claude's hidden local command wrapper into structured metadata.
 *
 * The three tags often coexist in one string payload. Returning `null` lets the
 * normal text path continue untouched for unrelated messages.
 */
function parseLocalCommandPayload(content: string): ClaudeLocalCommandPayload | null {
  const commandName = extractTaggedContent(content, 'command-name');
  const commandMessage = extractTaggedContent(content, 'command-message');
  const commandArgs = extractTaggedContent(content, 'command-args');

  if (commandName === null && commandMessage === null && commandArgs === null) {
    return null;
  }

  return {
    commandName: commandName ?? '',
    commandMessage: commandMessage ?? '',
    commandArgs: commandArgs ?? '',
  };
}

/**
 * Produces the short user-visible command string that should appear in chat.
 *
 * We prefer the slash-prefixed command name because that most closely matches
 * what the user actually typed, and only fall back to the message body when the
 * command name is unavailable in older transcript variants.
 */
function buildLocalCommandDisplayText(payload: ClaudeLocalCommandPayload): string {
  const commandName = payload.commandName.trim();
  const commandMessage = payload.commandMessage.trim();
  const commandArgs = payload.commandArgs.trim();
  const baseCommand = commandName || commandMessage;

  if (!baseCommand) {
    return '';
  }

  return commandArgs ? `${baseCommand} ${commandArgs}` : baseCommand;
}

/** The `task_status` fields of a normalized message, minus the envelope. */
type ClaudeTaskStatusEvent = Pick<
  NormalizedMessage,
  'event' | 'taskId' | 'toolUseId' | 'taskType' | 'workflowName' | 'description' | 'status' | 'summary' | 'usage' | 'outputFile' | 'agents'
>;

const readOptionalString = (value: unknown): string | undefined =>
  typeof value === 'string' && value ? value : undefined;

/**
 * The model an assistant row reports, or undefined when there is nothing
 * honest to report.
 *
 * Rows Claude Code fabricated locally — a usage-limit notice, an API-error
 * placeholder — are stamped `<synthetic>`; labelling one with a model would
 * claim a request that never ran, so those are dropped here rather than
 * guessed at further down.
 */
const readAssistantModel = (value: unknown): string | undefined => {
  const model = readOptionalString(value)?.trim();
  return model && !isPlaceholderProviderModel(model) ? model : undefined;
};

/** The CLI's `{total_tokens, tool_uses, duration_ms}` in the app's spelling. */
function readTaskUsage(value: unknown): TaskUsage | undefined {
  const usage = readObjectRecord(value);
  if (!usage) {
    return undefined;
  }
  return {
    totalTokens: Number(usage.total_tokens) || 0,
    toolUses: Number(usage.tool_uses) || 0,
    durationMs: Number(usage.duration_ms) || 0,
  };
}

/**
 * What a local command printed, or `null` when the text is not command output.
 * A command that fails reports on stderr instead (`/compact` with nothing to
 * compact); both are the command's reply to the user.
 */
function readLocalCommandOutput(text: string): string | null {
  const output = extractTaggedContent(text, 'local-command-stdout')
    ?? extractTaggedContent(text, 'local-command-stderr');
  return output === null ? null : stripAnsiSequences(output).trim();
}

/**
 * Live, the SDK streams a compaction summary as a synthetic user message that
 * lacks the `isCompactSummary` flag its transcript row carries. Claude Code
 * opens every summary with this sentence.
 */
const COMPACT_SUMMARY_PREFIX = 'This session is being continued from a previous conversation';

function isCompactSummaryRow(raw: AnyRecord, text: string): boolean {
  return raw.isCompactSummary === true
    || (raw.isSynthetic === true && text.startsWith(COMPACT_SUMMARY_PREFIX));
}

/**
 * The reply Claude Code writes into the transcript when it resumes a session
 * whose last row is a local command, so the conversation alternates again. It
 * is never streamed and answers nothing the user said.
 */
function isNoResponsePlaceholder(raw: AnyRecord): boolean {
  const content = raw.message?.content;
  return raw.message?.model === '<synthetic>'
    && Array.isArray(content)
    && content.length === 1
    && content[0]?.type === 'text'
    && content[0].text === 'No response requested.';
}

/**
 * Input sent while a turn was running is folded into that turn as a
 * `queued_command` attachment rather than a user row. Returns the user row it
 * stands for and the uuid it was submitted with; queued task notifications and
 * meta input are not user-visible and yield null.
 */
function readQueuedPromptRow(raw: AnyRecord | null): { row: AnyRecord; sourceUuid: string | null } | null {
  const attachment = readObjectRecord(raw?.attachment);
  if (raw?.type !== 'attachment' || attachment?.type !== 'queued_command'
    || (attachment.commandMode ?? 'prompt') !== 'prompt' || attachment.isMeta === true) {
    return null;
  }

  const prompt = attachment.prompt;
  if (typeof prompt !== 'string' && !Array.isArray(prompt)) {
    return null;
  }

  return {
    row: { uuid: attachment.source_uuid || raw.uuid, timestamp: raw.timestamp, type: 'user', message: { role: 'user', content: prompt } },
    sourceUuid: typeof attachment.source_uuid === 'string' && attachment.source_uuid ? attachment.source_uuid : null,
  };
}

const readOptionalNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

/**
 * The SDK's word on one workflow agent, in the app's spelling.
 *
 * The SDK reports `start` for an agent the script has queued as well as one
 * that is running; only an `agentId` — the transcript the agent writes — tells
 * the two apart. `progress` is a running agent that has reported, `done` one
 * that finished, and anything else (`error`, `failed`) one that did not.
 */
function readWorkflowAgentState(state: unknown, agentId: string | undefined): WorkflowAgentProgress['state'] {
  switch (state) {
    case 'start':
      return agentId ? 'running' : 'queued';
    case 'progress':
      return 'running';
    case 'done':
      return 'done';
    default:
      return 'failed';
  }
}

/**
 * The per-agent progress a workflow's `task_progress` carries in its
 * undocumented `workflow_progress`, or undefined when the event has none (an
 * agent's or shell command's progress, or a workflow that has not spawned).
 */
function readWorkflowAgentsProgress(value: unknown): WorkflowAgentProgress[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }

  const agents: WorkflowAgentProgress[] = [];
  for (const raw of value) {
    const entry = readObjectRecord(raw);
    const index = readOptionalNumber(entry?.index);
    if (!entry || entry.type !== 'workflow_agent' || index === undefined) {
      continue;
    }
    const agentId = readOptionalString(entry.agentId);
    agents.push({
      index,
      label: readOptionalString(entry.label),
      phase: readOptionalString(entry.phaseTitle),
      agentId,
      model: readOptionalString(entry.model),
      state: readWorkflowAgentState(entry.state, agentId),
      startedAt: readOptionalNumber(entry.startedAt),
      lastToolName: readOptionalString(entry.lastToolName),
      lastToolSummary: readOptionalString(entry.lastToolSummary),
      promptPreview: readOptionalString(entry.promptPreview),
      tokens: readOptionalNumber(entry.tokens),
      toolCalls: readOptionalNumber(entry.toolCalls),
      durationMs: readOptionalNumber(entry.durationMs),
      resultPreview: readOptionalString(entry.resultPreview),
    });
  }
  return agents;
}

/**
 * Maps one of the SDK's four background-task `system` events onto the
 * `task_status` fields, or returns null for any other `system` subtype.
 *
 * `task_started` and `task_progress` name the tool call that launched the
 * task; `task_updated` carries only the task id and a patch of what changed,
 * so the client has to remember the id from the start event. The patch's
 * `killed` is spelled `stopped` here, the word the task notification and the
 * history reader already use for a task that ended without an outcome.
 */
function readTaskStatusEvent(raw: AnyRecord): ClaudeTaskStatusEvent | null {
  const taskId = readOptionalString(raw.task_id);
  if (!taskId) {
    return null;
  }

  const shared = {
    taskId,
    toolUseId: readOptionalString(raw.tool_use_id),
  };

  switch (raw.subtype) {
    case 'task_started':
      return {
        ...shared,
        event: 'started',
        taskType: readOptionalString(raw.task_type),
        workflowName: readOptionalString(raw.workflow_name),
        description: readOptionalString(raw.description),
      };
    case 'task_progress':
      // A workflow's progress reports on each agent it spawned. Its
      // task-level `last_tool_name` is the current agent's label rather than
      // a tool — and nothing draws a task's, so it is not forwarded; the
      // client reads the current agent from `agents`.
      return {
        ...shared,
        event: 'progress',
        description: readOptionalString(raw.description),
        summary: readOptionalString(raw.summary),
        usage: readTaskUsage(raw.usage),
        agents: readWorkflowAgentsProgress(raw.workflow_progress),
      };
    case 'task_updated': {
      const patched = readOptionalString(readObjectRecord(raw.patch)?.status);
      return {
        ...shared,
        event: 'updated',
        status: patched === 'killed' ? 'stopped' : patched,
      };
    }
    case 'task_notification':
      return {
        ...shared,
        event: 'notification',
        status: readOptionalString(raw.status),
        summary: readOptionalString(raw.summary),
        usage: readTaskUsage(raw.usage),
        outputFile: readOptionalString(raw.output_file),
      };
    default:
      return null;
  }
}

type ClaudeSessionsProviderOptions = {
  /**
   * When the CLI run behind a session started, or null when none is up.
   * Injected so history tests can pin what a stopped run reads as without
   * driving a real SDK run.
   */
  getLiveRunStartTime?: LiveRunStartTimeProbe;
};

export class ClaudeSessionsProvider implements IProviderSessions {
  private readonly getLiveRunStartTime: LiveRunStartTimeProbe;

  constructor({ getLiveRunStartTime = defaultLiveRunStartTime }: ClaudeSessionsProviderOptions = {}) {
    this.getLiveRunStartTime = getLiveRunStartTime;
  }

  /**
   * Normalizes one Claude JSONL entry or live SDK stream event into the shared
   * message shape consumed by REST and WebSocket clients.
   *
   * Every user turn it produces is stamped with the transcript row's `uuid`,
   * which is the anchor "edit this message" and "fork from here" address. It is
   * applied here rather than at each `createNormalizedMessage` call because the
   * row-shape branches below have several exits, and an anchor missing from one
   * of them would show up as a message the user silently cannot edit.
   *
   * Prompts also carry the uuid they were submitted with as `clientMessageId`,
   * which is the identity an accepted steering echo carries.
   */
  normalizeMessage(rawMessage: unknown, sessionId: string | null): NormalizedMessage[] {
    const raw = readObjectRecord(rawMessage);
    const queued = readQueuedPromptRow(raw);
    const messages = this.normalizeMessageRows(queued?.row ?? rawMessage, sessionId);
    // Show the text that was pasted, not the wrapper tags Claude Code stores it in.
    for (const message of messages) {
      if (message.role === 'user' && message.kind === 'text' && typeof message.content === 'string') {
        message.content = unwrapPastedContent(message.content);
      }
    }
    // A synthesized id is useless as an anchor — it changes on every read — so
    // a row without its own uuid produces messages with no anchor at all.
    const anchorId = typeof raw?.uuid === 'string' && raw.uuid ? raw.uuid : null;
    const inputId = queued ? queued.sourceUuid : anchorId;
    for (const message of messages) {
      if (anchorId) {
        message.forkAnchorId = anchorId;
        // Editing resumes at the nearest assistant row before the prompt; for
        // input folded into a turn that is a tool call whose result is cut off.
        if (message.role === 'user' && !queued) {
          message.transcriptAnchorId = anchorId;
        }
      }
      if (inputId && message.kind === 'text' && message.role === 'user') {
        message.clientMessageId = inputId;
      }
    }

    return messages;
  }

  private normalizeMessageRows(rawMessage: unknown, sessionId: string | null): NormalizedMessage[] {
    const raw = readObjectRecord(rawMessage);
    if (!raw) {
      return [];
    }

    if (raw.type === 'content_block_delta' && raw.delta?.text) {
      return [createNormalizedMessage({ kind: 'stream_delta', content: raw.delta.text, sessionId, provider: PROVIDER })];
    }
    if (raw.type === 'content_block_stop') {
      return [createNormalizedMessage({ kind: 'stream_end', sessionId, provider: PROVIDER })];
    }

    const messages: NormalizedMessage[] = [];
    const ts = raw.timestamp || new Date().toISOString();
    const baseId = raw.uuid || generateMessageId('claude');

    if (raw.type === 'system') {
      // The live stream reports on background work — a launched workflow,
      // agent or shell command — through four `system` subtypes that the
      // transcript never records. They normalize to one `task_status` kind so
      // the client can keep a workflow's card current while it runs.
      const taskStatus = readTaskStatusEvent(raw);
      if (taskStatus) {
        return [createNormalizedMessage({
          id: baseId,
          sessionId,
          timestamp: ts,
          provider: PROVIDER,
          kind: 'task_status',
          ...taskStatus,
        })];
      }

      // Compaction boundaries render through the summary row that follows them,
      // and the other system events are lifecycle noise.
      if (raw.subtype !== 'local_command' || typeof raw.content !== 'string' || raw.isMeta === true) {
        return messages;
      }

      /**
       * The transcript keeps a local command's output (`/context`) as a system
       * row. Live, the SDK streams the same output as a `<synthetic>` assistant
       * reply with this row's uuid, so the id matches the one that reply gets.
       */
      const output = readLocalCommandOutput(raw.content);
      if (output !== null) {
        if (output) {
          messages.push(createNormalizedMessage({
            id: `${baseId}_0`,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'text',
            role: 'assistant',
            content: output,
            isLocalCommandStdout: true,
          }));
        }
        return messages;
      }

      // A command the CLI cannot run headless (`/model`) is echoed here as
      // plain text instead of a `<command-name>` user row.
      const echoedCommand = raw.content.trim();
      if (echoedCommand.startsWith('/')) {
        const [commandName, ...commandArgs] = echoedCommand.split(/\s+/);
        messages.push(createNormalizedMessage({
          id: baseId,
          sessionId,
          timestamp: ts,
          provider: PROVIDER,
          kind: 'text',
          role: 'user',
          content: echoedCommand,
          commandName,
          commandArgs: commandArgs.join(' '),
          isLocalCommand: true,
        }));
      }
      return messages;
    }

    if (raw.message?.role === 'user' && raw.message?.content && raw.isMeta !== true) {
      if (Array.isArray(raw.message.content)) {
        // Image attachments sent through the SDK are persisted as base64
        // `image` blocks next to the prompt text. Collect them so the UI can
        // render them on the user bubble.
        const imageAttachments: Array<{ data: string }> = [];
        for (const part of raw.message.content) {
          if (part?.type === 'image' && part.source?.type === 'base64' && typeof part.source.data === 'string') {
            const mediaType = typeof part.source.media_type === 'string' ? part.source.media_type : 'image/png';
            imageAttachments.push({ data: `data:${mediaType};base64,${part.source.data}` });
          }
        }
        let imagesAttached = false;
        let filesAttached = false;

        for (let partIndex = 0; partIndex < raw.message.content.length; partIndex++) {
          const part = raw.message.content[partIndex];
          if (part.type === 'tool_result') {
            messages.push(createNormalizedMessage({
              id: `${baseId}_tr_${part.tool_use_id}`,
              sessionId,
              timestamp: ts,
              provider: PROVIDER,
              kind: 'tool_result',
              toolId: part.tool_use_id,
              content: typeof part.content === 'string' ? part.content : JSON.stringify(part.content),
              isError: Boolean(part.is_error),
              // `toolUseResult` on disk, `tool_use_result` on the live SDK
              // stream. Reading only the transcript key meant a live agent
              // launch reached the client with no `isAsync`, so the card could
              // not tell the launch acknowledgement from an answer. The stream
              // value is the tool's whole structured output — an Edit carries
              // the file it edited — so it gets the same per-string cap the
              // transcript path applies before anything is sent or buffered.
              toolUseResult: truncateNestedOutput(raw.toolUseResult ?? raw.tool_use_result),
            }));
          } else if (part.type === 'text') {
            const text = part.text || '';
            const parsedFiles = parseFilesInputTag(text);
            if (
              (parsedFiles.text || parsedFiles.attachments.length > 0)
              && !isInternalContent(parsedFiles.text)
            ) {
              messages.push(createNormalizedMessage({
                id: `${baseId}_text_${partIndex}`,
                sessionId,
                timestamp: ts,
                provider: PROVIDER,
                kind: 'text',
                role: 'user',
                content: parsedFiles.text,
                images: !imagesAttached && imageAttachments.length > 0 ? imageAttachments : undefined,
                files: !filesAttached && parsedFiles.attachments.length > 0
                  ? parsedFiles.attachments
                  : undefined,
              }));
              imagesAttached = true;
              filesAttached = filesAttached || parsedFiles.attachments.length > 0;
            }
          }
        }

        if (messages.length === 0) {
          const textParts = raw.message.content
            .filter((part: AnyRecord) => part.type === 'text')
            .map((part: AnyRecord) => part.text)
            .filter(Boolean)
            .join('\n');
          if (textParts && !isInternalContent(textParts)) {
            messages.push(createNormalizedMessage({
              id: `${baseId}_text`,
              sessionId,
              timestamp: ts,
              provider: PROVIDER,
              kind: 'text',
              role: 'user',
              content: textParts,
              images: imageAttachments.length > 0 ? imageAttachments : undefined,
            }));
            imagesAttached = true;
          }
        }

        // Image-only turns still deserve a user bubble even without text.
        if (!imagesAttached && imageAttachments.length > 0) {
          messages.push(createNormalizedMessage({
            id: `${baseId}_images`,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'text',
            role: 'user',
            content: '',
            images: imageAttachments,
          }));
        }
      } else if (typeof raw.message.content === 'string') {
        const text = raw.message.content;

        /**
         * Claude stores compact summaries as synthetic "user" rows so the CLI
         * can resume the next session turn with the summary in-context.
         *
         * For the web UI this is much more useful as assistant-authored summary
         * text; otherwise it is both filtered by the generic internal-prefix
         * check and visually mislabeled as a user message.
         */
        if (isCompactSummaryRow(raw, text) && text.trim()) {
          messages.push(createNormalizedMessage({
            id: baseId,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'text',
            role: 'assistant',
            content: text,
            isCompactSummary: true,
          }));
          return messages;
        }

        /**
         * Local slash commands are serialized as tagged text even though they
         * are semantically a user action. Expose the parsed fields to the
         * frontend and emit a plain user-visible command string so the command
         * no longer disappears from history.
         */
        const localCommandPayload = parseLocalCommandPayload(text);
        if (localCommandPayload) {
          const displayText = buildLocalCommandDisplayText(localCommandPayload);
          if (displayText) {
            messages.push(createNormalizedMessage({
              id: baseId,
              sessionId,
              timestamp: ts,
              provider: PROVIDER,
              kind: 'text',
              role: 'user',
              content: displayText,
              commandName: localCommandPayload.commandName,
              commandMessage: localCommandPayload.commandMessage,
              commandArgs: localCommandPayload.commandArgs,
              isLocalCommand: true,
            }));
          }
          return messages;
        }

        /**
         * Local command stdout is also written as a "user" row in Claude's
         * transcript, but it is terminal output produced in response to the
         * command. Re-label it as assistant text so the chat transcript matches
         * the actual conversational flow seen by the user.
         */
        const stdoutText = readLocalCommandOutput(text);
        if (stdoutText !== null) {
          if (stdoutText) {
            messages.push(createNormalizedMessage({
              id: baseId,
              sessionId,
              timestamp: ts,
              provider: PROVIDER,
              kind: 'text',
              role: 'assistant',
              content: stdoutText,
              isLocalCommandStdout: true,
            }));
          }
          return messages;
        }

        const parsedFiles = parseFilesInputTag(text);
        if (
          (parsedFiles.text || parsedFiles.attachments.length > 0)
          && !isInternalContent(parsedFiles.text)
        ) {
          messages.push(createNormalizedMessage({
            id: baseId,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'text',
            role: 'user',
            content: parsedFiles.text,
            files: parsedFiles.attachments.length > 0 ? parsedFiles.attachments : undefined,
          }));
        }
      }
      return messages;
    }

    if (raw.type === 'thinking' && raw.message?.content) {
      messages.push(createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'thinking',
        content: raw.message.content,
      }));
      return messages;
    }

    if (raw.type === 'tool_use' && raw.toolName) {
      messages.push(createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'tool_use',
        toolName: raw.toolName,
        toolInput: raw.toolInput,
        toolId: raw.toolCallId || baseId,
      }));
      return messages;
    }

    if (raw.type === 'tool_result') {
      messages.push(createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'tool_result',
        toolId: raw.toolCallId || '',
        content: raw.output || '',
        isError: false,
      }));
      return messages;
    }

    if (raw.message?.role === 'assistant' && raw.message?.content) {
      if (isNoResponsePlaceholder(raw)) {
        return messages;
      }

      // Which model actually answered. It rides on the assistant row itself in
      // both the transcript and the live SDK stream, so history renders it
      // retroactively with no migration. Only prose carries it: a tool call has
      // no footer to show it in, and a locally-fabricated row (`<synthetic>`,
      // e.g. the usage-limit notice) gets no label rather than a guessed one.
      const answeredByModel = readAssistantModel(raw.message.model);

      if (Array.isArray(raw.message.content)) {
        let partIndex = 0;
        for (const part of raw.message.content) {
          if (part.type === 'text' && part.text) {
            messages.push(createNormalizedMessage({
              id: `${baseId}_${partIndex}`,
              sessionId,
              timestamp: ts,
              provider: PROVIDER,
              kind: 'text',
              role: 'assistant',
              content: part.text,
              model: answeredByModel,
            }));
          } else if (part.type === 'tool_use') {
            messages.push(createNormalizedMessage({
              id: `${baseId}_${partIndex}`,
              sessionId,
              timestamp: ts,
              provider: PROVIDER,
              kind: 'tool_use',
              toolName: part.name,
              toolInput: part.input,
              toolId: part.id,
            }));
          } else if (part.type === 'thinking' && part.thinking) {
            messages.push(createNormalizedMessage({
              id: `${baseId}_${partIndex}`,
              sessionId,
              timestamp: ts,
              provider: PROVIDER,
              kind: 'thinking',
              content: part.thinking,
            }));
          }
          partIndex++;
        }
      } else if (typeof raw.message.content === 'string') {
        messages.push(createNormalizedMessage({
          id: baseId,
          sessionId,
          timestamp: ts,
          provider: PROVIDER,
          kind: 'text',
          role: 'assistant',
          content: raw.message.content,
          model: answeredByModel,
        }));
      }
      return messages;
    }

    return messages;
  }

  /**
   * Finds the row to resume *through* so that `anchorId`'s turn is replaced.
   *
   * Walks up the `parentUuid` chain to the nearest assistant row, because the
   * SDK's `resumeSessionAt` is documented against assistant message ids — the
   * user row's immediate parent can be an attachment or an injected note.
   * Returns `null` when nothing precedes the edited prompt, which means the
   * conversation should start over rather than resume.
   */
  async resolveEditAnchor(
    sessionId: string,
    anchorId: string,
  ): Promise<{ found: boolean; resumeThroughId: string | null }> {
    const session = sessionsDb.getSessionById(sessionId);
    const jsonlPath = session?.jsonl_path;
    const providerSessionId = session?.provider_session_id;
    if (!jsonlPath || !providerSessionId) {
      return { found: false, resumeThroughId: null };
    }

    const rows = await readTranscriptRows(jsonlPath);
    const byUuid = new Map<string, AnyRecord>();
    for (const row of rows) {
      if (typeof row.uuid === 'string') {
        byUuid.set(row.uuid, row);
      }
    }

    const target = byUuid.get(anchorId);
    if (!target) {
      return { found: false, resumeThroughId: null };
    }

    const visited = new Set<string>([anchorId]);
    let parentUuid: unknown = target.parentUuid;
    while (typeof parentUuid === 'string' && !visited.has(parentUuid)) {
      visited.add(parentUuid);
      const parent = byUuid.get(parentUuid);
      if (!parent) {
        break;
      }
      if (parent.type === 'assistant') {
        return { found: true, resumeThroughId: parentUuid };
      }
      parentUuid = parent.parentUuid;
    }

    return { found: true, resumeThroughId: null };
  }

  /**
   * Reads one workflow agent's timeline from the transcript the run wrote for
   * it, under `<projectDir>/<providerSessionId>/subagents/workflows/<runId>/`
   * — the only place it exists, since the SDK never streams a workflow agent's
   * rows to the parent session.
   *
   * The journal beside it settles the agent when it has; short of that the
   * agent is running only while the process that spawned it is — the same
   * rule history applies to a launch row, keyed here on the agent's first row
   * rather than the launch's.
   */
  async readWorkflowAgentActivity(
    sessionId: string,
    runId: string,
    agentId: string,
  ): Promise<WorkflowAgentActivity | null> {
    const session = sessionsDb.getSessionById(sessionId);
    const jsonlPath = session?.jsonl_path;
    const providerSessionId = session?.provider_session_id;
    if (!jsonlPath || !providerSessionId) {
      return null;
    }

    const transcriptDir = path.join(path.dirname(jsonlPath), providerSessionId, 'subagents', 'workflows', runId);
    const transcriptPath = path.join(transcriptDir, `agent-${agentId}.jsonl`);
    try {
      await fsp.access(transcriptPath);
    } catch {
      return null;
    }

    const [transcript, journalAgents] = await Promise.all([
      readClaudeSubagentTranscript(transcriptPath),
      readWorkflowJournal(transcriptDir),
    ]);
    const journalAgent = journalAgents.find((agent) => agent.id === agentId);

    let status: WorkflowAgentActivity['agent']['status'];
    if (journalAgent && journalAgent.status !== 'running') {
      status = journalAgent.status;
    } else {
      const liveRunStartedAt = await resolveLiveRunStartTime(this.getLiveRunStartTime, sessionId, providerSessionId);
      status = liveRunStartedAt !== null && Date.parse(transcript.startedAt ?? '') >= liveRunStartedAt
        ? 'running'
        : 'stopped';
    }

    return {
      agent: {
        id: agentId,
        label: journalAgent?.label,
        model: transcript.model,
        status,
      },
      activity: transcript.activity
        .slice(-MAX_TRANSMITTED_SUBAGENT_ACTIVITIES)
        .map(truncateSubagentActivity),
      activityCount: transcript.activity.length,
    };
  }

  /**
   * Reads one page of a subagent's whole transcript — its task and follow-ups
   * included — from `<projectDir>/<providerSessionId>/subagents/`, where the
   * CLI writes every agent of the session, nested ones too.
   *
   * The status follows the card's rule for the launch that spawned it (see
   * `settleClaudeLaunchStatus`), except that the `finished` mark current CLIs
   * put in the agent's sidecar settles it outright. A nested agent's launch
   * is in its parent agent's transcript, and a synchronous agent has no
   * launch row until it returns; with no launch to go by, the agent is
   * running while the session's live run is newer than it, and otherwise
   * nothing can say.
   */
  async readSubagentTranscript(
    sessionId: string,
    agentId: string,
    page: SubagentTranscriptPageRequest,
  ): Promise<SubagentTranscript | null> {
    const session = sessionsDb.getSessionById(sessionId);
    const jsonlPath = session?.jsonl_path;
    const providerSessionId = session?.provider_session_id;
    if (!jsonlPath || !providerSessionId) {
      return null;
    }

    const located = await findClaudeSubagentTranscript(path.dirname(jsonlPath), providerSessionId, agentId);
    if (!located) {
      return null;
    }

    const [transcript, meta, launch, liveRunStartedAt] = await Promise.all([
      readClaudeSubagentTranscript(located.transcriptPath, { includeUserTurns: true }),
      readClaudeSubagentMeta(located.metaPath),
      findClaudeLaunch(jsonlPath, providerSessionId, agentId).catch(() => null),
      resolveLiveRunStartTime(this.getLiveRunStartTime, sessionId, providerSessionId),
    ]);

    let status: SubagentTranscriptStatus;
    if (launch) {
      status = settleClaudeLaunchStatus(launch, liveRunStartedAt);
      if (meta.finished && (status === 'running' || status === 'stopped')) {
        status = 'completed';
      }
    } else if (meta.finished) {
      status = 'completed';
    } else {
      status = liveRunStartedAt !== null && Date.parse(transcript.startedAt ?? '') >= liveRunStartedAt
        ? 'running'
        : 'unknown';
    }

    return {
      agentId,
      status,
      ...pageSubagentTranscript(transcript.activity, page),
      ...(transcript.prompt ? { prompt: transcript.prompt } : {}),
      ...(meta.description ? { description: meta.description } : {}),
      ...(transcript.model ? { model: transcript.model } : {}),
      ...(meta.agentType ? { name: meta.agentType } : {}),
    };
  }

  /**
   * Reads the tail of a backgrounded command's output. The file is the one
   * the launch acknowledgement (or the task's notification) in the session's
   * transcript names — or in one of its agents' transcripts, for a command an
   * agent backgrounded — and must be that task's own file under the CLI's
   * temp task directory.
   */
  async readBackgroundTaskOutput(
    sessionId: string,
    taskId: string,
    { tailBytes }: { tailBytes: number },
  ): Promise<BackgroundTaskOutput | null> {
    const session = sessionsDb.getSessionById(sessionId);
    const jsonlPath = session?.jsonl_path;
    const providerSessionId = session?.provider_session_id;
    if (!jsonlPath || !providerSessionId) {
      return null;
    }

    const launch = await findClaudeLaunch(jsonlPath, providerSessionId, taskId).catch(() => null);
    if (!launch || launch.launch !== 'bash' || !launch.outputFile) {
      return null;
    }
    const outputFile = await resolveClaudeTaskOutputPath(launch.outputFile, taskId);
    if (!outputFile) {
      return null;
    }

    const liveRunStartedAt = await resolveLiveRunStartTime(this.getLiveRunStartTime, sessionId, providerSessionId);
    const empty = { content: '', truncated: false, size: 0 };
    let tail = empty;
    if (outputFile.exists) {
      try {
        tail = await readFileTail(outputFile.path, tailBytes);
      } catch (error) {
        // The CLI clears its task directory when the session ends.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw error;
        }
      }
    }
    return {
      taskId,
      status: settleClaudeLaunchStatus(launch, liveRunStartedAt),
      outputFile: launch.outputFile,
      ...tail,
    };
  }

  /**
   * Loads Claude JSONL history for a project/session and returns normalized
   * messages, preserving the existing pagination behavior from projects.js.
   */
  async fetchHistory(
    sessionId: string,
    options: FetchHistoryOptions = {},
  ): Promise<FetchHistoryResult> {
    const { limit = null, offset = 0 } = options;
    const providerSessionId = options.providerSessionId ?? sessionId;

    // Load full history first so `total` reflects frontend-normalized messages,
    // not raw JSONL records. An unreadable transcript throws a retryable error.
    const result: ClaudeHistoryResult = await getSessionMessages(
      sessionId,
      providerSessionId,
      null,
      0,
      this.getLiveRunStartTime,
      options.transcriptPath,
    );

    const rawMessages = Array.isArray(result) ? result : (result.messages || []);

    const toolResultMap = new Map<string, ClaudeToolResult>();
    for (const raw of rawMessages) {
      if (raw.message?.role === 'user' && Array.isArray(raw.message?.content)) {
        for (const part of raw.message.content) {
          if (part.type === 'tool_result' && part.tool_use_id) {
            toolResultMap.set(part.tool_use_id, {
              content: part.content,
              isError: Boolean(part.is_error),
              subagentTools: raw.subagentTools,
              subagent: raw.subagent,
              workflow: raw.workflow,
              toolUseResult: raw.toolUseResult,
            });
          }
        }
      }
    }

    const normalized: NormalizedMessage[] = [];
    for (const raw of rawMessages) {
      normalized.push(...this.normalizeMessage(raw, sessionId));
    }

    for (const msg of normalized) {
      if (msg.kind === 'tool_use' && msg.toolId && toolResultMap.has(msg.toolId)) {
        const toolResult = toolResultMap.get(msg.toolId);
        if (!toolResult) {
          continue;
        }

        msg.toolResult = {
          content: typeof toolResult.content === 'string'
            ? toolResult.content
            : JSON.stringify(toolResult.content),
          isError: toolResult.isError,
          toolUseResult: toolResult.toolUseResult,
        };
        msg.subagentTools = toolResult.subagentTools;
        msg.subagent = toolResult.subagent;
        msg.workflow = toolResult.workflow;
      }
    }

    // Everything the transcript draws, and nothing else — so a page of N rows
    // is N rows the user sees, and `total` counts the same thing.
    const transcript = prepareTranscriptMessages(normalized);
    const total = transcript.length;
    const normalizedOffset = Math.max(0, offset);
    const normalizedLimit = limit === null ? null : Math.max(0, limit);
    const { page, hasMore } = sliceTailPage(transcript, normalizedLimit, normalizedOffset);
    const session = sessionsDb.getSessionById(sessionId);

    return {
      messages: page,
      total,
      hasMore,
      offset: normalizedOffset,
      limit: normalizedLimit,
      // Carried on every page, like the Codex and OpenCode readers do, so the
      // composer's counter tracks the conversation instead of being frozen at
      // whatever it was when the session was opened.
      tokenUsage: summarizeClaudeTokenUsage(
        rawMessages,
        await resolveClaudeContextWindow(session?.model, providerSessionId),
        // A session with no transcript yet has made no request.
        session?.jsonl_path ? (await readClaudeSessionTokens(session.jsonl_path)).total : 0,
      ),
    };
  }
}

import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

import type { DesktopTranscriptRow } from '@/modules/providers/list/antigravity/antigravity-desktop-store.service.js';
import { readObjectRecord, readOptionalString } from '@/shared/index.js';
import type { AnyRecord, NormalizedMessage, SubagentActivity, SubagentInfo, SubagentTranscriptStatus } from '@/shared/index.js';

/**
 * An agent `invoke_subagent` spawns is a conversation of its own, written as a
 * sibling brain of the conversation that invoked it:
 * `<brainRoot>/<conversationId>/.system_generated/logs/transcript_full.jsonl`.
 * The SDK keeps one brain root per Codey session (`<session>/sdk/app/brain`),
 * Desktop one for all of them (`~/.gemini/antigravity/brain`).
 *
 * Nothing on the call itself names the conversation it started. The invoking
 * conversation's trajectory does: the `INVOKE_SUBAGENT` step that answers the
 * call lists the conversations it created, in the order of the call's
 * `Subagents`. Each one's task reaches it as a `SYSTEM_MESSAGE` from the
 * invoker, and its report goes back the same way.
 */

/** A brain conversation id as the SDK (32 hex digits) and Desktop (a UUID) mint them. */
const CONVERSATION_ID_RE = /^[A-Za-z0-9_-]{4,128}$/;
/** Largest trajectory read whole; a longer one is read from its compact copy. */
const MAX_TRANSCRIPT_BYTES = 32 * 1024 * 1024;
/**
 * How recently an agent's trajectory must have been written for it to count
 * as still working when its last step says nothing either way — a tool has
 * returned and the model has not answered yet.
 */
const ACTIVE_WINDOW_MS = 10 * 60_000;
/** The `[Message] … sender=<id> … content=<text>` envelope one conversation's message arrives in. */
const SYSTEM_MESSAGE_RE = /\[Message\][^\n]*?\bsender=([A-Za-z0-9_-]+)[^\n]*?\bcontent=([\s\S]*?)(?:\n<\/SYSTEM_MESSAGE>|$)/;

export function isAntigravityConversationId(value: string): boolean {
  return CONVERSATION_ID_RE.test(value);
}

function transcriptPaths(brainRoot: string, conversationId: string): string[] {
  const logs = path.join(brainRoot, conversationId, '.system_generated', 'logs');
  return [path.join(logs, 'transcript_full.jsonl'), path.join(logs, 'transcript.jsonl')];
}

function stepIndexOf(row: DesktopTranscriptRow, fallback: number): number {
  const value = Number(row.step_index);
  return Number.isFinite(value) ? value : fallback;
}

/**
 * Reads one brain conversation's trajectory, ordered by step. Steps are
 * appended when they finish, so a planner step that waited on its tools lands
 * after them in the file; sorting restores the order calls and results pair in.
 */
export async function readBrainTranscriptRows(
  brainRoot: string,
  conversationId: string,
): Promise<{ rows: DesktopTranscriptRow[]; mtimeMs: number } | null> {
  if (!CONVERSATION_ID_RE.test(conversationId)) {
    return null;
  }
  for (const filePath of transcriptPaths(brainRoot, conversationId)) {
    let info;
    try {
      info = await stat(filePath);
    } catch {
      continue;
    }
    if (!info.isFile() || info.size > MAX_TRANSCRIPT_BYTES) {
      continue;
    }
    const rows: Array<{ row: DesktopTranscriptRow; order: number }> = [];
    for (const line of (await readFile(filePath, 'utf8')).split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed = readObjectRecord(JSON.parse(line));
        if (parsed) rows.push({ row: parsed as unknown as DesktopTranscriptRow, order: rows.length });
      } catch {
        // The agent may still be appending its last step.
      }
    }
    rows.sort((a, b) => stepIndexOf(a.row, a.order) - stepIndexOf(b.row, b.order) || a.order - b.order);
    return { rows: rows.map(({ row }) => row), mtimeMs: info.mtimeMs };
  }
  return null;
}

/** The `Subagents[].Prompt` of an `invoke_subagent` call, whichever shape its input arrived in. */
export function readInvokePrompts(toolInput: unknown): string[] {
  let input = toolInput;
  if (typeof input === 'string') {
    try {
      input = JSON.parse(input);
    } catch {
      return [];
    }
  }
  const subagents = readObjectRecord(input)?.Subagents;
  return Array.isArray(subagents)
    ? subagents.map((entry) => readOptionalString(readObjectRecord(entry)?.Prompt) ?? '')
    : [];
}

/** The conversations an `INVOKE_SUBAGENT` step (or a Desktop result row quoting it) says it created, in order. */
export function readInvokedConversationIds(content: string): string[] {
  const ids: string[] = [];
  for (const match of content.matchAll(/"conversationId"\s*:\s*"([A-Za-z0-9_-]{4,128})"/g)) {
    if (!ids.includes(match[1])) ids.push(match[1]);
  }
  return ids;
}

function promptHead(prompt: string | undefined): string {
  return (prompt ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
}

function describePrompt(prompt: string | undefined): string | undefined {
  const head = prompt?.split('\n', 1)[0]?.trim();
  if (!head) return undefined;
  return head.length > 80 ? `${head.slice(0, 79)}…` : head;
}

type Invocation = { prompts: string[]; conversationIds: string[] };

type InvokingTrajectory = {
  invocations: Invocation[];
  /** What each agent last reported back, by its conversation id. */
  replies: Map<string, string>;
  /** The role the harness gave each agent, from its "active subagents" listings. */
  roles: Map<string, string>;
};

/** Reads one envelope a conversation's `SYSTEM_MESSAGE` step carries, when it carries one. */
function readSystemMessage(row: DesktopTranscriptRow): { sender: string; content: string } | null {
  if (row.type !== 'SYSTEM_MESSAGE' || typeof row.content !== 'string') {
    return null;
  }
  const match = SYSTEM_MESSAGE_RE.exec(row.content);
  return match ? { sender: match[1], content: match[2].trim() } : null;
}

/**
 * Reads what an invoking conversation's trajectory says about the agents it
 * spawned: every `invoke_subagent` call with the conversations its
 * `INVOKE_SUBAGENT` step created, each agent's last report, and the role the
 * harness lists it under.
 */
export function readInvokingTrajectory(rows: DesktopTranscriptRow[]): InvokingTrajectory {
  const invocations: Invocation[] = [];
  const replies = new Map<string, string>();
  const roles = new Map<string, string>();

  for (const row of rows) {
    if (row.type === 'PLANNER_RESPONSE' && Array.isArray(row.tool_calls)) {
      for (const call of row.tool_calls) {
        if (call?.name === 'invoke_subagent') {
          invocations.push({ prompts: readInvokePrompts(call.args), conversationIds: [] });
        }
      }
      continue;
    }
    if (row.type === 'INVOKE_SUBAGENT' && typeof row.content === 'string') {
      const pending = invocations.find((invocation) => invocation.conversationIds.length === 0);
      if (pending) pending.conversationIds = readInvokedConversationIds(row.content);
      continue;
    }
    const message = readSystemMessage(row);
    if (message) {
      replies.set(message.sender, message.content);
      continue;
    }
    if (typeof row.content === 'string' && row.content.includes('active subagent')) {
      // `You have N active subagent(s):` and a JSON list of them.
      const listing = row.content.slice(row.content.indexOf('['), row.content.lastIndexOf(']') + 1);
      try {
        for (const entry of JSON.parse(listing) as AnyRecord[]) {
          const id = readOptionalString(entry?.conversationId);
          const role = readOptionalString(entry?.role);
          if (id && role) roles.set(id, role);
        }
      } catch {
        // Not the listing shape; nothing to learn from it.
      }
    }
  }

  return { invocations, replies, roles };
}

/**
 * Where one agent stands by its own trajectory: a step still running, or a
 * planner step whose tools have not all answered, is work in progress; a
 * planner step with no tool calls is its final answer. A trajectory whose
 * last step says neither counts as working only while it is being written.
 */
function settleTrajectoryStatus(rows: DesktopTranscriptRow[], mtimeMs: number, now: number): SubagentTranscriptStatus {
  const last = rows.at(-1);
  if (!last) {
    return now - mtimeMs < ACTIVE_WINDOW_MS ? 'running' : 'unknown';
  }
  if (last.status === 'RUNNING' || last.status === 'PENDING') {
    return 'running';
  }
  if (last.type === 'ERROR_MESSAGE') {
    return 'failed';
  }
  if (last.type === 'PLANNER_RESPONSE') {
    return Array.isArray(last.tool_calls) && last.tool_calls.length > 0 ? 'running' : 'completed';
  }
  return now - mtimeMs < ACTIVE_WINDOW_MS ? 'running' : 'stopped';
}

/**
 * Flattens one agent's trajectory into the shared activity timeline, pairing
 * each planner step's tool calls with the steps that answered them the way
 * the Desktop transcript reader does. Messages the agent was sent — its task,
 * and anything its invoker or another agent told it later — are its `user`
 * turns. An agent it invoked in turn is a call carrying that agent's id.
 */
export function readSubagentTrajectory(rows: DesktopTranscriptRow[]): {
  activity: SubagentActivity[];
  prompt?: string;
  model?: string;
  invoker?: string;
} {
  const activity: SubagentActivity[] = [];
  const pending: SubagentActivity[] = [];
  let prompt: string | undefined;
  let invoker: string | undefined;
  let model: string | undefined;

  rows.forEach((row, index) => {
    const timestamp = typeof row.created_at === 'string' ? row.created_at : undefined;
    const message = readSystemMessage(row);
    if (message) {
      prompt ??= message.content;
      invoker ??= message.sender;
      activity.push({ kind: 'user', content: message.content, timestamp });
      return;
    }
    if (row.type === 'USER_INPUT' && typeof row.content === 'string' && row.content.trim()) {
      prompt ??= row.content.trim();
      activity.push({ kind: 'user', content: row.content.trim(), timestamp });
      return;
    }
    if (row.source === 'MODEL' && row.type === 'PLANNER_RESPONSE') {
      pending.length = 0;
      if (typeof row.model === 'string' && row.model) model = row.model;
      if (typeof row.thinking === 'string' && row.thinking.trim()) {
        activity.push({ kind: 'thinking', content: row.thinking.trim(), timestamp });
      }
      if (typeof row.content === 'string' && row.content.trim()) {
        activity.push({ kind: 'text', content: row.content, timestamp });
      }
      (Array.isArray(row.tool_calls) ? row.tool_calls : []).forEach((call, callIndex) => {
        const tool: SubagentActivity = {
          kind: 'tool',
          toolId: readOptionalString(call?.id) ?? `ag-step-${stepIndexOf(row, index)}-tc-${callIndex}`,
          toolName: readOptionalString(call?.name) ?? 'tool',
          toolInput: call?.args ?? {},
          timestamp,
        };
        activity.push(tool);
        pending.push(tool);
      });
      return;
    }
    if (row.source === 'MODEL' && row.status !== 'RUNNING') {
      const tool = pending.shift();
      if (!tool) return;
      const raw = typeof row.content === 'string' ? row.content : '';
      // Result steps open with their own `Created At` / `Completed At` lines.
      const content = raw.replace(/^(?:(?:Created|Completed) At:\s+\S+\r?\n)+/, '').trim();
      const errorText = typeof row.error === 'string' ? row.error : '';
      tool.toolResult = { content: errorText || content, isError: row.status === 'ERROR' || Boolean(errorText) };
      if (row.type === 'INVOKE_SUBAGENT') {
        const [first, ...rest] = readInvokedConversationIds(raw);
        if (first) tool.agentId = first;
        const prompts = readInvokePrompts(tool.toolInput);
        rest.forEach((agentId, restIndex) => {
          activity.push({
            kind: 'tool',
            toolId: `${tool.toolId}:${agentId}`,
            toolName: 'Agent',
            toolInput: { description: describePrompt(prompts[restIndex + 1]), prompt: prompts[restIndex + 1] },
            agentId,
            timestamp,
          });
        });
      }
    }
  });

  return { activity, prompt, model, invoker };
}

/**
 * Reads one agent's whole trajectory for the transcript viewer, with its
 * status. `reported` is set when the invoker's trajectory holds the agent's
 * report, which settles it as completed whatever its own last step says.
 */
export async function readAntigravitySubagent(
  brainRoot: string,
  conversationId: string,
  { reported = false, now = Date.now() }: { reported?: boolean; now?: number } = {},
): Promise<{ activity: SubagentActivity[]; status: SubagentTranscriptStatus; prompt?: string; model?: string; invoker?: string } | null> {
  const trajectory = await readBrainTranscriptRows(brainRoot, conversationId);
  if (!trajectory) {
    return null;
  }
  const read = readSubagentTrajectory(trajectory.rows);
  const status = settleTrajectoryStatus(trajectory.rows, trajectory.mtimeMs, now);
  return { ...read, status: reported && status !== 'failed' ? 'completed' : status };
}

/**
 * Makes each `invoke_subagent` call in a conversation's history a subagent
 * card, the way Claude's `Agent` and Codex's `spawn_agent` calls are: its
 * `subagent` names the first agent it started, and its timeline lists every
 * agent it started — each with the id that opens its transcript and the
 * report it sent back. Calls are paired with the trajectory's invocations in
 * order, and by their prompts where the order does not hold (a compacted
 * trajectory); a Desktop result row quotes the created conversations itself.
 */
export async function attachAntigravitySubagents(
  messages: NormalizedMessage[],
  { brainRoot, conversationId, now = Date.now() }: { brainRoot: string; conversationId: string; now?: number },
): Promise<void> {
  const calls = messages.filter((message) => message.kind === 'tool_use' && message.toolName === 'invoke_subagent');
  if (calls.length === 0) {
    return;
  }

  const trajectory = await readBrainTranscriptRows(brainRoot, conversationId);
  const invoking = trajectory
    ? readInvokingTrajectory(trajectory.rows)
    : { invocations: [] as Invocation[], replies: new Map<string, string>(), roles: new Map<string, string>() };
  const resultsById = new Map<string, NormalizedMessage>();
  for (const message of messages) {
    if (message.kind === 'tool_result' && message.toolId) resultsById.set(message.toolId, message);
  }

  const used = new Set<Invocation>();
  for (const [index, call] of calls.entries()) {
    const prompts = readInvokePrompts(call.toolInput);
    const matches = (invocation: Invocation) => !used.has(invocation)
      && invocation.conversationIds.length > 0
      && promptHead(invocation.prompts[0]) === promptHead(prompts[0]);
    const invocation = [invoking.invocations[index]].find((candidate) => candidate && matches(candidate))
      ?? invoking.invocations.find(matches);
    const result = call.toolId ? resultsById.get(call.toolId) : undefined;
    const resultText = typeof result?.content === 'string' ? result.content : '';
    const conversationIds = invocation?.conversationIds ?? readInvokedConversationIds(resultText);
    if (invocation) used.add(invocation);
    if (conversationIds.length === 0) continue;

    const statuses = await Promise.all(conversationIds.map(async (id): Promise<SubagentInfo['status']> => {
      if (invoking.replies.has(id)) return 'completed';
      const child = await readAntigravitySubagent(brainRoot, id, { now });
      return child?.status === 'running' || child?.status === 'completed' || child?.status === 'failed' ? child.status : 'stopped';
    }));
    const status: SubagentInfo['status'] = statuses.includes('running')
      ? 'running'
      : statuses.includes('failed') ? 'failed' : statuses.every((value) => value === 'completed') ? 'completed' : 'stopped';
    // The SDK answers the call with the task's title; a Desktop row quotes the created conversations instead.
    const title = resultText && !resultText.includes('\n') && resultText.length <= 120 ? resultText : undefined;

    call.subagent = {
      id: conversationIds[0],
      description: title ?? invoking.roles.get(conversationIds[0]) ?? describePrompt(prompts[0]),
      status,
      ...(conversationIds.length > 1 ? { name: `${conversationIds.length} agents` } : {}),
    };
    call.subagentTools = conversationIds.map((agentId, agentIndex): SubagentActivity => {
      const reply = invoking.replies.get(agentId);
      return {
        kind: 'tool',
        toolId: `${call.toolId ?? call.id}:${agentId}`,
        toolName: 'Agent',
        toolInput: {
          description: invoking.roles.get(agentId) ?? describePrompt(prompts[agentIndex]),
          prompt: prompts[agentIndex],
        },
        agentId,
        ...(reply ? { toolResult: { content: reply, isError: false } } : {}),
      };
    });
  }
}

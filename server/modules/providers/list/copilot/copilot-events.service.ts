import { createReadStream } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

import { createCopilotChecklist } from '@/modules/providers/list/copilot/copilot-checklist.service.js';
import { copilotSessionDirectory } from '@/modules/providers/list/copilot/copilot-settings.service.js';
import {
  mapCopilotToolCall, mapCopilotToolResult, readCopilotBackgroundShell,
} from '@/modules/providers/list/copilot/copilot-tools.service.js';
import type { CopilotToolCall, CopilotToolRow } from '@/modules/providers/list/copilot/copilot-tools.service.js';
import { isImageAttachmentDescriptor } from '@/shared/image-attachments.js';
import { createNormalizedMessage, readObjectRecord, readOptionalString } from '@/shared/index.js';
import type { AnyRecord, NormalizedMessage, SubagentInfo } from '@/shared/index.js';

/** One event, as `events.jsonl` keeps it and the SDK delivers it. */
export type CopilotEvent = {
  id: string;
  type: string;
  timestamp: string;
  /** The subagent the event belongs to; absent on the session's own. */
  agentId?: string;
  /** Only the SDK delivers these; the transcript leaves them out. */
  ephemeral?: boolean;
  data: AnyRecord;
};

/** A subagent or command that runs beside the turn, from its launch until it reports. */
export type CopilotTask = {
  /** Names the task in every list and card. Shell numbers start over with each process, so they cannot. */
  taskId: string;
  /** What Copilot itself calls it: the agent's ID or the shell's number. */
  nativeId: string;
  toolCallId: string;
  kind: 'shell' | 'agent';
  /** The subagent that launched it, when the session's own turn did not. */
  launchedBy?: string;
  background: boolean;
  description: string;
  startedAt: number;
  status: 'running' | 'completed' | 'failed' | 'stopped';
  name?: string;
  type?: string;
  model?: string;
};

type OpenCall = { call: CopilotToolCall; rows: CopilotToolRow[]; agentId?: string };

/** Marks a slash command and what it answered, neither of which Copilot itself would write down. */
export const COPILOT_COMMAND = 'codey_command';
export const COPILOT_COMMAND_OUTPUT = 'codey_command_output';
/** Marks as much of an answer as had arrived when its turn was stopped. */
export const COPILOT_CUT_OFF_ANSWER = 'codey_cut_off_answer';

/** Prompts people did not type: instructions, skill bodies, and one agent's messages to another. */
const SHOWN_SOURCES = /^(?:user|command-.*|schedule-\d+)$/;

// Prompts and tool definitions as sent to the model: most of a transcript's size, and nothing Codey shows.
const UNREAD_LINES = /^\{"type":"(?:system\.message|instruction\.update|session\.tool_baseline|session\.usage_checkpoint|model\.\w+|hook\.\w+)"/;

/** Reads one transcript line. A line still being written, or cut off by a crash, gives null. */
export function parseCopilotEvent(line: string): CopilotEvent | null {
  if (!line) return null;
  try {
    const event = readObjectRecord(JSON.parse(line));
    const data = readObjectRecord(event?.data);
    if (!event || !data || typeof event.type !== 'string' || typeof event.id !== 'string') return null;
    return {
      id: event.id, type: event.type, data, timestamp: String(event.timestamp ?? ''),
      ...(typeof event.agentId === 'string' ? { agentId: event.agentId } : {}),
    };
  } catch {
    return null;
  }
}

/** Every event of a transcript that history, usage and titles read. */
export async function readCopilotTranscript(transcriptPath: string): Promise<CopilotEvent[]> {
  const events: CopilotEvent[] = [];
  const lines = createInterface({ input: createReadStream(transcriptPath, 'utf8'), crlfDelay: Infinity });
  for await (const line of lines) {
    const event = UNREAD_LINES.test(line) ? null : parseCopilotEvent(line);
    if (event) events.push(event);
  }
  return events;
}

/** The answer in `read_agent` output, without the state line and turn labels around it. */
function agentReport(content: string): string {
  const start = content.indexOf('\n\n[Turn ');
  if (start === -1) return content;
  const turns = content.slice(start).split(/\n\n\[Turn \d+\]\n/).map((turn) => turn.trim()).filter(Boolean);
  return turns[turns.length - 1] ?? '';
}

function attachmentsOf(data: AnyRecord): { images?: AnyRecord[]; files?: AnyRecord[] } {
  const attachments = (Array.isArray(data.attachments) ? data.attachments : []).flatMap((value: unknown) => {
    const entry = readObjectRecord(value);
    const file = readOptionalString(entry?.path);
    return entry?.type === 'file' && file
      ? [{ path: file, name: readOptionalString(entry.displayName) ?? path.basename(file), ...(entry.mimeType ? { mimeType: String(entry.mimeType) } : {}) }]
      : [];
  });
  const images = attachments.filter(isImageAttachmentDescriptor);
  const files = attachments.filter((entry) => !isImageAttachmentDescriptor(entry));
  return { ...(images.length ? { images } : {}), ...(files.length ? { files } : {}) };
}

/**
 * Turns Copilot's events into the chat's rows. A running turn and a reload of
 * the same session both read through here, so a row has the same ID and the
 * same content either way.
 *
 * Reading is stateful: results, plans, checklists and background work refer
 * back to earlier events, so one reader takes a session's events in order.
 * With `live`, a reply comes out as the stream that produced it instead of a
 * finished row. A tool result can come out twice for one call: the second
 * replaces what the first said, once background work has reported.
 */
export class CopilotEventReader {
  /** Every task the events launched, by its taskId. */
  readonly tasks = new Map<string, CopilotTask>();
  /** What the last stopped turn had answered so far, which Copilot itself does not keep. */
  cutOff = '';

  private readonly calls = new Map<string, OpenCall>();
  /** Calls the runtime made on the model's behalf to hand it a finished task's output. */
  private readonly injected = new Set<string>();
  private readonly agents = new Map<string, CopilotTask>();
  private readonly shells = new Map<string, CopilotTask>();
  private readonly checklist = createCopilotChecklist();
  private readonly planPath: string;
  private plan = '';
  private thinking = '';
  private streamed = '';
  private model: string | undefined;

  constructor(private readonly options: { sessionId: string | null; nativeId: string; live?: boolean }) {
    this.planPath = path.join(copilotSessionDirectory(options.nativeId), 'plan.md');
  }

  read(event: CopilotEvent): NormalizedMessage[] {
    const { data, agentId } = event;
    switch (event.type) {
      case 'user.message':
        return this.readPrompt(event);
      case 'assistant.reasoning_delta':
        if (!agentId) this.thinking += String(data.deltaContent ?? '');
        return [];
      case 'assistant.message_delta':
        return agentId || !this.options.live ? [] : this.readDelta(event);
      case 'assistant.message':
        return this.readReply(event);
      case 'tool.execution_start':
        return this.readCall(event);
      case 'tool.execution_complete':
        return this.readResult(event);
      case 'subagent.started':
        return this.startAgent(event);
      case 'subagent.completed': case 'subagent.failed': {
        const task = agentId ? this.agents.get(agentId) : undefined;
        if (task) {
          // Copilot ends its idle agents the same way as it exits, long after they reported.
          if (data.cancelled !== true) task.status = event.type === 'subagent.failed' ? 'failed' : 'completed';
          else if (task.status === 'running') task.status = 'stopped';
          task.model = readOptionalString(data.model) ?? task.model;
        }
        return [];
      }
      case 'system.notification':
        return this.readNotification(event);
      case 'session.compaction_complete':
        return agentId ? [] : [this.readCompaction(event)];
      case 'session.task_complete': {
        const summary = readOptionalString(data.summary);
        return summary && data.success !== false ? this.reply(event, event.id, summary) : [];
      }
      case 'session.info':
        if (data.infoType === COPILOT_CUT_OFF_ANSWER && this.options.live) return [];
        if (data.infoType === COPILOT_COMMAND) return [this.row(event, { kind: 'text', role: 'user', id: event.id, content: String(data.message ?? '') })];
        return data.infoType === COPILOT_COMMAND_OUTPUT || data.infoType === COPILOT_CUT_OFF_ANSWER ? this.reply(event, event.id, String(data.message ?? '')) : [];
      case 'session.error':
        return [this.row(event, { kind: 'error', id: event.id, content: String(data.message ?? 'Copilot failed.') })];
      case 'abort':
        if (agentId) return [];
        this.cutOff = this.streamed;
        this.streamed = '';
        this.thinking = '';
        return this.interrupt(event, false);
      case 'session.start': case 'session.resume': case 'session.shutdown': {
        const rows = this.abandon(event.timestamp);
        this.shells.clear();
        return rows;
      }
      default:
        return [];
    }
  }

  /** Calls and tasks live in the runtime process; once that is gone, whatever had not reported never will. */
  abandon(timestamp: string): NormalizedMessage[] {
    return this.interrupt({ id: '', type: '', timestamp, data: {} }, true);
  }

  /** The cards a call still running is shown as; an approval names its tool the same way. */
  openRows(toolCallId: string | undefined): CopilotToolRow[] {
    return (toolCallId && this.calls.get(toolCallId)?.rows) || [];
  }

  /** Reports a task the runtime no longer runs and no event will mention, because it was cancelled. */
  settle(task: CopilotTask, status: CopilotTask['status']): NormalizedMessage {
    task.status = status;
    return this.taskStatus({ id: '', type: '', timestamp: new Date().toISOString(), data: {} }, task, { event: 'notification' });
  }

  /** The identity a `Task` card shows, for the call that launched an agent. */
  agentInfo(task: CopilotTask): SubagentInfo {
    return {
      id: task.nativeId, status: task.status, description: task.description,
      ...(task.name ? { name: task.name } : {}), ...(task.type ? { type: task.type } : {}), ...(task.model ? { model: task.model } : {}),
    };
  }

  close(): void {
    this.checklist.close();
  }

  private row(event: CopilotEvent, fields: Partial<NormalizedMessage> & Pick<NormalizedMessage, 'kind'>): NormalizedMessage {
    return createNormalizedMessage({
      provider: 'copilot', sessionId: this.options.sessionId, timestamp: event.timestamp,
      ...(event.agentId ? { parentToolUseId: this.agents.get(event.agentId)?.toolCallId ?? event.agentId } : {}),
      ...fields,
    });
  }

  private readPrompt(event: CopilotEvent): NormalizedMessage[] {
    const { data } = event;
    const attachments = attachmentsOf(data);
    const content = String(data.content ?? '');
    const isAgentPrompt = Boolean(event.agentId);
    if ((!isAgentPrompt && data.source && !SHOWN_SOURCES.test(String(data.source))) || data.isAutopilotContinuation === true
      || (!content.trim() && !attachments.images && !attachments.files)) return [];
    return [this.row(event, {
      kind: 'text', role: 'user', id: readOptionalString(data.messageId) ?? event.id, content, ...attachments,
      ...(data.clientTurnId ? { clientMessageId: String(data.clientTurnId) } : {}),
      ...(isAgentPrompt ? {} : { forkAnchorId: event.id }),
      // A message that joined a running turn cannot be edited: there is no turn of its own to run again.
      ...(isAgentPrompt || data.delivery === 'steering' ? {} : { transcriptAnchorId: event.id }),
    })];
  }

  private readDelta(event: CopilotEvent): NormalizedMessage[] {
    const content = String(event.data.deltaContent ?? '');
    if (!content) return [];
    const rows = this.streamed ? [] : this.flushThinking(event, String(event.data.messageId));
    this.streamed += content;
    return [...rows, this.row(event, { kind: 'stream_delta', content, model: this.model })];
  }

  private flushThinking(event: CopilotEvent, messageId: string, content = this.thinking): NormalizedMessage[] {
    this.thinking = '';
    return content.trim()
      ? [this.row(event, { kind: 'thinking', id: `${messageId}:thinking`, content, ...(this.model ? { model: this.model } : {}) })]
      : [];
  }

  private readReply(event: CopilotEvent): NormalizedMessage[] {
    const { data, agentId } = event;
    const messageId = readOptionalString(data.messageId) ?? event.id;
    const model = readOptionalString(data.model);
    if (!model && !data.content) {
      for (const request of Array.isArray(data.toolRequests) ? data.toolRequests : []) {
        const toolCallId = readOptionalString(readObjectRecord(request)?.toolCallId);
        if (toolCallId) this.injected.add(toolCallId);
      }
    }
    if (agentId) {
      const row = (fields: Partial<NormalizedMessage> & Pick<NormalizedMessage, 'kind'>) => this.row(event, { ...fields, ...(model ? { model } : {}) });
      return [
        ...(data.reasoningText ? [row({ kind: 'thinking', id: `${messageId}:thinking`, content: String(data.reasoningText) })] : []),
        ...(String(data.content ?? '').trim() ? [row({ kind: 'text', role: 'assistant', id: messageId, content: String(data.content) })] : []),
      ];
    }
    this.model = model ?? this.model;
    return [
      // The whole thought replaces what streaming had shown of it, under the same ID.
      ...this.flushThinking(event, messageId, readOptionalString(data.reasoningText) ?? this.thinking),
      ...this.reply(event, messageId, String(data.content ?? '')),
    ];
  }

  private reply(event: CopilotEvent, id: string, content: string): NormalizedMessage[] {
    const model = this.model ? { model: this.model } : {};
    if (this.options.live) {
      const rows = !this.streamed && content.trim() ? [this.row(event, { kind: 'stream_delta', content, ...model })] : [];
      const ended = this.streamed || rows.length ? [this.row(event, { kind: 'stream_end', ...model })] : [];
      this.streamed = '';
      return [...rows, ...ended];
    }
    return content.trim()
      ? [this.row(event, { kind: 'text', role: 'assistant', id, forkAnchorId: event.id, content, ...model })]
      : [];
  }

  private readCall(event: CopilotEvent): NormalizedMessage[] {
    const { data } = event;
    const call: CopilotToolCall = {
      toolCallId: String(data.toolCallId), toolName: String(data.toolName), arguments: data.arguments,
      mcpServerName: readOptionalString(data.mcpServerName), mcpToolName: readOptionalString(data.mcpToolName),
    };
    const open: OpenCall = { call, rows: [], agentId: event.agentId };
    this.calls.set(call.toolCallId, open);
    // A checklist is drawn once its statement has run, and a finished task's output on the card that launched it.
    if (this.injected.has(call.toolCallId) || (call.toolName === 'sql' && this.isChecklistQuery(call))) return [];
    open.rows = call.toolName === 'exit_plan_mode'
      ? [{ toolId: call.toolCallId, toolName: 'ExitPlanMode', toolInput: { plan: this.plan || String(readObjectRecord(call.arguments)?.summary ?? '') } }]
      : mapCopilotToolCall(call);
    this.trackPlan(open.rows);
    return open.rows.map((row) => this.row(event, { kind: 'tool_use', id: `${row.toolId}:call`, ...row }));
  }

  /** Stopping a turn stops its own agents with it, but not what runs in the background. */
  private belongsToTurn(agentId: string | undefined): boolean {
    for (let task = agentId ? this.agents.get(agentId) : undefined; task; task = task.launchedBy ? this.agents.get(task.launchedBy) : undefined) {
      if (task.background) return false;
    }
    return true;
  }

  /** Copilot writes no result for a call that was cut off, and one without a result would look like it still runs. */
  private interrupt(event: CopilotEvent, withBackground: boolean): NormalizedMessage[] {
    const rows: NormalizedMessage[] = [];
    for (const [toolCallId, { rows: cards, agentId }] of this.calls) {
      if (!withBackground && !this.belongsToTurn(agentId)) continue;
      this.calls.delete(toolCallId);
      rows.push(...cards.map(({ toolId, toolName }) => this.row({ ...event, agentId }, {
        kind: 'tool_result', id: `${toolId}:result`, toolId, toolName, content: 'Interrupted before it finished.', isError: true,
      })));
    }
    for (const task of this.tasks.values()) {
      const isOver = withBackground || (task.kind === 'agent' && this.belongsToTurn(task.nativeId));
      if (isOver && task.status === 'running') task.status = 'stopped';
    }
    return rows;
  }

  private isChecklistQuery(call: CopilotToolCall): boolean {
    const query = readObjectRecord(call.arguments)?.query;
    return typeof query === 'string' && /\b(?:INSERT|REPLACE|UPDATE|DELETE)\b[\s\S]*\btodos\b/i.test(query);
  }

  /** Copilot writes its plan to a file and then submits only a summary of it for approval. */
  private trackPlan(rows: CopilotToolRow[]): void {
    for (const { toolName, toolInput } of rows) {
      const input = readObjectRecord(toolInput);
      if (path.resolve(String(input?.file_path ?? '')) !== this.planPath) continue;
      if (toolName === 'Write') this.plan = String(input?.content ?? '');
      if (toolName === 'Edit') this.plan = this.plan.replace(String(input?.old_string ?? ''), () => String(input?.new_string ?? ''));
    }
  }

  private readResult(event: CopilotEvent): NormalizedMessage[] {
    const { data } = event;
    const open = this.calls.get(String(data.toolCallId));
    if (!open) return [];
    this.calls.delete(open.call.toolCallId);
    const { call } = open;
    const result = mapCopilotToolResult(call, data);
    const rows: NormalizedMessage[] = [];

    if (call.toolName === 'sql' && !open.rows.length && !this.injected.has(call.toolCallId)) {
      const todos = result.isError ? null : this.checklist.apply(String(readObjectRecord(call.arguments)?.query ?? ''));
      open.rows = todos ? [{ toolId: call.toolCallId, toolName: 'TodoWrite', toolInput: { todos } }] : mapCopilotToolCall(call);
      rows.push(...open.rows.map((row) => this.row(event, { kind: 'tool_use', id: `${row.toolId}:call`, ...row })));
    }

    const settled = this.settleFromOutput(event, call, result.content);
    if (settled) rows.push(...settled);
    if (this.injected.delete(call.toolCallId)) return rows;

    const shell = readCopilotBackgroundShell(result.content);
    if (shell && !result.isError && open.rows.some((row) => row.toolName === 'Bash' || row.toolName === 'PowerShell')) {
      const input = readObjectRecord(call.arguments);
      const task: CopilotTask = {
        taskId: `shell-${shell.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32)}-${event.id.slice(0, 8)}`,
        nativeId: shell, toolCallId: call.toolCallId, kind: 'shell', launchedBy: open.agentId, background: true,
        description: String(input?.description || input?.command || ''), startedAt: Date.parse(event.timestamp), status: 'running',
      };
      this.tasks.set(task.taskId, task);
      this.shells.set(shell, task);
      result.toolUseResult = { backgroundTaskId: task.taskId };
      if (this.options.live) rows.push(this.taskStatus(event, task, { event: 'started' }));
    }

    const agent = [...this.agents.values()].find((task) => task.toolCallId === call.toolCallId);
    if (agent) {
      result.toolUseResult = { agentId: agent.nativeId };
      // Starting one is acknowledged at once; its answer replaces this when it reports.
      if (agent.background && !result.isError) result.content = '';
      else agent.status = result.isError ? 'failed' : 'completed';
    }

    rows.push(...open.rows.map((row, index) => this.row(event, {
      kind: 'tool_result', id: `${row.toolId}:result`, toolId: row.toolId, toolName: row.toolName,
      content: index === 0 ? result.content : '', isError: result.isError,
      ...(result.toolUseResult && index === 0 ? { toolUseResult: result.toolUseResult } : {}),
    })));
    return rows;
  }

  /** A finished command or agent reports through whichever call read its output; that belongs on the card that launched it. */
  private settleFromOutput(event: CopilotEvent, call: CopilotToolCall, content: string): NormalizedMessage[] | null {
    const input = readObjectRecord(call.arguments);
    const raw = String(readObjectRecord(event.data.result)?.content ?? '');
    let task: CopilotTask | undefined;
    let output = content;
    let isNews = false;
    if (/^read_(?:bash|powershell)$/.test(call.toolName)) {
      task = this.shells.get(String(input?.shellId ?? ''));
      const exitCode = /<shellId: \S+ completed with exit code (-?\d+)>\s*$/.exec(raw)?.[1];
      if (!task || exitCode === undefined) return null;
      isNews = task.status === 'running';
      if (isNews) task.status = exitCode === '0' ? 'completed' : 'failed';
    } else if (/^stop_(?:bash|powershell)$/.test(call.toolName)) {
      task = this.shells.get(String(input?.shellId ?? ''));
      if (!task || event.data.success === false || task.status !== 'running') return null;
      task.status = 'stopped';
      return this.options.live ? [this.taskStatus(event, task, { event: 'notification' })] : null;
    } else if (call.toolName === 'read_agent' && this.injected.has(call.toolCallId)) {
      task = this.agents.get(String(input?.agent_id ?? ''));
      output = agentReport(raw);
    }
    if (!task) return null;
    return [
      ...(isNews && this.options.live ? [this.taskStatus(event, task, { event: 'notification' })] : []),
      this.row(event, {
        kind: 'tool_result', id: `${task.toolCallId}:result`, toolId: task.toolCallId,
        toolName: task.kind === 'agent' ? 'Task' : 'Bash', content: output, isError: task.status === 'failed',
        toolUseResult: task.kind === 'agent' ? { agentId: task.nativeId } : { backgroundTaskId: task.taskId },
        parentToolUseId: task.launchedBy ? this.agents.get(task.launchedBy)?.toolCallId ?? task.launchedBy : undefined,
      }),
    ];
  }

  private startAgent(event: CopilotEvent): NormalizedMessage[] {
    const { data, agentId } = event;
    if (!agentId) return [];
    const toolCallId = String(data.toolCallId);
    const input = readObjectRecord(this.calls.get(toolCallId)?.call.arguments);
    const task: CopilotTask = {
      taskId: agentId, nativeId: agentId, toolCallId, kind: 'agent', launchedBy: this.calls.get(toolCallId)?.agentId,
      background: data.executionMode === 'background', status: 'running', startedAt: Date.parse(event.timestamp),
      description: readOptionalString(input?.description) ?? readOptionalString(data.agentDescription) ?? '',
      name: readOptionalString(data.agentDisplayName), type: readOptionalString(data.agentName), model: readOptionalString(data.model),
    };
    this.agents.set(agentId, task);
    this.tasks.set(task.taskId, task);
    return this.options.live && task.background ? [this.taskStatus(event, task, { event: 'started' })] : [];
  }

  private taskStatus(event: CopilotEvent, task: CopilotTask, fields: { event: 'started' | 'notification'; summary?: string }): NormalizedMessage {
    return this.row({ ...event, agentId: task.launchedBy }, {
      kind: 'task_status', taskId: task.taskId, toolUseId: task.toolCallId,
      taskType: task.kind === 'agent' ? 'local_agent' : 'local_bash', description: task.description,
      status: task.status, ...fields,
    });
  }

  private readNotification(event: CopilotEvent): NormalizedMessage[] {
    const notice = readObjectRecord(event.data.kind);
    const type = String(notice?.type ?? '');
    const task = notice?.shellId !== undefined ? this.shells.get(String(notice.shellId))
      : notice?.agentId !== undefined ? this.agents.get(String(notice.agentId)) : undefined;
    const summary = String(event.data.content ?? '').replace(/<\/?system_notification>/g, '').trim();
    if (task) {
      const failed = notice?.status === 'failed' || (typeof notice?.exitCode === 'number' && notice.exitCode !== 0);
      if (task.status === 'running') task.status = failed ? 'failed' : 'completed';
      return this.options.live ? [this.taskStatus(event, task, { event: 'notification', summary })] : [];
    }
    // Files the model was told about and mail between agents are not the user's business.
    if (!summary || !/^(?:shell_|agent_|workflow_)/.test(type)) return [];
    return [this.row(event, {
      kind: 'task_notification', id: event.id, summary, status: notice?.status === 'failed' ? 'failed' : 'completed',
    })];
  }

  private readCompaction(event: CopilotEvent): NormalizedMessage {
    const { data } = event;
    const trigger = data.trigger === 'manual' ? 'manual' as const : data.trigger ? 'auto' as const : undefined;
    return this.row(event, {
      kind: 'text', role: 'assistant', id: event.id,
      content: data.success === true ? String(data.summaryContent ?? '') : '',
      isCompactSummary: true,
      compact: {
        phase: data.success === true ? 'done' : 'failed', ...(trigger ? { trigger } : {}),
        ...(typeof data.preCompactionTokens === 'number' ? { preTokens: data.preCompactionTokens } : {}),
        ...(typeof data.postCompactionTokens === 'number' ? { postTokens: data.postCompactionTokens } : {}),
        ...(data.success === true ? {} : { error: readOptionalString(data.error) ?? readOptionalString(data.outcomeReason) ?? null }),
      },
    });
  }
}

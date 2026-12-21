import {
  createNormalizedMessage,
  readObjectRecord,
} from '@/shared/utils.js';
import type {
  LLMProvider,
  NormalizedMessage,
  ProviderTokenUsage,
} from '@/shared/types.js';

import type {
  AcpDialect,
  AcpSessionConfigOption,
  AcpToolCallUpdate,
  AcpToolDiff,
} from '../dialects/acp-dialect.js';

const CANONICAL_TOOL_NAMES: Readonly<Record<string, string>> = {
  read: 'Read',
  read_file: 'Read',
  read_text_file: 'Read',
  edit: 'Edit',
  edit_file: 'Edit',
  write: 'Write',
  write_file: 'Write',
  write_text_file: 'Write',
  execute: 'Bash',
  bash: 'Bash',
  shell: 'Bash',
  run_command: 'Bash',
  terminal: 'Bash',
  search: 'Grep',
  grep: 'Grep',
  glob: 'Glob',
  find: 'Glob',
  find_files: 'Glob',
};

export function normalizeAcpToolName(rawName: string | undefined, rawKind?: string): string {
  const candidates = [rawName, rawKind].filter(
    (item): item is string => typeof item === 'string' && item.trim().length > 0,
  );
  for (const candidate of candidates) {
    const key = candidate.trim().toLowerCase();
    if (CANONICAL_TOOL_NAMES[key]) {
      return CANONICAL_TOOL_NAMES[key];
    }
  }
  return candidates[0]?.trim() || 'Tool';
}

export type AcpNormalizedUpdateOutcome = {
  /** Messages to broadcast to the Codey WebSocket writer (already replay-gated). */
  messages: NormalizedMessage[];
  /** Messages to append to persistent JSONL transcript (non-delta assistant records handled by runtime). */
  transcriptMessages: NormalizedMessage[];
  /** Assistant text delta accumulated by the turn for final transcript persistence. */
  assistantTextDelta?: string;
  /** Assistant thinking delta accumulated by the turn. */
  thinkingTextDelta?: string;
  /** Extracted token usage snapshot when `usage_update` or dialect hook reports it. */
  usage?: ProviderTokenUsage;
  /** Updated live session metadata (processed even during `session/load` replay). */
  currentModeId?: string;
  configOptions?: AcpSessionConfigOption[];
  model?: string;
  effort?: string;
};

type TrackedToolCall = {
  toolCallId: string;
  toolName: string;
  toolInput: unknown;
  diff?: AcpToolDiff;
  diffNullOldTextIsNewFile?: boolean;
};

/**
 * Stateful per-turn translator from ACP `session/update` notifications to
 * Codey `NormalizedMessage` frames.
 *
 * - Merges incremental `tool_call` / `tool_call_update` payloads by `toolCallId`.
 * - Suppresses content/tool frames while `replayingHistory === true` (during
 *   `session/load`) while still updating live mode/config/usage metadata.
 */
export class AcpMessageNormalizer {
  private readonly dialect: AcpDialect;
  private readonly provider: LLMProvider;
  private readonly sessionId: string;
  private readonly trackedTools = new Map<string, TrackedToolCall>();

  replayingHistory = false;

  constructor(dialect: AcpDialect, sessionId: string) {
    this.dialect = dialect;
    this.provider = dialect.id;
    this.sessionId = sessionId;
  }

  resetTools(): void {
    this.trackedTools.clear();
  }

  handleNotification(method: string, params: unknown, now = Date.now()): AcpNormalizedUpdateOutcome {
    // Allow dialect hook to intercept non-standard extension notifications directly.
    if (method !== 'session/update') {
      const custom = this.dialect.handleNotification?.(method, params, now);
      if (!custom) {
        return { messages: [], transcriptMessages: [] };
      }
      const messages = this.replayingHistory ? [] : (custom.messages ?? []);
      return {
        messages,
        transcriptMessages: messages,
        ...(custom.usage ? { usage: coerceTokenUsage(custom.usage) } : {}),
        ...(custom.mode ? { currentModeId: custom.mode } : {}),
        ...(custom.model ? { model: custom.model } : {}),
        ...(custom.effort ? { effort: custom.effort } : {}),
      };
    }

    const record = readObjectRecord(params);
    const update = readObjectRecord(record?.update);
    if (!update) {
      return { messages: [], transcriptMessages: [] };
    }

    const sessionUpdate = typeof update.sessionUpdate === 'string'
      ? update.sessionUpdate
      : typeof update.type === 'string'
        ? update.type
        : '';

    switch (sessionUpdate) {
      case 'agent_message_chunk': {
        if (this.replayingHistory) {
          return { messages: [], transcriptMessages: [] };
        }
        const text = extractChunkText(update);
        if (!text) {
          return { messages: [], transcriptMessages: [] };
        }
        const msg = createNormalizedMessage({
          kind: 'stream_delta',
          provider: this.provider,
          sessionId: this.sessionId,
          role: 'assistant',
          content: text,
          text,
        });
        return {
          messages: [msg],
          transcriptMessages: [],
          assistantTextDelta: text,
        };
      }

      case 'agent_thought_chunk': {
        if (this.replayingHistory) {
          return { messages: [], transcriptMessages: [] };
        }
        const text = extractChunkText(update);
        if (!text) {
          return { messages: [], transcriptMessages: [] };
        }
        const msg = createNormalizedMessage({
          kind: 'thinking',
          provider: this.provider,
          sessionId: this.sessionId,
          role: 'assistant',
          content: text,
        });
        return {
          messages: [msg],
          transcriptMessages: [],
          thinkingTextDelta: text,
        };
      }

      case 'tool_call':
      case 'tool_call_update': {
        if (this.replayingHistory) {
          return { messages: [], transcriptMessages: [] };
        }
        return this.handleToolUpdate(sessionUpdate, update);
      }

      case 'usage_update': {
        const usage = extractUsageFromRecord(update);
        return {
          messages: [],
          transcriptMessages: [],
          ...(usage ? { usage } : {}),
        };
      }

      case 'plan':
      case 'plan_update': {
        if (this.replayingHistory) {
          return { messages: [], transcriptMessages: [] };
        }
        const summary = formatPlanSummary(update);
        if (!summary) {
          return { messages: [], transcriptMessages: [] };
        }
        const msg = createNormalizedMessage({
          kind: 'status',
          provider: this.provider,
          sessionId: this.sessionId,
          status: 'plan',
          summary,
          content: summary,
        });
        return { messages: [msg], transcriptMessages: [] };
      }

      case 'current_mode_update': {
        const currentModeId = typeof update.currentModeId === 'string'
          ? update.currentModeId
          : typeof update.modeId === 'string'
            ? update.modeId
            : undefined;
        return {
          messages: [],
          transcriptMessages: [],
          ...(currentModeId ? { currentModeId } : {}),
        };
      }

      case 'config_option_update': {
        const configOptions = Array.isArray(update.configOptions)
          ? (update.configOptions as AcpSessionConfigOption[])
          : undefined;
        return {
          messages: [],
          transcriptMessages: [],
          ...(configOptions ? { configOptions } : {}),
        };
      }

      case 'session_info_update': {
        const custom = this.dialect.handleNotification?.(method, params, now);
        const messages = this.replayingHistory ? [] : (custom?.messages ?? []);
        const usage = custom?.usage ? coerceTokenUsage(custom.usage) : undefined;
        return {
          messages,
          transcriptMessages: messages,
          ...(usage ? { usage } : {}),
          ...(custom?.mode ? { currentModeId: custom.mode } : {}),
          ...(custom?.model ? { model: custom.model } : {}),
          ...(custom?.effort ? { effort: custom.effort } : {}),
        };
      }

      case 'user_message_chunk':
        // Codey frontend and chat runner already echo the user message.
        return { messages: [], transcriptMessages: [] };

      default: {
        const custom = this.dialect.handleNotification?.(method, params, now);
        if (!custom) {
          return { messages: [], transcriptMessages: [] };
        }
        const messages = this.replayingHistory ? [] : (custom.messages ?? []);
        return {
          messages,
          transcriptMessages: messages,
          ...(custom.usage ? { usage: coerceTokenUsage(custom.usage) } : {}),
          ...(custom.mode ? { currentModeId: custom.mode } : {}),
          ...(custom.model ? { model: custom.model } : {}),
          ...(custom.effort ? { effort: custom.effort } : {}),
        };
      }
    }
  }

  private handleToolUpdate(
    kind: 'tool_call' | 'tool_call_update',
    raw: Record<string, unknown>,
  ): AcpNormalizedUpdateOutcome {
    const toolCallId = typeof raw.toolCallId === 'string' && raw.toolCallId
      ? raw.toolCallId
      : `acp_tool_${Date.now()}`;

    const initialUpdate: AcpToolCallUpdate = {
      ...raw,
      sessionUpdate: kind,
      toolCallId,
    };

    const normalized = this.dialect.normalizeToolUpdate
      ? this.dialect.normalizeToolUpdate(initialUpdate)
      : initialUpdate;

    const existing = this.trackedTools.get(toolCallId);
    const toolName = existing?.toolName
      ?? normalizeAcpToolName(
        typeof normalized.title === 'string' ? normalized.title : undefined,
        typeof normalized.kind === 'string' ? normalized.kind : undefined,
      );

    const mergedInput = normalized.rawInput !== undefined
      ? normalized.rawInput
      : existing?.toolInput ?? (normalized.title ? { title: normalized.title } : {});

    const diff = extractDiffFromToolUpdate(normalized) ?? existing?.diff;
    const diffNullOldTextIsNewFile = normalized.diffNullOldTextIsNewFile ?? existing?.diffNullOldTextIsNewFile;

    const tracked: TrackedToolCall = {
      toolCallId,
      toolName,
      toolInput: mergedInput,
      diff,
      diffNullOldTextIsNewFile,
    };
    this.trackedTools.set(toolCallId, tracked);

    const status = typeof normalized.status === 'string' ? normalized.status.toLowerCase() : '';
    const isTerminalStatus = status === 'completed' || status === 'failed';

    if (kind === 'tool_call' && !isTerminalStatus) {
      const msg = createNormalizedMessage({
        kind: 'tool_use',
        provider: this.provider,
        sessionId: this.sessionId,
        role: 'assistant',
        toolId: toolCallId,
        toolName,
        toolInput: mergedInput,
      });
      return { messages: [msg], transcriptMessages: [msg] };
    }

    if (isTerminalStatus) {
      const isError = status === 'failed';
      const content = extractToolResultText(normalized);
      const toolUseResult = buildStructuredToolUseResult(tracked, normalized);

      const messages: NormalizedMessage[] = [];
      // If tool_call was never emitted (direct completed tool_call), emit tool_use first.
      if (!existing && kind === 'tool_call') {
        messages.push(
          createNormalizedMessage({
            kind: 'tool_use',
            provider: this.provider,
            sessionId: this.sessionId,
            role: 'assistant',
            toolId: toolCallId,
            toolName,
            toolInput: mergedInput,
          }),
        );
      }

      const resultMsg = createNormalizedMessage({
        kind: 'tool_result',
        provider: this.provider,
        sessionId: this.sessionId,
        role: 'assistant',
        toolId: toolCallId,
        toolName,
        toolResult: {
          content,
          isError,
          ...(toolUseResult !== undefined ? { toolUseResult } : {}),
        },
        ...(toolUseResult !== undefined ? { toolUseResult } : {}),
        isError,
      });
      messages.push(resultMsg);

      this.trackedTools.delete(toolCallId);
      return { messages, transcriptMessages: messages };
    }

    // In-progress tool_call_update with updated arguments.
    if (normalized.rawInput !== undefined) {
      const msg = createNormalizedMessage({
        kind: 'tool_use',
        provider: this.provider,
        sessionId: this.sessionId,
        role: 'assistant',
        toolId: toolCallId,
        toolName,
        toolInput: mergedInput,
      });
      return { messages: [msg], transcriptMessages: [] };
    }

    return { messages: [], transcriptMessages: [] };
  }
}

export function extractUsageFromRecord(record: Record<string, unknown> | null | undefined): ProviderTokenUsage | undefined {
  if (!record) {
    return undefined;
  }

  const inputTokens = toNonNegativeInt(record.inputTokens ?? record.input_tokens ?? record.promptTokens);
  const outputTokens = toNonNegativeInt(record.outputTokens ?? record.output_tokens ?? record.completionTokens);
  const cacheReadTokens = toOptionalNonNegativeInt(
    record.cachedReadTokens ?? record.cacheReadTokens ?? record.cache_read_tokens,
  );
  const cacheCreationTokens = toOptionalNonNegativeInt(
    record.cachedWriteTokens ?? record.cacheCreationTokens ?? record.cache_creation_tokens,
  );
  const total = toOptionalNonNegativeInt(record.size ?? record.total ?? record.contextWindow);
  const explicitUsed = toOptionalNonNegativeInt(record.used ?? record.totalTokens);
  const used = explicitUsed ?? (inputTokens + outputTokens + (cacheReadTokens ?? 0));

  if (used === 0 && inputTokens === 0 && outputTokens === 0 && total === undefined) {
    return undefined;
  }

  return {
    used,
    ...(total !== undefined ? { total, contextUsageAvailable: true } : {}),
    inputTokens,
    outputTokens,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
    breakdown: {
      input: inputTokens,
      output: outputTokens,
    },
  };
}

function coerceTokenUsage(partial: Partial<ProviderTokenUsage>): ProviderTokenUsage {
  const inputTokens = toNonNegativeInt(partial.inputTokens);
  const outputTokens = toNonNegativeInt(partial.outputTokens);
  const used = toNonNegativeInt(partial.used ?? (inputTokens + outputTokens));
  return {
    ...partial,
    used,
    inputTokens,
    outputTokens,
    breakdown: partial.breakdown ?? { input: inputTokens, output: outputTokens },
  };
}

function extractChunkText(update: Record<string, unknown>): string {
  const content = update.content;
  if (typeof content === 'string') {
    return content;
  }
  const contentRec = readObjectRecord(content);
  if (contentRec && (contentRec.type === 'text' || contentRec.type === undefined) && typeof contentRec.text === 'string') {
    return contentRec.text;
  }
  if (typeof update.text === 'string') {
    return update.text;
  }
  return '';
}

function extractDiffFromToolUpdate(update: AcpToolCallUpdate): AcpToolDiff | undefined {
  if (update.diff && typeof update.diff === 'object') {
    return update.diff;
  }
  if (Array.isArray(update.content)) {
    for (const block of update.content) {
      if (block?.type === 'diff') {
        return {
          path: typeof block.path === 'string' ? block.path : undefined,
          oldText: typeof block.oldText === 'string' || block.oldText === null ? block.oldText : undefined,
          newText: typeof block.newText === 'string' ? block.newText : undefined,
        };
      }
    }
  }
  return undefined;
}

function extractToolResultText(update: AcpToolCallUpdate): string {
  const parts: string[] = [];

  if (Array.isArray(update.content)) {
    for (const block of update.content) {
      if (!block || typeof block !== 'object') {
        continue;
      }
      if (block.type === 'content' && block.content && typeof block.content === 'object') {
        const inner = block.content as Record<string, unknown>;
        if (typeof inner.text === 'string' && inner.text) {
          parts.push(inner.text);
        }
      } else if (block.type === 'text' && typeof block.text === 'string' && block.text) {
        parts.push(block.text);
      } else if (block.type === 'diff') {
        const filePath = typeof block.path === 'string' ? block.path : 'file';
        parts.push(`Updated ${filePath}`);
      }
    }
  }

  if (parts.length > 0) {
    return parts.join('\n');
  }

  if (typeof update.rawOutput === 'string') {
    return update.rawOutput;
  }
  if (update.rawOutput && typeof update.rawOutput === 'object') {
    const raw = update.rawOutput as Record<string, unknown>;
    if (typeof raw.stdout === 'string') {
      const stderr = typeof raw.stderr === 'string' && raw.stderr ? `\n${raw.stderr}` : '';
      return `${raw.stdout}${stderr}`.trim();
    }
    if (typeof raw.output === 'string') {
      return raw.output;
    }
    try {
      return JSON.stringify(raw);
    } catch {
      return '';
    }
  }

  return '';
}

function buildStructuredToolUseResult(
  tracked: TrackedToolCall,
  update: AcpToolCallUpdate,
): Record<string, unknown> | undefined {
  const diff = tracked.diff;
  if (diff && (diff.path || diff.newText !== undefined || diff.oldText !== undefined)) {
    const filePath = diff.path
      ?? (Array.isArray(update.locations) && typeof update.locations[0]?.path === 'string'
        ? update.locations[0].path
        : undefined);
    return {
      ...(filePath ? { filePath } : {}),
      oldString: diff.oldText ?? '',
      newString: diff.newText ?? '',
      ...(diff.oldText === null && tracked.diffNullOldTextIsNewFile ? { isNewFile: true } : {}),
    };
  }
  return undefined;
}

function formatPlanSummary(update: Record<string, unknown>): string {
  const entries = Array.isArray(update.entries)
    ? update.entries
    : Array.isArray(update.steps)
      ? update.steps
      : [];
  if (entries.length === 0) {
    return typeof update.summary === 'string' ? update.summary : '';
  }
  return entries
    .map((entry) => {
      const rec = readObjectRecord(entry);
      if (!rec) {
        return '';
      }
      const content = typeof rec.content === 'string'
        ? rec.content
        : typeof rec.title === 'string'
          ? rec.title
          : '';
      const status = typeof rec.status === 'string' ? `[${rec.status}] ` : '';
      return content ? `${status}${content}` : '';
    })
    .filter(Boolean)
    .join('\n');
}

function toNonNegativeInt(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

function toOptionalNonNegativeInt(value: unknown): number | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
}

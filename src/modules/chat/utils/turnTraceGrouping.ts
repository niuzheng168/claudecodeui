import { MCP_ELICITATION_TOOL_NAME } from '@/shared/constants';
import type { ChatMessage, DiffLine, DiffStats } from '@/shared/types';
import { getToolConfig } from '@/modules/chat/tools/configs/toolConfigs';
import { calculateDiff, parseToolPayload, summarizeDiff } from '@/modules/chat/utils/messageTransforms';

export type TraceStepKind = 'edit' | 'command' | 'read' | 'thought' | 'other';

export type ChangedFileSummary = {
  path: string;
  displayPath: string;
  editCount: number;
  added: number;
  removed: number;
  lastMessage: ChatMessage;
  diffInfo?: {
    old_string?: string;
    new_string?: string;
  };
};

export type TraceStepSummary = {
  message: ChatMessage;
  kind: TraceStepKind;
  toolName: string;
  target: string;
  secondary?: string;
  filePath?: string;
  diffStats?: DiffStats | null;
  diffInfo?: {
    old_string?: string;
    new_string?: string;
  };
  isError: boolean;
  isNarration?: boolean;
};

export type TurnTraceCounts = {
  total: number;
  edit: number;
  command: number;
  read: number;
  thought: number;
  other: number;
  error: number;
};

export type TurnTraceItem = {
  _isTurnTrace: true;
  messages: ChatMessage[];
  steps: TraceStepSummary[];
  counts: TurnTraceCounts;
  changedFiles: ChangedFileSummary[];
  timestamp?: string;
  hasError: boolean;
  isLive: boolean;
  liveLabel?: string;
};

export type TurnTraceListItem = ChatMessage | TurnTraceItem;

export type GroupTurnTracesOptions = {
  showThinking?: boolean;
  isProcessing?: boolean;
  createDiff?: (oldStr: string, newStr: string) => DiffLine[];
  workspacePath?: string | null;
};

const NEVER_FOLD_TOOL_NAMES = new Set([
  'Workflow',
  'AskUserQuestion',
  'ExitPlanMode',
  'exit_plan_mode',
  MCP_ELICITATION_TOOL_NAME,
]);

const EDIT_TOOL_NAMES = new Set([
  'Edit',
  'Write',
  'ApplyPatch',
  'MultiEdit',
  'NotebookEdit',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
  'edit_file',
]);

const COMMAND_TOOL_NAMES = new Set([
  'Bash',
  'PowerShell',
  'run_command',
  'command_status',
  'send_command_input',
  'exec',
]);

const READ_TOOL_NAMES = new Set([
  'Read',
  'Grep',
  'Glob',
  'LS',
  'WebSearch',
  'WebFetch',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'grep_search',
  'find_by_name',
  'list_dir',
  'read_url_content',
  'search_web',
  'read_resource',
  'list_resources',
]);

type CachedTraceEntry = {
  messages: ChatMessage[];
  showThinking: boolean;
  isLive: boolean;
  workspacePath: string;
  trace: TurnTraceItem;
};

const turnTraceCache = new WeakMap<ChatMessage, CachedTraceEntry>();

export function isTurnTraceItem(item: TurnTraceListItem): item is TurnTraceItem {
  return '_isTurnTrace' in item && (item as TurnTraceItem)._isTurnTrace === true;
}

function isSameMessages(a: ChatMessage[], b: ChatMessage[]): boolean {
  return a.length === b.length && a.every((msg, idx) => msg === b[idx]);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function firstString(record: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return '';
}

function normalizePathSlashes(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/\/+$/, '');
}

export function shortenFilePath(rawPath: string, workspacePath?: string | null): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  const normalized = normalizePathSlashes(trimmed);

  if (workspacePath) {
    const normWs = normalizePathSlashes(workspacePath);
    if (normWs && normalized.startsWith(`${normWs}/`)) {
      return normalized.slice(normWs.length + 1);
    }
  }

  const segments = normalized.split('/').filter(Boolean);
  if (segments.length <= 3) {
    return normalized;
  }

  // Keep the most recognizable trailing path (e.g. src/modules/chat/file.ts)
  const anchorIdx = segments.findIndex((seg) =>
    seg === 'src' || seg === 'public' || seg === 'test' || seg === 'tests' || seg === 'scripts' || seg === 'web' || seg === 'demo' || seg === 'docs',
  );
  if (anchorIdx >= 0 && segments.length - anchorIdx <= 4) {
    return segments.slice(anchorIdx).join('/');
  }
  return segments.slice(-3).join('/');
}

export function shortenCommandLine(rawCommand: string): string {
  const single = rawCommand.replace(/\s+/g, ' ').trim();
  if (!single) return '';
  // Strip noisy `cd <long-worktree-path> && ` prefix used in many Claude/Antigravity shells
  const stripped = single.replace(/^cd\s+(?:"[^"]+"|'[^']+'|\S+)\s*&&\s*/i, '');
  const clean = stripped || single;
  return clean.length > 92 ? `${clean.slice(0, 92)}…` : clean;
}

function classifyToolKind(toolName: string): TraceStepKind {
  if (EDIT_TOOL_NAMES.has(toolName)) return 'edit';
  if (COMMAND_TOOL_NAMES.has(toolName)) return 'command';
  if (READ_TOOL_NAMES.has(toolName)) return 'read';
  return 'other';
}

function extractEditDiff(
  toolName: string,
  input: Record<string, unknown>,
  createDiff: (oldStr: string, newStr: string) => DiffLine[],
): { stats: DiffStats | null; diffInfo?: { old_string?: string; new_string?: string } } {
  // Standard Claude / Codex Edit, ApplyPatch
  if (typeof input.old_string === 'string' && typeof input.new_string === 'string') {
    return {
      stats: summarizeDiff(createDiff(input.old_string, input.new_string)),
      diffInfo: { old_string: input.old_string, new_string: input.new_string },
    };
  }
  // Claude Write
  if (toolName === 'Write' && typeof input.content === 'string') {
    return {
      stats: summarizeDiff(createDiff('', input.content)),
      diffInfo: { old_string: '', new_string: input.content },
    };
  }
  // Antigravity replace_file_content
  if (typeof input.TargetContent === 'string' && typeof input.ReplacementContent === 'string') {
    return {
      stats: summarizeDiff(createDiff(input.TargetContent, input.ReplacementContent)),
      diffInfo: { old_string: input.TargetContent, new_string: input.ReplacementContent },
    };
  }
  // Antigravity write_to_file
  if (toolName === 'write_to_file' && typeof input.CodeContent === 'string') {
    return {
      stats: summarizeDiff(createDiff('', input.CodeContent)),
      diffInfo: { old_string: '', new_string: input.CodeContent },
    };
  }
  // Antigravity multi_replace_file_content
  if (Array.isArray(input.ReplacementChunks) && input.ReplacementChunks.length > 0) {
    let added = 0;
    let removed = 0;
    let counted = 0;
    let firstOld: string | undefined;
    let firstNew: string | undefined;
    for (const chunk of input.ReplacementChunks) {
      const rec = asRecord(chunk);
      if (typeof rec.TargetContent === 'string' && typeof rec.ReplacementContent === 'string') {
        if (firstOld === undefined) {
          firstOld = rec.TargetContent;
          firstNew = rec.ReplacementContent;
        }
        const s = summarizeDiff(createDiff(rec.TargetContent, rec.ReplacementContent));
        added += s.added;
        removed += s.removed;
        counted += 1;
      }
    }
    if (counted > 0) {
      return {
        stats: { added, removed },
        diffInfo: firstOld !== undefined ? { old_string: firstOld, new_string: firstNew } : undefined,
      };
    }
  }
  // Claude MultiEdit
  if (Array.isArray(input.edits) && input.edits.length > 0) {
    let added = 0;
    let removed = 0;
    let counted = 0;
    let firstOld: string | undefined;
    let firstNew: string | undefined;
    for (const edit of input.edits) {
      const rec = asRecord(edit);
      if (typeof rec.old_string === 'string' && typeof rec.new_string === 'string') {
        if (firstOld === undefined) {
          firstOld = rec.old_string;
          firstNew = rec.new_string;
        }
        const s = summarizeDiff(createDiff(rec.old_string, rec.new_string));
        added += s.added;
        removed += s.removed;
        counted += 1;
      }
    }
    if (counted > 0) {
      return {
        stats: { added, removed },
        diffInfo: firstOld !== undefined ? { old_string: firstOld, new_string: firstNew } : undefined,
      };
    }
  }

  return { stats: null };
}

function summarizeStep(
  message: ChatMessage,
  createDiff: (oldStr: string, newStr: string) => DiffLine[],
  workspacePath?: string | null,
): TraceStepSummary {
  if (message.isThinking) {
    const raw = String(message.content || '').replace(/\s+/g, ' ').trim();
    const snippet = raw.length > 88 ? `${raw.slice(0, 88)}…` : raw;
    return {
      message,
      kind: 'thought',
      toolName: 'Thought',
      target: snippet || 'Reasoning',
      isError: false,
    };
  }

  if (!message.isToolUse) {
    const raw = String(message.content || '').replace(/\s+/g, ' ').trim();
    return {
      message,
      kind: 'other',
      toolName: 'Note',
      target: raw.length > 96 ? `${raw.slice(0, 96)}…` : raw,
      isError: false,
      isNarration: true,
    };
  }

  const toolName = message.toolName || 'Tool';
  const kind = classifyToolKind(toolName);
  const parsed = parseToolPayload(message.toolInput);
  const record = asRecord(parsed);
  const isError = Boolean(message.toolResult?.isError);

  if (kind === 'edit') {
    const filePath = firstString(record, ['file_path', 'TargetFile', 'AbsolutePath', 'path', 'filePath', 'FilePath']);
    const displayPath = filePath ? shortenFilePath(filePath, workspacePath) : toolName;
    const { stats, diffInfo } = extractEditDiff(toolName, record, createDiff);
    const secondary = firstString(record, ['Description', 'Instruction', 'description']);
    return {
      message,
      kind: 'edit',
      toolName,
      target: displayPath,
      secondary: secondary ? (secondary.length > 68 ? `${secondary.slice(0, 68)}…` : secondary) : undefined,
      filePath: filePath || undefined,
      diffStats: stats,
      diffInfo,
      isError,
    };
  }

  if (kind === 'command') {
    const cmd = firstString(record, ['command', 'CommandLine', 'cmd', 'input']);
    const desc = firstString(record, ['description', 'Description']);
    return {
      message,
      kind: 'command',
      toolName,
      target: cmd ? shortenCommandLine(cmd) : (desc || toolName),
      secondary: cmd && desc ? (desc.length > 64 ? `${desc.slice(0, 64)}…` : desc) : undefined,
      isError,
    };
  }

  if (kind === 'read') {
    const filePath = firstString(record, ['file_path', 'AbsolutePath', 'DirectoryPath', 'SearchPath', 'path', 'filePath', 'FilePath']);
    const query = firstString(record, ['pattern', 'Query', 'query', 'Pattern', 'Url', 'url', 'Uri']);
    const startLine = typeof record.StartLine === 'number' ? record.StartLine : typeof record.offset === 'number' ? record.offset : undefined;
    const endLine = typeof record.EndLine === 'number' ? record.EndLine : undefined;
    const lineRange = startLine !== undefined && endLine !== undefined
      ? `L${startLine}–${endLine}`
      : startLine !== undefined
        ? `L${startLine}`
        : undefined;

    if (query && filePath) {
      return {
        message,
        kind: 'read',
        toolName,
        target: `${query} · ${shortenFilePath(filePath, workspacePath)}`,
        filePath,
        isError,
      };
    }
    if (filePath) {
      const short = shortenFilePath(filePath, workspacePath);
      return {
        message,
        kind: 'read',
        toolName,
        target: lineRange ? `${short} (${lineRange})` : short,
        filePath,
        isError,
      };
    }
    if (query) {
      return {
        message,
        kind: 'read',
        toolName,
        target: query.length > 90 ? `${query.slice(0, 90)}…` : query,
        isError,
      };
    }
  }

  // Fallback for other tools (MCP, Task, TodoWrite, swarm, etc.)
  const config = getToolConfig(toolName).input;
  const rawTitle = typeof config.title === 'function' ? config.title(parsed ?? {}) : config.title;
  const rawValue = config.getValue?.(parsed ?? {});
  const descriptive = firstString(record, ['description', 'Description', 'subject', 'query', 'Query', 'name', 'url', 'Url', 'text', 'brief']);
  const target = String(rawValue || rawTitle || descriptive || message.displayText || toolName).replace(/\s+/g, ' ').trim();

  return {
    message,
    kind: 'other',
    toolName,
    target: target.length > 90 ? `${target.slice(0, 90)}…` : target,
    isError,
  };
}

function isFoldableToolMessage(message: ChatMessage): boolean {
  if (!message.isToolUse || !message.toolName) return false;
  if (message.isSubagentContainer) return false;
  if (NEVER_FOLD_TOOL_NAMES.has(message.toolName)) return false;
  const config = getToolConfig(message.toolName);
  if (config.input.type === 'plan') return false;
  return true;
}

function isFoldableWorkMessage(message: ChatMessage): boolean {
  if (message.type === 'user' || message.type === 'error') return false;
  if (message.sideQuestion || message.contextCleared || message.compact || message.isCompactSummary || message.isTaskNotification) {
    return false;
  }
  if (message.isThinking) return true;
  return isFoldableToolMessage(message);
}

/**
 * Short transitional remarks like "Now the edits. Library first:" that sit
 * strictly between two intermediate tool calls. Never folds final replies,
 * streaming text, multi-paragraph prose, or anything containing code blocks.
 */
function isTransitionalNarration(message: ChatMessage): boolean {
  if (message.type !== 'assistant') return false;
  if (message.isToolUse || message.isThinking || message.isStreaming) return false;
  if (message.sideQuestion || message.contextCleared || message.compact || message.isCompactSummary || message.isTaskNotification) {
    return false;
  }
  if (message.images?.length || message.files?.length || message.memoryCitations?.length) return false;

  const text = String(message.content || '').trim();
  if (!text || text.length > 220) return false;
  if (text.includes('```') || text.includes('\n|') || /^#{1,6}\s/m.test(text)) return false;

  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  return lines.length <= 2;
}

function buildTurnTrace(
  run: ChatMessage[],
  showThinking: boolean,
  isLive: boolean,
  createDiff: (oldStr: string, newStr: string) => DiffLine[],
  workspacePath: string,
): TurnTraceItem {
  const first = run[0];
  const cached = turnTraceCache.get(first);
  if (
    cached &&
    cached.showThinking === showThinking &&
    cached.isLive === isLive &&
    cached.workspacePath === workspacePath &&
    isSameMessages(cached.messages, run)
  ) {
    return cached.trace;
  }

  const steps: TraceStepSummary[] = [];
  const counts: TurnTraceCounts = {
    total: 0,
    edit: 0,
    command: 0,
    read: 0,
    thought: 0,
    other: 0,
    error: 0,
  };
  const changedMap = new Map<string, ChangedFileSummary>();

  for (const msg of run) {
    // When showThinking is false, hidden thinking rows still bridge runs cleanly
    // without inflating visible step counts.
    if (msg.isThinking && !showThinking) {
      continue;
    }

    const step = summarizeStep(msg, createDiff, workspacePath || null);
    steps.push(step);

    if (!step.isNarration) {
      counts.total += 1;
      counts[step.kind] += 1;
      if (step.isError) counts.error += 1;
    }

    if (step.kind === 'edit' && step.filePath) {
      const existing = changedMap.get(step.filePath);
      const added = step.diffStats?.added ?? 0;
      const removed = step.diffStats?.removed ?? 0;
      if (existing) {
        existing.editCount += 1;
        existing.added += added;
        existing.removed += removed;
        existing.lastMessage = msg;
        if (step.diffInfo) existing.diffInfo = step.diffInfo;
      } else {
        changedMap.set(step.filePath, {
          path: step.filePath,
          displayPath: step.target,
          editCount: 1,
          added,
          removed,
          lastMessage: msg,
          diffInfo: step.diffInfo,
        });
      }
    }
  }

  const lastStep = steps.length > 0 ? steps[steps.length - 1] : undefined;
  const normalizedTimestamp =
    first.timestamp instanceof Date
      ? first.timestamp.toISOString()
      : first.timestamp !== undefined && first.timestamp !== null
        ? String(first.timestamp)
        : undefined;

  const trace: TurnTraceItem = {
    _isTurnTrace: true,
    messages: run,
    steps,
    counts,
    changedFiles: Array.from(changedMap.values()),
    timestamp: normalizedTimestamp,
    hasError: counts.error > 0,
    isLive,
    liveLabel: isLive && lastStep ? `${lastStep.toolName} · ${lastStep.target}` : undefined,
  };

  turnTraceCache.set(first, {
    messages: run,
    showThinking,
    isLive,
    workspacePath,
    trace,
  });

  return trace;
}

/**
 * Groups intermediate tool calls, thinking blocks, and bridged micro-narration
 * inside an assistant turn into a single calm, expandable TurnTraceItem.
 *
 * Used strictly in opt-in New UI mode; Classic UI continues using
 * `groupConsecutiveTools` unchanged.
 */
export function groupMessagesIntoTurnTraces(
  messages: ChatMessage[],
  options: GroupTurnTracesOptions = {},
): TurnTraceListItem[] {
  const showThinking = options.showThinking ?? true;
  const isProcessing = options.isProcessing ?? false;
  const createDiff = options.createDiff ?? calculateDiff;
  const workspacePath = options.workspacePath || '';

  const result: TurnTraceListItem[] = [];
  let index = 0;

  while (index < messages.length) {
    const current = messages[index];

    // Hidden thinking row when showThinking is off: pass through so MessageComponent returns null
    if (current.isThinking && !showThinking) {
      result.push(current);
      index += 1;
      continue;
    }

    if (!isFoldableWorkMessage(current)) {
      result.push(current);
      index += 1;
      continue;
    }

    const run: ChatMessage[] = [current];
    let nextIndex = index + 1;

    while (nextIndex < messages.length) {
      const candidate = messages[nextIndex];

      if (isFoldableWorkMessage(candidate)) {
        run.push(candidate);
        nextIndex += 1;
        continue;
      }

      // Only absorb short transitional narration if more foldable work follows it
      if (isTransitionalNarration(candidate)) {
        let lookahead = nextIndex + 1;
        while (lookahead < messages.length && isTransitionalNarration(messages[lookahead])) {
          lookahead += 1;
        }
        if (lookahead < messages.length && isFoldableWorkMessage(messages[lookahead])) {
          run.push(candidate);
          nextIndex += 1;
          continue;
        }
      }

      break;
    }

    const isTailRun = nextIndex === messages.length;
    const isLive = isProcessing && isTailRun;
    const trace = buildTurnTrace(run, showThinking, isLive, createDiff, workspacePath);

    // If every message in the run was hidden thinking (counts.total === 0), skip emitting an empty trace
    if (trace.steps.length === 0) {
      result.push(...run);
    } else {
      result.push(trace);
    }

    index = nextIndex;
  }

  return result;
}

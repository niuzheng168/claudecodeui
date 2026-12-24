import path from 'node:path';

import { parseApplyPatch, readObjectRecord, readOptionalString } from '@/shared/index.js';
import type { AnyRecord } from '@/shared/index.js';

/** One call as Copilot's `tool.execution_start` records it. */
export type CopilotToolCall = {
  toolCallId: string;
  toolName: string;
  arguments: unknown;
  mcpServerName?: string;
  mcpToolName?: string;
};

/** A call under the name and input shape the chat's tool cards already draw. */
export type CopilotToolRow = { toolId: string; toolName: string; toolInput: unknown };

export type CopilotToolResult = { content: string; isError: boolean; toolUseResult?: AnyRecord };

/** Bookkeeping between the model and the runtime; their outcome is shown as prose or not at all. */
const HIDDEN_TOOLS = new Set(['report_intent', 'task_complete']);

const SHELL_TOOLS = new Set(['bash', 'powershell', 'local_shell']);
const SEARCH_TOOLS = new Set(['grep', 'rg', 'glob']);

/** Copilot ends every shell result with this line; the exit code is reported beside it. */
const SHELL_TRAILER = /\n?<shellId: \S+ (?:completed with exit code -?\d+|[^>]*)>\s*$/;
/** A command left running: started in the background, moved there by a new message, or slower than the call would wait. */
const BACKGROUND_SHELL = /<command (?:started in [a-z ]*background )?with shellId: ([^\s>]+?)(?:>| (?:moved to background|is still running)\b)/;

const text = (value: unknown): string => typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value);

const firstPath = (value: unknown): string | undefined => (
  Array.isArray(value) ? value.filter((entry) => typeof entry === 'string').join(', ') || undefined : readOptionalString(value)
);

/** `view_range: [first, last]` as the offset and limit of the Read card; -1 reads to the end. */
function readRange(value: unknown): AnyRecord {
  if (!Array.isArray(value) || typeof value[0] !== 'number') return {};
  const [first, last] = value;
  return { offset: first, ...(typeof last === 'number' && last >= first ? { limit: last - first + 1 } : {}) };
}

function patchRows(call: CopilotToolCall): CopilotToolRow[] {
  const input = readObjectRecord(call.arguments);
  const patch = typeof call.arguments === 'string' ? call.arguments : text(input?.input ?? input?.patch);
  const changes = parseApplyPatch(patch);
  if (!changes.length) return [{ toolId: call.toolCallId, toolName: 'ApplyPatch', toolInput: { patch } }];
  return changes.map((change, index) => ({
    // One card per file; the first keeps the call's own ID, which is what results and permissions name.
    toolId: index === 0 ? call.toolCallId : `${call.toolCallId}#${index}`,
    ...(change.changeType === 'add'
      ? { toolName: 'Write', toolInput: { file_path: change.filePath, content: change.newText } }
      : { toolName: 'Edit', toolInput: { file_path: change.filePath, old_string: change.oldText, new_string: change.newText } }),
  }));
}

/** The combined view/create/replace tool some models are given instead of separate ones. */
function editorTool(input: AnyRecord): { toolName: string; toolInput: unknown } {
  switch (input.command) {
    case 'view':
      return { toolName: 'Read', toolInput: { file_path: input.path, ...readRange(input.view_range) } };
    case 'create':
      return { toolName: 'Write', toolInput: { file_path: input.path, content: input.file_text } };
    default:
      return {
        toolName: 'Edit',
        toolInput: { file_path: input.path, old_string: input.old_str ?? '', new_string: input.new_str ?? input.insert_text ?? '' },
      };
  }
}

/**
 * Renames a Copilot call onto the canonical tools, so one renderer serves
 * every harness and pull requests are found in it alike. GPT models are given
 * `apply_patch` and `rg`, the others `edit`, `create` and `grep`. The live
 * turn, history and permission prompts all go through here. Hidden calls give
 * no row. The event reader draws checklist (`sql`) and plan calls itself,
 * because those depend on what came before them.
 */
export function mapCopilotToolCall(call: CopilotToolCall): CopilotToolRow[] {
  const { toolCallId: toolId, toolName } = call;
  if (HIDDEN_TOOLS.has(toolName)) return [];
  const input = readObjectRecord(call.arguments) ?? {};
  const row = (name: string, toolInput: unknown): CopilotToolRow[] => [{ toolId, toolName: name, toolInput }];

  if (call.mcpServerName) return row(`mcp__${call.mcpServerName}__${call.mcpToolName ?? toolName}`, call.arguments ?? {});
  if (SHELL_TOOLS.has(toolName)) {
    return row(toolName === 'powershell' ? 'PowerShell' : 'Bash', {
      command: text(input.command),
      ...(input.description ? { description: input.description } : {}),
      ...(input.mode === 'async' || input.detach === true ? { run_in_background: true } : {}),
    });
  }
  switch (toolName) {
    case 'read_bash': case 'read_powershell':
      return row('BashOutput', { id: input.shellId });
    case 'write_bash': case 'write_powershell':
      return row('BashInput', { id: input.shellId, text: text(input.input) });
    case 'stop_bash': case 'stop_powershell':
      return row('KillShell', { id: input.shellId });
    case 'view': case 'read_file':
      return row('Read', { file_path: input.path, ...readRange(input.view_range) });
    case 'create': case 'write_file':
      return row('Write', { file_path: input.path, content: input.file_text ?? input.content });
    case 'edit': case 'edit_file':
      return row('Edit', { file_path: input.path, old_string: input.old_str, new_string: input.new_str });
    case 'str_replace_editor': {
      const editor = editorTool(input);
      return row(editor.toolName, editor.toolInput);
    }
    case 'apply_patch':
      return patchRows(call);
    case 'grep': case 'rg':
      return row('Grep', { pattern: input.pattern, path: firstPath(input.paths ?? input.path), glob: input.glob });
    case 'glob':
      return row('Glob', { pattern: input.pattern, path: firstPath(input.paths ?? input.path) });
    case 'web_fetch':
      return row('WebFetch', { url: input.url });
    case 'web_search':
      return row('WebSearch', { query: input.query });
    case 'skill':
      return row('Skill', input);
    case 'ask_user':
      return row('AskUserQuestion', toCopilotQuestion(input));
    case 'task':
      return row('Task', {
        description: input.description, prompt: input.prompt, subagent_type: input.agent_type,
        ...(input.mode === 'background' ? { run_in_background: true } : {}),
      });
    case 'read_agent':
      return row('AgentOutput', { id: input.agent_id });
    case 'write_agent':
      return row('AgentMessage', { id: input.agent_id, text: input.message });
    default:
      return row(toolName, call.arguments ?? {});
  }
}

/** Copilot asks one question at a time, with suggested answers the user may ignore. */
export function toCopilotQuestion(input: AnyRecord): AnyRecord {
  const choices = Array.isArray(input.choices) ? input.choices.filter((choice) => typeof choice === 'string') : [];
  return {
    questions: [{
      question: text(input.question ?? input.message),
      header: 'Copilot',
      multiSelect: false,
      options: choices.map((label) => ({ label, description: '' })),
    }],
  };
}

/**
 * The files a search named, for the file list its card opens to. Copilot
 * prints short results as `path`, `path:12:text` or `path:3`, and groups long
 * ones under a header that gives the count and the directory paths are relative to.
 */
function searchedFiles(toolName: string, output: string): { filenames: string[]; numFiles: number } {
  const files = new Set<string>();
  const [first = '', ...rest] = output.split('\n');
  const grouped = /^\[(?:glob|grep)\b.*?(\d+) (?:file|path)\(s\) under (.+?)(?:; grouped by directory)?\]$/.exec(first);
  if (!grouped) {
    if (/^No (?:files|matches)\b/.test(first)) return { filenames: [], numFiles: 0 };
    const lines = [first, ...rest];
    // Where matches carry their line, whatever does not is a line around one.
    const matched = toolName === 'glob' ? [] : lines.flatMap((line) => /^((?:[A-Za-z]:[\\/])?[^:]+?):\d/.exec(line)?.[1] ?? []);
    for (const file of matched.length ? matched : lines.map((line) => line.trim().replace(/:$/, ''))) if (file) files.add(file);
    return { filenames: [...files], numFiles: files.size };
  }
  const root = grouped[2];
  let directory = root;
  for (const line of rest) {
    const group = /^(\S.*?) \(\d+ (?:path|match)\([a-z]+\)\):?$/.exec(line)?.[1];
    if (toolName === 'glob') {
      if (group) directory = path.resolve(root, group);
      else if (/^ {2}\S/.test(line)) files.add(path.join(directory, line.trim()));
    } else {
      const file = group ?? /^(\S.*?):\d+:/.exec(line)?.[1];
      if (file) files.add(path.resolve(root, file));
    }
  }
  return { filenames: [...files], numFiles: Number(grouped[1]) };
}

/** The shell a command was left running in, when it was. The event reader follows it from there. */
export function readCopilotBackgroundShell(result: string): string | null {
  return BACKGROUND_SHELL.exec(result)?.[1] ?? null;
}

/** Reads `tool.execution_complete` for the card of the call it finishes. */
export function mapCopilotToolResult(call: CopilotToolCall, data: AnyRecord): CopilotToolResult {
  const result = readObjectRecord(data.result);
  const failure = readObjectRecord(data.error);
  const raw = text(result?.content ?? result?.detailedContent ?? failure?.message ?? '');
  if (data.success === false) return { content: text(failure?.message) || raw, isError: true };

  if (SHELL_TOOLS.has(call.toolName) || /^(?:read|write|stop)_(?:bash|powershell)$/.test(call.toolName)) {
    if (SHELL_TOOLS.has(call.toolName) && readCopilotBackgroundShell(raw)) return { content: raw, isError: false };
    const exitCode = readObjectRecord(data.shellExecution)?.exitCode;
    const output = raw.replace(SHELL_TRAILER, '');
    return typeof exitCode === 'number' && exitCode !== 0
      ? { content: `Exit code ${exitCode}\n${output}`, isError: true }
      : { content: output, isError: false };
  }
  if (call.toolName === 'ask_user') {
    const { question } = toCopilotQuestion(readObjectRecord(call.arguments) ?? {}).questions[0];
    const answer = /^User (?:selected|responded): ([\s\S]*)$/.exec(raw)?.[1];
    return { content: raw, isError: false, ...(answer ? { toolUseResult: { answers: { [question]: answer } } } : {}) };
  }
  if (SEARCH_TOOLS.has(call.toolName)) {
    return { content: raw, isError: false, toolUseResult: searchedFiles(call.toolName, raw) };
  }
  return { content: raw, isError: false };
}

import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

import type { PermissionRequest, PermissionRequestResult } from '@microsoft/copilot-sdk';

import { mapCopilotToolCall } from '@/modules/providers/list/copilot/copilot-tools.service.js';
import type { CopilotToolRow } from '@/modules/providers/list/copilot/copilot-tools.service.js';
import { isPathInsideDirectory, readObjectRecord } from '@/shared/index.js';
import type { AnyRecord } from '@/shared/index.js';
import type { ProviderPermissionDecision } from '@/shared/types.js';

/** Something a session waits for the person to answer: an approval, a question, a plan or an MCP form. */
type CopilotPrompt = {
  requestId: string;
  sessionId: string;
  toolName: string;
  input: unknown;
  context?: AnyRecord;
  receivedAt: Date;
  settle(decision: ProviderPermissionDecision | null, reason?: string): void;
};

type PromptEvents = {
  asked(prompt: Pick<CopilotPrompt, 'requestId' | 'toolName' | 'input' | 'context'>): void;
  answered(requestId: string): void;
  cancelled(requestId: string, reason: string): void;
};

/** Which requests a session approves without asking. */
export type CopilotApprovalPolicy = {
  cwd: string;
  /** Copilot's own files for the session, such as the plan it writes. */
  sessionDirectory: string;
  /** What else the agent may read freely: uploads and skills. */
  readableRoots: string[];
  approveReads: boolean;
  approveEdits: boolean;
};

/** Copilot puts tool output too long for the model here, and tells it to read the file. */
const TOOL_OUTPUT_FILE = /^\d+-copilot-tool-output-[\w-]+\.txt$/;

const ONCE: PermissionRequestResult = { kind: 'approve-once' };

/**
 * The prompts of every Copilot session. Answers arrive by request ID alone,
 * from any tab, so the runtime's permission gateway reads this one board.
 * There is no time limit: a question may wait until its reader is back.
 */
export function createCopilotPromptBoard() {
  const prompts = new Map<string, CopilotPrompt>();

  return {
    /** Resolves with the answer, or null when the prompt was withdrawn. */
    ask(sessionId: string, prompt: Pick<CopilotPrompt, 'toolName' | 'input' | 'context'>, events: PromptEvents): Promise<ProviderPermissionDecision | null> {
      return new Promise((resolve) => {
        const requestId = randomUUID();
        prompts.set(requestId, {
          ...prompt, requestId, sessionId, receivedAt: new Date(),
          settle(decision, reason = 'cancelled') {
            if (!prompts.delete(requestId)) return;
            if (decision) events.answered(requestId);
            else events.cancelled(requestId, reason);
            resolve(decision);
          },
        });
        events.asked({ requestId, ...prompt });
      });
    },
    answer(requestId: string, decision: ProviderPermissionDecision): void {
      prompts.get(requestId)?.settle(decision);
    },
    withdraw(sessionId: string, reason: string): void {
      for (const prompt of [...prompts.values()]) if (prompt.sessionId === sessionId) prompt.settle(null, reason);
    },
    isWaiting: (sessionId: string): boolean => [...prompts.values()].some((prompt) => prompt.sessionId === sessionId),
    list(sessionId: string) {
      return [...prompts.values()].filter((prompt) => prompt.sessionId === sessionId)
        .map(({ settle: _settle, ...prompt }) => prompt);
    },
  };
}

/** Sessions ask here, and the runtime's permission gateway answers. */
export const copilotPrompts = createCopilotPromptBoard();

function isWithin(target: string, cwd: string, roots: string[]): boolean {
  const resolved = path.resolve(cwd, target);
  return roots.some((root) => isPathInsideDirectory(root, resolved, true));
}

function isReadable(target: string, policy: CopilotApprovalPolicy): boolean {
  const resolved = path.resolve(policy.cwd, target);
  return isWithin(resolved, policy.cwd, [policy.cwd, policy.sessionDirectory, ...policy.readableRoots])
    || (path.dirname(resolved) === os.tmpdir() && TOOL_OUTPUT_FILE.test(path.basename(resolved)));
}

/**
 * Copilot asks about every read in its manual mode, even inside the
 * workspace. Claude Code does not, so these are approved before anyone sees
 * them; so are edits in the workspace when the user chose to accept them.
 */
export function approvesCopilotRequest(request: PermissionRequest, policy: CopilotApprovalPolicy): boolean {
  if ('managedApprovalRequired' in request && request.managedApprovalRequired) return false;
  if ('requestSandboxBypass' in request && request.requestSandboxBypass) return false;
  switch (request.kind) {
    case 'read':
      return policy.approveReads && isReadable(request.resolvedPath ?? request.path, policy);
    case 'write':
      return isWithin(request.resolvedPath ?? request.fileName, policy.cwd, policy.approveEdits ? [policy.sessionDirectory, policy.cwd] : [policy.sessionDirectory]);
    case 'shell':
      return policy.approveReads && !request.hasWriteFileRedirection && !request.warning && !request.possibleUrls.length
        && request.commands.length > 0 && request.commands.every((command) => command.readOnly)
        && request.possiblePaths.every((entry) => isReadable(request.resolvedPaths?.[entry] ?? entry, policy));
    case 'custom-tool':
      return request.skipPermission === true;
    default:
      return false;
  }
}

/** Copilot names an MCP tool `<server>-<tool>` to the model, and `<tool>` in its approval rules. */
const mcpToolName = (request: { serverName: string; toolName: string }): string => (
  request.toolName.startsWith(`${request.serverName}-`) ? request.toolName.slice(request.serverName.length + 1) : request.toolName
);

/** The card of one file. Cards name it as the model did, often from the workspace down, and Copilot asks by its full path. */
function findFileRow(rows: CopilotToolRow[], file: string): CopilotToolRow | undefined {
  const pathOf = ({ toolInput }: CopilotToolRow) => path.normalize(String(readObjectRecord(toolInput)?.file_path ?? ''));
  return rows.filter((row) => path.normalize(file) === pathOf(row) || path.normalize(file).endsWith(path.sep + pathOf(row)))
    .sort((a, b) => pathOf(b).length - pathOf(a).length)[0];
}

/** What the approval card shows, and the rule "allow for this session" would add. */
export function describeCopilotRequest(request: PermissionRequest, rows: CopilotToolRow[]): {
  toolName: string; input: unknown; context: AnyRecord; sessionApproval: PermissionRequestResult | null;
} {
  const describe = (fallback: CopilotToolRow, asked: string[], always: string[], approval: PermissionRequestResult | null, shown: CopilotToolRow | null = rows[0] ?? null) => {
    const row = shown ?? fallback;
    return {
      toolName: row.toolName, input: row.toolInput, sessionApproval: approval,
      context: approval ? { patterns: asked, always, rememberScope: 'session' } : { canRemember: false },
    };
  };
  const row = (toolName: string, toolInput: unknown): CopilotToolRow => ({ toolId: '', toolName, toolInput });

  switch (request.kind) {
    case 'shell': {
      const identifiers = [...new Set(request.commands.map((command) => command.identifier))];
      return describe(row('Bash', { command: request.fullCommandText, description: request.intention }), [request.fullCommandText], identifiers,
        request.canOfferSessionApproval && identifiers.length
          ? { kind: 'approve-for-session', approval: { kind: 'commands', commandIdentifiers: identifiers } } : null);
    }
    case 'write':
      // A patch over several files is asked about one file at a time.
      return describe(row('Edit', { file_path: request.fileName, diff: request.diff }), [request.fileName], ['Edit', 'Write'],
        request.canOfferSessionApproval ? { kind: 'approve-for-session', approval: { kind: 'write' } } : null,
        findFileRow(rows, request.fileName) ?? null);
    case 'read':
      return describe(row('Read', { file_path: request.path }), [request.path], ['Read'],
        { kind: 'approve-for-session', approval: { kind: 'read' } });
    case 'mcp': {
      const toolName = mcpToolName(request);
      return describe(row(`mcp__${request.serverName}__${toolName}`, request.args ?? {}), [`${request.serverName}: ${toolName}`], [`${request.serverName}: ${toolName}`],
        { kind: 'approve-for-session', approval: { kind: 'mcp', serverName: request.serverName, toolName } });
    }
    case 'url': {
      const domain = URL.canParse(request.url) ? new URL(request.url).hostname : '';
      return describe(row('WebFetch', { url: request.url }), [request.url], [domain],
        domain ? { kind: 'approve-for-session', domain } : null);
    }
    case 'custom-tool':
      return describe(mapCopilotToolCall({ toolCallId: '', toolName: request.toolName, arguments: request.args })[0] ?? row(request.toolName, request.args ?? {}),
        [request.toolName], [request.toolName], { kind: 'approve-for-session', approval: { kind: 'custom-tool', toolName: request.toolName } });
    case 'memory':
      return describe(row('Memory', { subject: request.subject, fact: request.fact, reason: request.reason }), [request.fact], [], null);
    default: {
      const { kind, toolCallId: _toolCallId, ...input } = request;
      return describe(row('toolName' in request ? request.toolName : kind, input), [], [], null);
    }
  }
}

/** The runtime's words for what the person decided. */
export function toCopilotDecision(decision: ProviderPermissionDecision | null, sessionApproval: PermissionRequestResult | null): PermissionRequestResult {
  if (!decision) return { kind: 'user-not-available' };
  if (!decision.allow) return { kind: 'reject', ...(decision.message ? { feedback: decision.message } : {}) };
  return decision.rememberEntry && sessionApproval ? sessionApproval : ONCE;
}

import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

import { readJsonConfig, readObjectRecord } from '@/shared/index.js';

export type AntigravityHookEvent =
  | 'SessionStart'
  | 'SessionEnd'
  | 'UserPromptSubmit'
  | 'PreToolUse'
  | 'PostToolUse'
  | 'Stop';

export type AntigravityCommandHook = {
  type: 'command';
  command: string;
  timeout?: number;
  additionalContextLimit?: number;
};

export type AntigravityHookGroup = {
  matcher?: string;
  hooks: AntigravityCommandHook[];
};

export type AntigravityHooksConfig = Partial<Record<AntigravityHookEvent, AntigravityHookGroup[]>>;

export type AntigravityHookRunResult = {
  blocked: boolean;
  reason?: string;
  additionalContext?: string;
  permissionDecision?: 'allow' | 'deny' | 'ask';
  permissionDecisionReason?: string;
  updatedInput?: Record<string, unknown>;
};

const SUPPORTED_EVENTS = new Set<AntigravityHookEvent>([
  'SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop',
]);
const MAX_OUTPUT_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 600_000;

export function antigravityUserHooksPath(home = os.homedir(), env: NodeJS.ProcessEnv = process.env): string {
  return path.resolve(env.CODEY_ANTIGRAVITY_HOOKS || path.join(home, '.config', 'codey', 'antigravity-hooks.json'));
}

export function antigravityProjectHooksPath(workspace: string): string {
  return path.join(workspace, '.antigravity', 'hooks.json');
}

function parseHooksDocument(raw: unknown): AntigravityHooksConfig {
  const root = readObjectRecord(raw);
  const hooksRecord = readObjectRecord(root?.hooks);
  if (!hooksRecord) return {};
  const result: AntigravityHooksConfig = {};
  for (const event of SUPPORTED_EVENTS) {
    const rawGroups = hooksRecord[event];
    if (!Array.isArray(rawGroups)) continue;
    const groups: AntigravityHookGroup[] = [];
    for (const rawGroup of rawGroups) {
      const group = readObjectRecord(rawGroup);
      if (!group || !Array.isArray(group.hooks)) continue;
      const entries: AntigravityCommandHook[] = [];
      for (const rawEntry of group.hooks) {
        const entry = readObjectRecord(rawEntry);
        if (!entry || entry.type !== 'command' || typeof entry.command !== 'string' || !entry.command.trim()) continue;
        const timeout = typeof entry.timeout === 'number' && Number.isFinite(entry.timeout) && entry.timeout > 0
          ? entry.timeout : undefined;
        const additionalContextLimit = typeof entry.additionalContextLimit === 'number'
          && Number.isSafeInteger(entry.additionalContextLimit) && entry.additionalContextLimit > 0
          ? entry.additionalContextLimit : undefined;
        entries.push({
          type: 'command',
          command: entry.command,
          ...(timeout !== undefined ? { timeout } : {}),
          ...(additionalContextLimit !== undefined ? { additionalContextLimit } : {}),
        });
      }
      if (entries.length) {
        groups.push({
          ...(typeof group.matcher === 'string' && group.matcher.trim() ? { matcher: group.matcher.trim() } : {}),
          hooks: entries,
        });
      }
    }
    if (groups.length) result[event] = groups;
  }
  return result;
}

/** Loads Claude/Codex-compatible hook groups from user and project Antigravity hook files. */
export async function loadAntigravityHooks(
  workspace: string,
  options: { home?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<AntigravityHooksConfig> {
  const userPath = antigravityUserHooksPath(options.home, options.env);
  const projectPath = antigravityProjectHooksPath(workspace);
  const [userRaw, projectRaw] = await Promise.all([
    readJsonConfig(userPath).catch(() => ({})),
    readJsonConfig(projectPath).catch(() => ({})),
  ]);
  const userHooks = parseHooksDocument(userRaw);
  const projectHooks = parseHooksDocument(projectRaw);
  const merged: AntigravityHooksConfig = {};
  for (const event of SUPPORTED_EVENTS) {
    const groups = [...(userHooks[event] ?? []), ...(projectHooks[event] ?? [])];
    if (groups.length) merged[event] = groups;
  }
  return merged;
}

function matchesGroup(matcher: string | undefined, target: string | undefined): boolean {
  if (!matcher || matcher === '*') return true;
  if (!target) return false;
  try {
    return new RegExp(matcher).test(target);
  } catch {
    return target === matcher;
  }
}

function matchTarget(event: AntigravityHookEvent, payload: Record<string, unknown>): string | undefined {
  if (event === 'SessionStart') return typeof payload.source === 'string' ? payload.source : undefined;
  if (event === 'PreToolUse' || event === 'PostToolUse') {
    return typeof payload.tool_name === 'string' ? payload.tool_name : undefined;
  }
  return undefined;
}

function clampContext(text: string, limit?: number): string {
  if (!limit || text.length <= limit) return text;
  return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '');
}

function runCommandHook(
  hook: AntigravityCommandHook,
  payload: Record<string, unknown>,
  options: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  const timeoutMs = hook.timeout !== undefined
    ? Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(hook.timeout * 1000)))
    : DEFAULT_TIMEOUT_MS;
  return new Promise(resolve => {
    const isWin = process.platform === 'win32';
    const command = isWin ? (options.env.ComSpec || 'cmd.exe') : '/bin/sh';
    const args = isWin ? ['/d', '/s', '/c', hook.command] : ['-c', hook.command];
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: !isWin,
    });
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let settled = false;
    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode, stdout, stderr, timedOut });
    };
    const killTree = () => {
      if (isWin && child.pid) {
        const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
        killer.on('error', () => { try { child.kill('SIGKILL'); } catch { /* ignore */ } });
      } else if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); }
        catch { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
      finish(null);
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      if (stdoutBytes >= MAX_OUTPUT_BYTES) return;
      const slice = chunk.subarray(0, MAX_OUTPUT_BYTES - stdoutBytes);
      stdoutBytes += slice.length;
      stdout += slice.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrBytes >= MAX_OUTPUT_BYTES) return;
      const slice = chunk.subarray(0, MAX_OUTPUT_BYTES - stderrBytes);
      stderrBytes += slice.length;
      stderr += slice.toString('utf8');
    });
    child.stdin.on('error', () => { /* Hook closed stdin early. */ });
    child.once('error', () => finish(null));
    child.once('close', code => finish(code));
    try {
      child.stdin.end(`${JSON.stringify(payload)}\n`);
    } catch { /* ignore */ }
  });
}

/** Runs all configured Antigravity hooks matching `event` using the Claude/Codex stdin/stdout contract. */
export async function runAntigravityHooks(
  config: AntigravityHooksConfig,
  event: AntigravityHookEvent,
  payload: Record<string, unknown>,
  options: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<AntigravityHookRunResult> {
  const groups = config[event];
  if (!groups?.length) return { blocked: false };

  const target = matchTarget(event, payload);
  const contexts: string[] = [];
  let blocked = false;
  let reason: string | undefined;
  let permissionDecision: 'allow' | 'deny' | 'ask' | undefined;
  let permissionDecisionReason: string | undefined;
  let updatedInput: Record<string, unknown> | undefined;
  let currentPayload: Record<string, unknown> = { ...payload, hook_event_name: event };

  for (const group of groups) {
    if (!matchesGroup(group.matcher, target)) continue;
    for (const hook of group.hooks) {
      const result = await runCommandHook(hook, currentPayload, options);
      if (result.timedOut) continue;
      if (result.exitCode === 2) {
        blocked = true;
        reason = result.stderr.trim() || result.stdout.trim() || `Blocked by ${event} hook.`;
        if (event === 'PreToolUse') {
          permissionDecision = 'deny';
          permissionDecisionReason = reason;
        }
        break;
      }
      if (result.exitCode !== 0) continue;
      const trimmed = result.stdout.trim();
      if (!trimmed) continue;
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = readObjectRecord(JSON.parse(trimmed));
      } catch {
        if (event === 'SessionStart' || event === 'UserPromptSubmit') {
          contexts.push(clampContext(trimmed, hook.additionalContextLimit));
        }
        continue;
      }
      if (!parsed) continue;
      const specific = readObjectRecord(parsed.hookSpecificOutput);
      const context = typeof specific?.additionalContext === 'string'
        ? specific.additionalContext
        : typeof parsed.additionalContext === 'string'
          ? parsed.additionalContext
          : undefined;
      if (context) contexts.push(clampContext(context, hook.additionalContextLimit));

      if (event === 'PreToolUse' && specific) {
        const nextInput = readObjectRecord(specific.updatedInput);
        if (nextInput) {
          updatedInput = nextInput;
          currentPayload = { ...currentPayload, tool_input: nextInput };
        }
        if (specific.permissionDecision === 'allow' || specific.permissionDecision === 'deny' || specific.permissionDecision === 'ask') {
          permissionDecision = specific.permissionDecision;
          if (typeof specific.permissionDecisionReason === 'string' && specific.permissionDecisionReason.trim()) {
            permissionDecisionReason = specific.permissionDecisionReason.trim();
          }
          if (permissionDecision === 'deny') {
            blocked = true;
            reason = permissionDecisionReason || 'Denied by PreToolUse hook.';
            break;
          }
        }
      }

      if (parsed.continue === false) {
        blocked = true;
        reason = (typeof parsed.stopReason === 'string' && parsed.stopReason.trim())
          || (typeof parsed.reason === 'string' && parsed.reason.trim())
          || `Stopped by ${event} hook.`;
        break;
      }
      if (parsed.decision === 'block') {
        blocked = true;
        reason = (typeof parsed.reason === 'string' && parsed.reason.trim()) || `Blocked by ${event} hook.`;
        if (event === 'PreToolUse') {
          permissionDecision = 'deny';
          permissionDecisionReason = reason;
        }
        break;
      }
    }
    if (blocked) break;
  }

  return {
    blocked,
    ...(reason ? { reason } : {}),
    ...(contexts.length ? { additionalContext: contexts.join('\n\n') } : {}),
    ...(permissionDecision ? { permissionDecision } : {}),
    ...(permissionDecisionReason ? { permissionDecisionReason } : {}),
    ...(updatedInput ? { updatedInput } : {}),
  };
}

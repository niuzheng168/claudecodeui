import { execFile, spawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { stat } from 'node:fs/promises';
import path from 'node:path';

import { projectHomeService, readHome } from '@/modules/project-home/index.js';
import {
  AppError,
  normalizeProjectPath,
  stripServerInternalEnv,
  validateWorkspacePath,
} from '@/shared/index.js';
import type { WorkspacePathValidationResult } from '@/shared/index.js';

export const DEFAULT_PRECHECK_TIMEOUT_SECONDS = 60;
export const MIN_PRECHECK_TIMEOUT_SECONDS = 5;
export const MAX_PRECHECK_TIMEOUT_SECONDS = 120;
export const MAX_PRECHECK_OUTPUT_BYTES = 32 * 1024;
export const MAX_PRECHECK_COMMAND_CHARS = 16_384;
const DEFAULT_POSIX_KILL_GRACE_MS = 2_000;
const WINDOWS_TASKKILL_SAFETY_MS = 5_000;
const REPO_SUBDIR_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export type PrecheckTriggerSource = 'scheduled' | 'manual' | 'webhook';

export type AutomationPrecheckRequest = {
  /** Run identifier injected into CODEY_AUTOMATION_RUN_ID. */
  runId?: string;
  /** Automation identifier injected into CODEY_AUTOMATION_ID. */
  automationId?: string;
  /** Trigger origin injected into CODEY_TRIGGER_SOURCE. */
  triggerSource?: PrecheckTriggerSource;
  /** Absolute workspace path to run the precheck in (mutually optional with `home`). */
  cwd?: string | null;
  /** Project Home relative folder (resolved via projectHomeService.resolve). */
  home?: string | null;
  /** Optional repository subfolder inside `home`. */
  repoSubdir?: string | null;
  /** Shell command to execute. */
  command: string;
  /** Timeout in seconds (5–120, default 60). */
  timeoutSeconds?: number;
};

export type AutomationPrecheckResponse = {
  passed: boolean;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  /** Combined redacted output (stdout + stderr) for callers reading a single `output` field. */
  output: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  truncated: boolean;
  error: string | null;
  resolvedCwd: string;
};

export type PrecheckRunnerDependencies = {
  validatePath?: (target: string) => Promise<WorkspacePathValidationResult>;
  resolveHome?: (segments: string[]) => Promise<string>;
  statPath?: (target: string) => Promise<{ isDirectory(): boolean }>;
  spawnCommand?: (command: string, options: SpawnOptions) => ChildProcess;
  execTaskkill?: (pid: number, callback: (error: Error | null) => void) => void;
  killProcessGroup?: (pid: number, signal: NodeJS.Signals) => void;
  platform?: NodeJS.Platform;
  baseEnv?: NodeJS.ProcessEnv;
  /** Test-only override for sub-second timeout verification without waiting 5s. */
  timeoutMsOverride?: number;
  /** Grace window between POSIX SIGTERM and SIGKILL on timeout. */
  killGraceMs?: number;
  /** Maximum retained tail bytes per stream (default 32 KB). */
  maxOutputBytes?: number;
};

type RedactionRule = readonly [RegExp, string];

const SECRET_REDACTION_RULES: readonly RedactionRule[] = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, '[REDACTED:private_key]'],
  [/(^|\r?\n)([ \t]*Authorization[ \t]*:[ \t]*)([^\r\n]+)/gim, '$1$2[REDACTED:auth_header]'],
  [/([a-z][a-z0-9+.-]*:\/\/)([^:@\s/]+):([^@\s/]+)@/gi, '$1[REDACTED:url_credentials]@'],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[REDACTED:github_token]'],
  [/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}\b/g, '[REDACTED:api_key]'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED:slack_token]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED:aws_key]'],
  [/\bAccountKey=[A-Za-z0-9+/=]{20,}/g, '[REDACTED:azure_key]'],
  [/\b(?:cdy|whsec)_[A-Za-z0-9_-]{12,}\b/g, '[REDACTED:codey_secret]'],
  [/\bBearer[ \t]+[A-Za-z0-9._~+/=-]{8,}/gi, '[REDACTED:bearer_token]'],
];

/**
 * Redacts well-known credentials and auth headers from shell precheck output
 * before returning it to the Portal or storing it in run history.
 */
export function redactPrecheckSecrets(value: string): string {
  if (!value) return value;
  let redacted = value;
  for (const [pattern, replacement] of SECRET_REDACTION_RULES) {
    redacted = redacted.replace(pattern, replacement);
  }
  return redacted;
}

/**
 * Fixed-cap byte tail sink that keeps at most `maxBytes` of the newest output
 * and decodes clean UTF-8 without splitting multi-byte code points at the head.
 */
export class BoundedTailBuffer {
  private chunks: Buffer[] = [];
  private totalBytes = 0;
  private wasTruncated = false;

  constructor(private readonly maxBytes: number = MAX_PRECHECK_OUTPUT_BYTES) {}

  get truncated(): boolean {
    return this.wasTruncated;
  }

  push(input: Buffer | string): void {
    const chunk = Buffer.isBuffer(input) ? input : Buffer.from(input, 'utf8');
    if (chunk.length === 0) return;

    if (chunk.length >= this.maxBytes) {
      const tail = Buffer.from(chunk.subarray(chunk.length - this.maxBytes));
      if (this.totalBytes > 0 || chunk.length > this.maxBytes) {
        this.wasTruncated = true;
      }
      this.chunks = [tail];
      this.totalBytes = tail.length;
      return;
    }

    this.chunks.push(chunk);
    this.totalBytes += chunk.length;

    while (this.totalBytes > this.maxBytes && this.chunks.length > 0) {
      this.wasTruncated = true;
      const excess = this.totalBytes - this.maxBytes;
      const first = this.chunks[0];
      if (first.length <= excess) {
        this.totalBytes -= first.length;
        this.chunks.shift();
      } else {
        this.chunks[0] = first.subarray(excess);
        this.totalBytes -= excess;
      }
    }
  }

  toUtf8String(): string {
    if (this.totalBytes === 0) return '';
    const raw = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks, this.totalBytes);
    let offset = 0;
    if (this.wasTruncated) {
      // Skip any UTF-8 continuation bytes (10xxxxxx) orphaned at the truncated head.
      while (offset < raw.length && (raw[offset] & 0xc0) === 0x80) {
        offset += 1;
      }
    }
    const decoded = raw.subarray(offset).toString('utf8');
    // Guard against any lone trailing/low surrogate at the start.
    return decoded.replace(/^[\uDC00-\uDFFF]+/, '');
  }
}

function invalidPrecheck(message: string): AppError {
  return new AppError(message, { code: 'AUTOMATION_PRECHECK_INVALID', statusCode: 400 });
}

function combineOutput(stdout: string, stderr: string): string {
  if (stdout && stderr) {
    return `${stdout}${stdout.endsWith('\n') ? '' : '\n'}${stderr}`;
  }
  return stdout || stderr;
}

function defaultExecTaskkill(pid: number, callback: (error: Error | null) => void): void {
  execFile('taskkill.exe', ['/pid', String(pid), '/t', '/f'], { windowsHide: true }, (error) => {
    callback(error);
  });
}

function defaultKillProcessGroup(pid: number, signal: NodeJS.Signals): void {
  process.kill(-pid, signal);
}

/**
 * Resolves and validates the workspace directory a precheck command runs in.
 * Supports either an explicit `cwd` or a Project Home (`home` + optional `repoSubdir`).
 */
export async function resolvePrecheckCwd(
  input: Pick<AutomationPrecheckRequest, 'cwd' | 'home' | 'repoSubdir'>,
  deps: Pick<PrecheckRunnerDependencies, 'validatePath' | 'resolveHome' | 'statPath'> = {},
): Promise<string> {
  const validatePath = deps.validatePath ?? validateWorkspacePath;
  const resolveHome = deps.resolveHome ?? ((segments) => projectHomeService.resolve(segments));
  const statPath = deps.statPath ?? ((target) => stat(target));

  let candidate: string;
  if (typeof input.home === 'string' && input.home.trim()) {
    const segments = readHome(input.home);
    const homePath = await resolveHome(segments);
    if (typeof input.repoSubdir === 'string' && input.repoSubdir.trim()) {
      const subdir = input.repoSubdir.trim();
      if (!REPO_SUBDIR_SEGMENT.test(subdir)) {
        throw invalidPrecheck('repoSubdir is invalid.');
      }
      candidate = path.join(homePath, subdir);
    } else {
      candidate = homePath;
    }
  } else if (typeof input.cwd === 'string' && input.cwd.trim()) {
    candidate = input.cwd.trim();
  } else {
    throw invalidPrecheck('cwd or home is required.');
  }

  const validation = await validatePath(candidate);
  if (!validation.valid || !validation.resolvedPath) {
    throw new AppError(
      validation.error || 'The precheck directory is outside this machine\'s workspace.',
      { code: 'AUTOMATION_PRECHECK_INVALID_PATH', statusCode: 400 },
    );
  }

  const resolved = normalizeProjectPath(validation.resolvedPath);
  const existsAsDir = await statPath(resolved).then((entry) => entry.isDirectory(), () => false);
  if (!existsAsDir) {
    throw new AppError('The precheck directory does not exist on this machine.', {
      code: 'AUTOMATION_PRECHECK_NO_DIRECTORY',
      statusCode: 404,
    });
  }
  return resolved;
}

/**
 * Executes a zero-token shell precheck command inside a validated workspace CWD
 * with bounded 32 KB tail output buffers, credential redaction, and full
 * process-tree termination on timeout.
 */
export async function runAutomationPrecheck(
  request: AutomationPrecheckRequest,
  deps: PrecheckRunnerDependencies = {},
): Promise<AutomationPrecheckResponse> {
  if (typeof request.command !== 'string' || !request.command.trim() || request.command.length > MAX_PRECHECK_COMMAND_CHARS || request.command.includes('\0')) {
    throw invalidPrecheck(`command must be 1–${MAX_PRECHECK_COMMAND_CHARS} characters without NUL bytes.`);
  }

  const requestedTimeout = request.timeoutSeconds ?? DEFAULT_PRECHECK_TIMEOUT_SECONDS;
  if (
    typeof requestedTimeout !== 'number'
    || !Number.isFinite(requestedTimeout)
    || requestedTimeout < MIN_PRECHECK_TIMEOUT_SECONDS
    || requestedTimeout > MAX_PRECHECK_TIMEOUT_SECONDS
  ) {
    throw invalidPrecheck(
      `timeoutSeconds must be between ${MIN_PRECHECK_TIMEOUT_SECONDS} and ${MAX_PRECHECK_TIMEOUT_SECONDS}.`,
    );
  }

  const resolvedCwd = await resolvePrecheckCwd(request, deps);
  const platform = deps.platform ?? process.platform;
  const isWindows = platform === 'win32';
  const timeoutMs = deps.timeoutMsOverride ?? Math.round(requestedTimeout * 1000);
  const killGraceMs = deps.killGraceMs ?? DEFAULT_POSIX_KILL_GRACE_MS;
  const maxOutputBytes = deps.maxOutputBytes ?? MAX_PRECHECK_OUTPUT_BYTES;
  const spawnCommand = deps.spawnCommand ?? ((cmd, options) => spawn(cmd, options));
  const execTaskkill = deps.execTaskkill ?? defaultExecTaskkill;
  const killProcessGroup = deps.killProcessGroup ?? defaultKillProcessGroup;

  const env: NodeJS.ProcessEnv = {
    ...stripServerInternalEnv(deps.baseEnv ?? process.env),
    CI: 'true',
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    CODEY_AUTOMATION_ID: request.automationId ?? '',
    CODEY_AUTOMATION_RUN_ID: request.runId ?? '',
    CODEY_TRIGGER_SOURCE: request.triggerSource ?? 'manual',
  };

  const stdoutSink = new BoundedTailBuffer(maxOutputBytes);
  const stderrSink = new BoundedTailBuffer(maxOutputBytes);
  const startedAt = Date.now();

  return new Promise<AutomationPrecheckResponse>((resolve) => {
    let settled = false;
    let timedOut = false;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;

    let child: ChildProcess;
    try {
      child = spawnCommand(request.command, {
        cwd: resolvedCwd,
        shell: true,
        detached: !isWindows,
        windowsHide: isWindows,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      });
    } catch (error) {
      resolve({
        passed: false,
        exitCode: null,
        timedOut: false,
        durationMs: Math.max(0, Date.now() - startedAt),
        stdout: '',
        stderr: '',
        output: '',
        stdoutTruncated: false,
        stderrTruncated: false,
        truncated: false,
        error: error instanceof Error ? error.message : String(error),
        resolvedCwd,
      });
      return;
    }

    const cleanupTimers = () => {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
    };

    const destroyStreams = () => {
      child.stdout?.destroy();
      child.stderr?.destroy();
    };

    const settle = (exitCode: number | null, errorMessage: string | null) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      const stdout = redactPrecheckSecrets(stdoutSink.toUtf8String());
      const stderr = redactPrecheckSecrets(stderrSink.toUtf8String());
      const output = combineOutput(stdout, stderr);
      const stdoutTruncated = stdoutSink.truncated;
      const stderrTruncated = stderrSink.truncated;
      resolve({
        passed: exitCode === 0 && !timedOut && !errorMessage,
        exitCode: timedOut ? null : exitCode,
        timedOut,
        durationMs: Math.max(0, Date.now() - startedAt),
        stdout,
        stderr,
        output,
        stdoutTruncated,
        stderrTruncated,
        truncated: stdoutTruncated || stderrTruncated,
        error: errorMessage,
        resolvedCwd,
      });
    };

    const sendPosixGroupSignal = (signal: NodeJS.Signals) => {
      if (typeof child.pid === 'number' && child.pid > 0) {
        try {
          killProcessGroup(child.pid, signal);
          return;
        } catch {
          // Process group may already have exited or not exist; fall back to direct child kill.
        }
      }
      try {
        child.kill(signal);
      } catch {
        // Ignore already-dead child.
      }
    };

    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdoutSink.push(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderrSink.push(chunk);
    });

    child.on('error', (error: Error) => {
      destroyStreams();
      settle(null, error.message || 'Failed to spawn precheck command.');
    });

    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      if (timedOut) {
        if (!isWindows) {
          // Ensure no surviving member of the detached POSIX process group outlives the shell.
          sendPosixGroupSignal('SIGKILL');
        }
        settle(null, `Precheck timed out after ${requestedTimeout}s.`);
        return;
      }
      if (code === null && signal) {
        settle(null, `Precheck terminated by signal ${signal}.`);
        return;
      }
      settle(code, null);
    });

    timeoutTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      const timeoutError = `Precheck timed out after ${requestedTimeout}s.`;

      if (isWindows) {
        const stillRunning = child.exitCode === null && child.signalCode === null;
        if (stillRunning && typeof child.pid === 'number' && child.pid > 0) {
          killTimer = setTimeout(() => {
            destroyStreams();
            settle(null, timeoutError);
          }, WINDOWS_TASKKILL_SAFETY_MS);
          execTaskkill(child.pid, (error) => {
            if (error) {
              try {
                child.kill();
              } catch {
                // Ignore already-exited child.
              }
            }
            destroyStreams();
            settle(null, timeoutError);
          });
        } else {
          destroyStreams();
          settle(null, timeoutError);
        }
        return;
      }

      sendPosixGroupSignal('SIGTERM');
      killTimer = setTimeout(() => {
        sendPosixGroupSignal('SIGKILL');
        destroyStreams();
        settle(null, timeoutError);
      }, killGraceMs);
    }, timeoutMs);
  });
}

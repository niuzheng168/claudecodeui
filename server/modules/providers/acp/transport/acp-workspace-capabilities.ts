import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import spawn from 'cross-spawn';

import { getGlobalImageAssetsDir } from '@/shared/image-attachments.js';
import {
  isPathInsideDirectory,
  isServerInternalEnvKey,
  readObjectRecord,
  stripServerInternalEnv,
} from '@/shared/utils.js';

import { AcpRpcError } from './acp-errors.js';

export const MAX_HOST_FS_BYTES = 4 * 1024 * 1024; // 4 MiB
export const MAX_TERMINALS_PER_SESSION = 8;
export const DEFAULT_TERMINAL_OUTPUT_LIMIT_BYTES = 512 * 1024; // 512 KiB
export const DEFAULT_TERMINAL_KILL_GRACE_MS = 3_000;

export type AcpWorkspaceCapabilitiesOptions = {
  workspaceRoot: string;
  additionalDirectories?: string[];
  /** Override read-only uploaded assets root (defaults to ~/.cloudcli/assets). */
  readOnlyAssetsDir?: string;
  enableFs?: boolean;
  enableTerminal?: boolean;
  maxFsBytes?: number;
  maxTerminals?: number;
  maxTerminalOutputBytes?: number;
  killGraceMs?: number;
};

type ManagedTerminal = {
  id: string;
  child: ChildProcess;
  outputChunks: Buffer[];
  outputBytes: number;
  outputByteLimit: number;
  truncated: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  exited: boolean;
  exitPromise: Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>;
  released: boolean;
};

/**
 * Kills an entire spawned process tree (Unix process group via `-pid` with
 * SIGTERM → SIGKILL escalation; Windows via `taskkill /PID <pid> /T /F`).
 */
export async function killSpawnedProcessTree(
  child: ChildProcess,
  options: { graceMs?: number } = {},
): Promise<void> {
  const pid = child.pid;
  if (!pid || child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  const graceMs = options.graceMs ?? DEFAULT_TERMINAL_KILL_GRACE_MS;

  if (process.platform === 'win32') {
    await new Promise<void>((resolve) => {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.once('error', () => resolve());
      killer.once('exit', () => resolve());
    });
    return;
  }

  const sendSignal = (sig: NodeJS.Signals) => {
    try {
      process.kill(-pid, sig);
    } catch {
      try {
        process.kill(pid, sig);
      } catch {
        // Already exited.
      }
    }
  };

  const exitWait = new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    child.once('exit', () => resolve());
  });

  sendSignal('SIGTERM');

  let escalated = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    exitWait,
    new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        escalated = true;
        sendSignal('SIGKILL');
        resolve();
      }, graceMs);
      timer.unref?.();
    }),
  ]);
  if (timer !== undefined) {
    clearTimeout(timer);
  }

  if (escalated) {
    await Promise.race([
      exitWait,
      new Promise<void>((resolve) => {
        const hardTimer = setTimeout(resolve, 2_000);
        hardTimer.unref?.();
      }),
    ]);
  }
}

/**
 * Sandboxed ACP host capability handler (`fs/*` and `terminal/*`).
 *
 * - All filesystem and terminal paths are verified after `fs.realpath` to block
 *   symlink escapes outside `workspaceRoot` (and explicit `additionalDirectories`).
 * - Read operations additionally permit read-only access to the global uploaded
 *   assets directory (`~/.cloudcli/assets`).
 * - Terminals run with stripped internal env, bounded 512 KiB UTF-8-safe output
 *   buffers, a cap of 8 active terminals per session, and full process-tree kill.
 */
export class AcpWorkspaceCapabilitiesHandler {
  private readonly workspaceRoot: string;
  private readonly additionalDirectories: string[];
  private readonly readOnlyAssetsDir: string;
  private readonly enableFs: boolean;
  private readonly enableTerminal: boolean;
  private readonly maxFsBytes: number;
  private readonly maxTerminals: number;
  private readonly maxTerminalOutputBytes: number;
  private readonly killGraceMs: number;

  private readonly terminals = new Map<string, ManagedTerminal>();
  private resolvedRootsPromise: Promise<{ writableRoots: string[]; readableRoots: string[] }> | null = null;

  constructor(options: AcpWorkspaceCapabilitiesOptions) {
    this.workspaceRoot = path.resolve(options.workspaceRoot);
    this.additionalDirectories = (options.additionalDirectories ?? []).map((dir) => path.resolve(dir));
    this.readOnlyAssetsDir = path.resolve(options.readOnlyAssetsDir ?? getGlobalImageAssetsDir());
    this.enableFs = options.enableFs === true;
    this.enableTerminal = options.enableTerminal === true;
    this.maxFsBytes = options.maxFsBytes ?? MAX_HOST_FS_BYTES;
    this.maxTerminals = options.maxTerminals ?? MAX_TERMINALS_PER_SESSION;
    this.maxTerminalOutputBytes = options.maxTerminalOutputBytes ?? DEFAULT_TERMINAL_OUTPUT_LIMIT_BYTES;
    this.killGraceMs = options.killGraceMs ?? DEFAULT_TERMINAL_KILL_GRACE_MS;
  }

  canHandle(method: string): boolean {
    if (this.enableFs && (method === 'fs/read_text_file' || method === 'fs/write_text_file')) {
      return true;
    }
    if (
      this.enableTerminal
      && (
        method === 'terminal/create'
        || method === 'terminal/output'
        || method === 'terminal/wait_for_exit'
        || method === 'terminal/kill'
        || method === 'terminal/release'
      )
    ) {
      return true;
    }
    return false;
  }

  async handleRequest(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    if (!this.canHandle(method)) {
      throw new AcpRpcError(-32601, `Host capability not enabled or unknown method: ${method}`);
    }

    const record = readObjectRecord(params) ?? {};
    switch (method) {
      case 'fs/read_text_file':
        return this.readTextFile(record);
      case 'fs/write_text_file':
        return this.writeTextFile(record);
      case 'terminal/create':
        return this.createTerminal(record);
      case 'terminal/output':
        return this.getTerminalOutput(record);
      case 'terminal/wait_for_exit':
        return this.waitForTerminalExit(record, signal);
      case 'terminal/kill':
        return this.killTerminal(record);
      case 'terminal/release':
        return this.releaseTerminal(record);
      default:
        throw new AcpRpcError(-32601, `Method not found: ${method}`);
    }
  }

  async disposeAll(): Promise<void> {
    const entries = [...this.terminals.values()];
    this.terminals.clear();
    await Promise.all(
      entries.map(async (entry) => {
        entry.released = true;
        await killSpawnedProcessTree(entry.child, { graceMs: this.killGraceMs });
      }),
    );
  }

  private getResolvedRoots(): Promise<{ writableRoots: string[]; readableRoots: string[] }> {
    if (!this.resolvedRootsPromise) {
      this.resolvedRootsPromise = (async () => {
        const writableRoots: string[] = [];
        for (const candidate of [this.workspaceRoot, ...this.additionalDirectories]) {
          const resolved = await realpath(candidate).catch(() => path.resolve(candidate));
          if (!writableRoots.includes(resolved)) {
            writableRoots.push(resolved);
          }
        }
        const readableRoots = [...writableRoots];
        const assetsReal = await realpath(this.readOnlyAssetsDir).catch(() => null);
        if (assetsReal && !readableRoots.includes(assetsReal)) {
          readableRoots.push(assetsReal);
        }
        return { writableRoots, readableRoots };
      })();
    }
    return this.resolvedRootsPromise;
  }

  private async resolveAllowedReadPath(rawPath: string): Promise<string> {
    if (!rawPath || typeof rawPath !== 'string') {
      throw new AcpRpcError(-32602, 'Invalid path parameter');
    }
    const candidate = path.isAbsolute(rawPath)
      ? path.resolve(rawPath)
      : path.resolve(this.workspaceRoot, rawPath);

    let realTarget: string;
    try {
      realTarget = await realpath(candidate);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        throw new AcpRpcError(-32602, `File not found: ${rawPath}`);
      }
      throw new AcpRpcError(-32602, `Cannot access path: ${rawPath}`);
    }

    const { readableRoots } = await this.getResolvedRoots();
    const allowed = readableRoots.some((root) => isPathInsideDirectory(root, realTarget, true));
    if (!allowed) {
      throw new AcpRpcError(-32602, 'Path outside session workspace');
    }
    return realTarget;
  }

  private async resolveAllowedWritePath(rawPath: string): Promise<string> {
    if (!rawPath || typeof rawPath !== 'string') {
      throw new AcpRpcError(-32602, 'Invalid path parameter');
    }
    const candidate = path.isAbsolute(rawPath)
      ? path.resolve(rawPath)
      : path.resolve(this.workspaceRoot, rawPath);

    const { writableRoots } = await this.getResolvedRoots();

    // If the target itself already exists (including as a symlink), resolve it directly.
    const existingLstat = await lstat(candidate).catch(() => null);
    if (existingLstat) {
      const realTarget = await realpath(candidate).catch(() => null);
      if (!realTarget || !writableRoots.some((root) => isPathInsideDirectory(root, realTarget, true))) {
        throw new AcpRpcError(-32602, 'Path outside session workspace');
      }
      return realTarget;
    }

    // Walk up to the nearest existing ancestor directory and verify realpath containment.
    let ancestor = path.dirname(candidate);
    const missingSegments: string[] = [path.basename(candidate)];
    while (true) {
      const ancestorStat = await lstat(ancestor).catch(() => null);
      if (ancestorStat) {
        break;
      }
      const parent = path.dirname(ancestor);
      if (parent === ancestor) {
        throw new AcpRpcError(-32602, 'Path outside session workspace');
      }
      missingSegments.unshift(path.basename(ancestor));
      ancestor = parent;
    }

    const realAncestor = await realpath(ancestor).catch(() => null);
    if (!realAncestor || !writableRoots.some((root) => isPathInsideDirectory(root, realAncestor, true))) {
      throw new AcpRpcError(-32602, 'Path outside session workspace');
    }

    const resolvedTarget = path.resolve(realAncestor, ...missingSegments);
    if (!writableRoots.some((root) => isPathInsideDirectory(root, resolvedTarget, true))) {
      throw new AcpRpcError(-32602, 'Path outside session workspace');
    }
    return resolvedTarget;
  }

  private async readTextFile(params: Record<string, unknown>): Promise<{ content: string }> {
    const filePath = await this.resolveAllowedReadPath(String(params.path ?? ''));
    const info = await stat(filePath);
    if (!info.isFile()) {
      throw new AcpRpcError(-32602, 'Target path is not a file');
    }
    if (info.size > this.maxFsBytes) {
      throw new AcpRpcError(-32602, `File size (${info.size}) exceeds ${this.maxFsBytes} byte limit`);
    }

    let content = await readFile(filePath, 'utf8');

    const lineParam = typeof params.line === 'number' && Number.isFinite(params.line)
      ? Math.max(1, Math.floor(params.line))
      : undefined;
    const limitParam = typeof params.limit === 'number' && Number.isFinite(params.limit)
      ? Math.max(0, Math.floor(params.limit))
      : undefined;

    if (lineParam !== undefined || limitParam !== undefined) {
      const lines = content.split(/\r?\n/);
      const startIdx = (lineParam ?? 1) - 1;
      const sliced = limitParam !== undefined
        ? lines.slice(startIdx, startIdx + limitParam)
        : lines.slice(startIdx);
      content = sliced.join('\n');
    }

    return { content };
  }

  private async writeTextFile(params: Record<string, unknown>): Promise<Record<string, never>> {
    if (typeof params.content !== 'string') {
      throw new AcpRpcError(-32602, 'Invalid content parameter');
    }
    const byteLength = Buffer.byteLength(params.content, 'utf8');
    if (byteLength > this.maxFsBytes) {
      throw new AcpRpcError(-32602, `Content size (${byteLength}) exceeds ${this.maxFsBytes} byte limit`);
    }

    const targetPath = await this.resolveAllowedWritePath(String(params.path ?? ''));
    await mkdir(path.dirname(targetPath), { recursive: true });

    // Re-verify parent directory realpath after mkdir before writing.
    const { writableRoots } = await this.getResolvedRoots();
    const realParent = await realpath(path.dirname(targetPath));
    if (!writableRoots.some((root) => isPathInsideDirectory(root, realParent, true))) {
      throw new AcpRpcError(-32602, 'Path outside session workspace');
    }

    await writeFile(path.join(realParent, path.basename(targetPath)), params.content, 'utf8');
    return {};
  }

  private async createTerminal(params: Record<string, unknown>): Promise<{ terminalId: string }> {
    const activeCount = [...this.terminals.values()].filter((t) => !t.released).length;
    if (activeCount >= this.maxTerminals) {
      throw new AcpRpcError(
        -32602,
        `Active terminal limit (${this.maxTerminals}) reached for session`,
      );
    }

    const command = typeof params.command === 'string' ? params.command.trim() : '';
    if (!command) {
      throw new AcpRpcError(-32602, 'terminal/create requires a non-empty command');
    }

    const args = Array.isArray(params.args)
      ? params.args.filter((item): item is string => typeof item === 'string')
      : [];

    const rawCwd = typeof params.cwd === 'string' && params.cwd.trim()
      ? params.cwd
      : this.workspaceRoot;
    const realCwd = await this.resolveAllowedWritePath(rawCwd);
    const cwdStat = await stat(realCwd).catch(() => null);
    if (!cwdStat?.isDirectory()) {
      throw new AcpRpcError(-32602, 'Terminal cwd does not exist or is not a directory');
    }

    const sanitizedEnv: NodeJS.ProcessEnv = { ...stripServerInternalEnv(process.env) };
    if (Array.isArray(params.env)) {
      for (const entry of params.env) {
        const rec = readObjectRecord(entry);
        if (
          typeof rec?.name === 'string'
          && typeof rec?.value === 'string'
          && !isServerInternalEnvKey(rec.name)
        ) {
          sanitizedEnv[rec.name] = rec.value;
        }
      }
    } else if (params.env && typeof params.env === 'object') {
      for (const [key, value] of Object.entries(params.env as Record<string, unknown>)) {
        if (typeof value === 'string' && !isServerInternalEnvKey(key)) {
          sanitizedEnv[key] = value;
        }
      }
    }

    const requestedLimit = typeof params.outputByteLimit === 'number' && params.outputByteLimit > 0
      ? Math.floor(params.outputByteLimit)
      : this.maxTerminalOutputBytes;
    const outputByteLimit = Math.min(requestedLimit, this.maxTerminalOutputBytes);

    const child = spawn(command, args, {
      cwd: realCwd,
      env: sanitizedEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      detached: process.platform !== 'win32',
      windowsHide: true,
    });

    const terminalId = `acp_term_${randomUUID()}`;
    let resolveExit!: (result: { exitCode: number | null; signal: NodeJS.Signals | null }) => void;
    const exitPromise = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      resolveExit = resolve;
    });

    const terminal: ManagedTerminal = {
      id: terminalId,
      child,
      outputChunks: [],
      outputBytes: 0,
      outputByteLimit,
      truncated: false,
      exitCode: null,
      signal: null,
      exited: false,
      exitPromise,
      released: false,
    };

    const appendOutput = (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      if (buf.length === 0) {
        return;
      }
      terminal.outputChunks.push(buf);
      terminal.outputBytes += buf.length;
      if (terminal.outputBytes > terminal.outputByteLimit) {
        terminal.truncated = true;
        const combined = Buffer.concat(terminal.outputChunks, terminal.outputBytes);
        const trimmed = trimBufferTailUtf8Safe(combined, terminal.outputByteLimit);
        terminal.outputChunks = [trimmed];
        terminal.outputBytes = trimmed.length;
      }
    };

    child.stdout?.on('data', appendOutput);
    child.stderr?.on('data', appendOutput);

    child.once('error', (error) => {
      appendOutput(`\n[terminal error] ${error.message}\n`);
      if (!terminal.exited) {
        terminal.exited = true;
        terminal.exitCode = 1;
        resolveExit({ exitCode: 1, signal: null });
      }
    });

    child.once('close', (code, signal) => {
      if (!terminal.exited) {
        terminal.exited = true;
        terminal.exitCode = code;
        terminal.signal = signal;
        resolveExit({ exitCode: code, signal });
      }
    });

    this.terminals.set(terminalId, terminal);
    return { terminalId };
  }

  private getTerminal(params: Record<string, unknown>): ManagedTerminal {
    const id = typeof params.terminalId === 'string' ? params.terminalId : '';
    const terminal = this.terminals.get(id);
    if (!terminal || terminal.released) {
      throw new AcpRpcError(-32602, `Unknown terminalId: ${id}`);
    }
    return terminal;
  }

  private getTerminalOutput(params: Record<string, unknown>): {
    output: string;
    truncated: boolean;
    exitStatus?: { exitCode: number | null; signal: NodeJS.Signals | null };
  } {
    const terminal = this.getTerminal(params);
    const output = terminal.outputBytes > 0
      ? Buffer.concat(terminal.outputChunks, terminal.outputBytes).toString('utf8')
      : '';
    return {
      output,
      truncated: terminal.truncated,
      ...(terminal.exited
        ? { exitStatus: { exitCode: terminal.exitCode, signal: terminal.signal } }
        : {}),
    };
  }

  private async waitForTerminalExit(
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }> {
    const terminal = this.getTerminal(params);
    if (terminal.exited) {
      return { exitCode: terminal.exitCode, signal: terminal.signal };
    }
    if (!signal) {
      return terminal.exitPromise;
    }

    return new Promise((resolve, reject) => {
      const onAbort = () => {
        reject(new AcpRpcError(-32800, 'terminal/wait_for_exit cancelled'));
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      void terminal.exitPromise.then((res) => {
        signal.removeEventListener('abort', onAbort);
        resolve(res);
      });
    });
  }

  private async killTerminal(params: Record<string, unknown>): Promise<Record<string, never>> {
    const terminal = this.getTerminal(params);
    await killSpawnedProcessTree(terminal.child, { graceMs: this.killGraceMs });
    return {};
  }

  private async releaseTerminal(params: Record<string, unknown>): Promise<Record<string, never>> {
    const id = typeof params.terminalId === 'string' ? params.terminalId : '';
    const terminal = this.terminals.get(id);
    if (!terminal) {
      return {};
    }
    terminal.released = true;
    this.terminals.delete(id);
    await killSpawnedProcessTree(terminal.child, { graceMs: this.killGraceMs });
    return {};
  }
}

/**
 * Slices the trailing `maxBytes` of a UTF-8 buffer without splitting a
 * multi-byte UTF-8 sequence at the leading boundary.
 */
function trimBufferTailUtf8Safe(buffer: Buffer, maxBytes: number): Buffer {
  if (buffer.length <= maxBytes) {
    return buffer;
  }
  let start = buffer.length - maxBytes;
  // Advance past UTF-8 continuation bytes (0b10xxxxxx).
  while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) {
    start += 1;
  }
  return buffer.subarray(start);
}

import type { ChildProcess } from 'node:child_process';

import spawn from 'cross-spawn';

import type { AcpDialect } from '../dialects/acp-dialect.js';
import {
  ACP_HANDSHAKE_TIMEOUT_MS,
  ACP_PROTOCOL_VERSION,
  AcpClient,
  type AcpClientCapabilities,
  type AcpInitializeResult,
} from '../transport/acp-client.js';
import { AcpAgentExitedError } from '../transport/acp-errors.js';
import { AcpJsonRpcPeer, type AcpPeerLimits } from '../transport/acp-json-rpc-peer.js';
import { killSpawnedProcessTree } from '../transport/acp-workspace-capabilities.js';

import type { AcpGuardedServer } from './acp-retirement-guard.js';
import type { AcpLaunchSpec } from './acp-server-key.js';
import { AcpSharedServerSessionRouter } from './acp-session-router.js';
import type { AcpSharedServerLease } from './acp-shared-server-lease.js';

const MAX_STDERR_TAIL_BYTES = 16 * 1024;
const DEFAULT_KILL_GRACE_MS = 3_000;
const STOP_CONFIRM_EXTRA_MS = 5_000;
const STDOUT_DRAIN_WAIT_MS = 250;

export type AcpSharedServerOptions = {
  clientVersion?: string;
  handshakeTimeoutMs?: number;
  killGraceMs?: number;
  peerLimits?: AcpPeerLimits;
  onUnexpectedExit?: (server: AcpSharedServer, error: AcpAgentExitedError) => void;
  onWarning?: (message: string) => void;
};

/**
 * Builds the `initialize.clientCapabilities` object from dialect settings.
 * Host `fs/*` and `terminal/*` default to `false` unless explicitly opted in.
 */
export function buildAcpClientCapabilities(dialect: AcpDialect): AcpClientCapabilities {
  const dc = dialect.clientCapabilities;
  const capabilities: AcpClientCapabilities = {
    fs: {
      readTextFile: dc?.enableHostFs === true,
      writeTextFile: dc?.enableHostFs === true,
    },
    terminal: dc?.enableHostTerminal === true,
  };
  if (dc?.elicitationForm === true) {
    capabilities.elicitation = { form: true };
  }
  if (dc?.meta && Object.keys(dc.meta).length > 0) {
    capabilities._meta = { ...dc.meta };
  }
  return capabilities;
}

/**
 * Manages one pooled ACP stdio child process, its `AcpJsonRpcPeer`,
 * `AcpClient`, `AcpSharedServerSessionRouter`, idempotent `initialize` cache,
 * and confirmed OS process-tree shutdown.
 */
export class AcpSharedServer implements AcpGuardedServer {
  readonly spec: AcpLaunchSpec;
  readonly dialect: AcpDialect;
  readonly peer: AcpJsonRpcPeer;
  readonly client: AcpClient;
  readonly router: AcpSharedServerSessionRouter;
  readonly startedAt: number;

  private readonly child: ChildProcess;
  private readonly clientVersion: string;
  private readonly handshakeTimeoutMs: number;
  private readonly killGraceMs: number;
  private readonly onUnexpectedExit?: (server: AcpSharedServer, error: AcpAgentExitedError) => void;

  private readonly leases = new Set<AcpSharedServerLease>();
  private readonly stderrChunks: Buffer[] = [];
  private stderrBytes = 0;

  private initializePromise: Promise<AcpInitializeResult> | null = null;
  private initializeInFlight = false;
  private readonly authPromises = new Map<string, Promise<Record<string, unknown>>>();

  private stopping = false;
  private stopPromise: Promise<void> | null = null;
  private osExited = false;
  private exitHandled = false;
  private exitError: AcpAgentExitedError | null = null;
  private resolveOsExit!: () => void;
  private readonly osExitPromise: Promise<void>;

  lastAuthUrl: string | null = null;

  constructor(
    spec: AcpLaunchSpec,
    dialect: AcpDialect,
    options: AcpSharedServerOptions = {},
  ) {
    this.spec = spec;
    this.dialect = dialect;
    this.startedAt = Date.now();
    this.clientVersion = options.clientVersion ?? '0.4.27';
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? ACP_HANDSHAKE_TIMEOUT_MS;
    this.killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    this.onUnexpectedExit = options.onUnexpectedExit;

    this.osExitPromise = new Promise<void>((resolve) => {
      this.resolveOsExit = resolve;
    });

    this.child = spawn(spec.resolvedBinary, spec.args, {
      cwd: spec.spawnCwd,
      env: spec.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      detached: process.platform !== 'win32',
      windowsHide: true,
    });

    if (!this.child.stdout || !this.child.stdin) {
      throw new Error(`Failed to open stdio pipes for ACP server "${dialect.id}"`);
    }

    this.peer = new AcpJsonRpcPeer(
      { input: this.child.stdout, output: this.child.stdin },
      options.peerLimits,
    );

    this.client = new AcpClient(this.peer, {
      handshakeTimeoutMs: this.handshakeTimeoutMs,
      onWarning: options.onWarning,
    });

    this.router = new AcpSharedServerSessionRouter();

    this.peer.onNotification((method, params) => {
      this.router.routeNotification(method, params);
    });

    this.peer.setRequestHandler((method, params, context) =>
      this.router.routeRequest(method, params, context),
    );

    this.peer.onOtherLine((line) => {
      const parsed = this.dialect.parseBannerLine?.(line);
      if (parsed?.authUrl) {
        this.lastAuthUrl = parsed.authUrl;
      }
    });

    this.child.stderr?.on('data', (chunk: Buffer | string) => {
      this.appendStderr(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    });

    let stdoutClosed = false;
    const markStdoutClosed = () => {
      stdoutClosed = true;
    };
    this.child.stdout.once('end', markStdoutClosed);
    this.child.stdout.once('close', markStdoutClosed);

    const finalizeExit = (code: number | null, signal: NodeJS.Signals | null, spawnErr?: Error) => {
      if (this.exitHandled) {
        return;
      }
      this.exitHandled = true;
      this.osExited = true;

      const waitStdout = stdoutClosed
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) {
              return;
            }
            settled = true;
            clearTimeout(timer);
            this.child.stdout?.off('end', finish);
            this.child.stdout?.off('close', finish);
            resolve();
          };
          const timer = setTimeout(finish, STDOUT_DRAIN_WAIT_MS);
          timer.unref?.();
          this.child.stdout?.once('end', finish);
          this.child.stdout?.once('close', finish);
        });

      void waitStdout.then(() => {
        const stderrTail = this.getStderrTail();
        const reasonText = spawnErr
          ? `ACP agent "${dialect.id}" failed to start: ${spawnErr.message}`
          : `ACP agent "${dialect.id}" exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`;
        const exitedError = new AcpAgentExitedError(reasonText, code, signal, stderrTail);
        this.exitError = exitedError;

        this.peer.close(exitedError);
        this.router.clear();

        for (const lease of [...this.leases]) {
          lease.notifyServerExited(exitedError);
        }

        this.resolveOsExit();

        if (!this.stopping) {
          this.onUnexpectedExit?.(this, exitedError);
        }
      });
    };

    this.child.once('error', (error) => {
      finalizeExit(null, null, error);
    });

    this.child.once('exit', (code, signal) => {
      finalizeExit(code, signal);
    });
  }

  get poolKey(): string {
    return this.spec.poolKey;
  }

  get dialectId(): string {
    return this.spec.dialectId;
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get leaseCount(): number {
    return this.leases.size;
  }

  get isExited(): boolean {
    return this.osExited;
  }

  get isStopping(): boolean {
    return this.stopping;
  }

  get isHealthy(): boolean {
    return !this.osExited && !this.stopping && !this.peer.isClosed;
  }

  get isInitializeInFlight(): boolean {
    return this.initializeInFlight;
  }

  get lastExitError(): AcpAgentExitedError | null {
    return this.exitError;
  }

  getStderrTail(): string {
    if (this.stderrBytes === 0) {
      return '';
    }
    return Buffer.concat(this.stderrChunks, this.stderrBytes).toString('utf8');
  }

  attachLease(lease: AcpSharedServerLease): void {
    this.leases.add(lease);
  }

  detachLease(lease: AcpSharedServerLease): void {
    this.leases.delete(lease);
  }

  initialize(signal?: AbortSignal): Promise<AcpInitializeResult> {
    if (this.initializePromise) {
      return this.initializePromise;
    }

    this.initializeInFlight = true;
    const promise = this.client
      .initialize(
        {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientInfo: { name: 'codey-cloudcli', version: this.clientVersion },
          clientCapabilities: buildAcpClientCapabilities(this.dialect),
        },
        { timeoutMs: this.handshakeTimeoutMs, signal },
      )
      .then(
        (result) => {
          this.initializeInFlight = false;
          return result;
        },
        (error) => {
          this.initializeInFlight = false;
          this.initializePromise = null;
          throw error;
        },
      );

    this.initializePromise = promise;
    return promise;
  }

  authenticate(methodId: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const cached = this.authPromises.get(methodId);
    if (cached) {
      return cached;
    }
    const promise = this.client.authenticate({ methodId }, { signal }).catch((error) => {
      this.authPromises.delete(methodId);
      throw error;
    });
    this.authPromises.set(methodId, promise);
    return promise;
  }

  /**
   * Stops the OS process tree and awaits confirmed OS root process exit.
   * Rejects if the process still refuses to exit after SIGKILL escalation.
   */
  stop(): Promise<void> {
    if (this.osExited) {
      return this.osExitPromise;
    }
    if (this.stopPromise) {
      return this.stopPromise;
    }

    this.stopping = true;
    const stopError = new AcpAgentExitedError(
      `ACP agent "${this.dialect.id}" stopped by pool`,
      null,
      'SIGTERM',
      this.getStderrTail(),
    );
    this.peer.close(stopError);

    try {
      this.child.stdin?.end();
    } catch {
      // Ignore already-closed stdin.
    }

    const run = (async () => {
      await killSpawnedProcessTree(this.child, { graceMs: this.killGraceMs });

      let timedOut = false;
      await Promise.race([
        this.osExitPromise,
        new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            timedOut = true;
            resolve();
          }, STOP_CONFIRM_EXTRA_MS);
          timer.unref?.();
        }),
      ]);

      if (timedOut && !this.osExited) {
        this.stopPromise = null;
        throw new Error(`ACP agent "${this.dialect.id}" (pid=${this.child.pid ?? 'unknown'}) did not exit`);
      }
    })();

    this.stopPromise = run;
    return run;
  }

  /** Synchronous last-resort kill for Node `process.on('exit')` hooks. */
  killSync(): void {
    const pid = this.child.pid;
    if (!pid || this.osExited || this.child.exitCode !== null || this.child.signalCode !== null) {
      return;
    }
    if (process.platform === 'win32') {
      try {
        this.child.kill('SIGKILL');
      } catch {
        // Ignore.
      }
      return;
    }
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // Already gone.
      }
    }
  }

  private appendStderr(chunk: Buffer): void {
    if (chunk.length === 0) {
      return;
    }
    this.stderrChunks.push(chunk);
    this.stderrBytes += chunk.length;
    while (this.stderrBytes > MAX_STDERR_TAIL_BYTES && this.stderrChunks.length > 0) {
      const oldest = this.stderrChunks[0];
      if (this.stderrBytes - oldest.length >= MAX_STDERR_TAIL_BYTES) {
        this.stderrChunks.shift();
        this.stderrBytes -= oldest.length;
      } else {
        const excess = this.stderrBytes - MAX_STDERR_TAIL_BYTES;
        this.stderrChunks[0] = oldest.subarray(excess);
        this.stderrBytes -= excess;
      }
    }
  }
}

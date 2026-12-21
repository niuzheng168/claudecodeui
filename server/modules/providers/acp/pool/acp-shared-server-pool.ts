import type { AcpDialect } from '../dialects/acp-dialect.js';
import type { AcpPeerLimits } from '../transport/acp-json-rpc-peer.js';

import { AcpServerRetirementGuard } from './acp-retirement-guard.js';
import {
  buildAcpLaunchSpec,
  DEFAULT_IDLE_TTL_MS,
  type AcpLaunchSpec,
} from './acp-server-key.js';
import { AcpSharedServer } from './acp-shared-server.js';
import { AcpSharedServerLease } from './acp-shared-server-lease.js';

export const DEFAULT_MAX_CONCURRENT_STARTS = 4;
const MAX_OPEN_RETRIES = 6;

export type AcpOpenServerInput = {
  dialect: AcpDialect;
  cwd: string;
  additionalDirs?: string[];
  permissionMode?: string;
  signal?: AbortSignal;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
};

export type AcpSharedServerPoolOptions = {
  defaultIdleTtlMs?: number;
  maxConcurrentStarts?: number;
  handshakeTimeoutMs?: number;
  killGraceMs?: number;
  clientVersion?: string;
  peerLimits?: AcpPeerLimits;
  installExitHook?: boolean;
  onWarning?: (message: string) => void;
};

export type AcpPoolServerStatus = {
  poolKey: string;
  dialectId: string;
  accountKey: string;
  cwdScopeKey: string | null;
  pid: number | undefined;
  leases: number;
  state: 'active' | 'draining' | 'retired';
  startedAt: number;
};

type PendingStart = {
  key: string;
  dialectId: string;
  spec: AcpLaunchSpec;
  waiters: number;
  retired: boolean;
  promise: Promise<AcpSharedServer>;
};

/**
 * Shared ACP stdio server pool with deterministic SHA-256 keying, coalesced
 * concurrent cold starts, idle TTL reaping, and `AcpServerRetirementGuard`
 * protection against dual-instance exit races.
 */
export class AcpSharedServerPool {
  private readonly defaultIdleTtlMs: number;
  private readonly maxConcurrentStarts: number;
  private readonly handshakeTimeoutMs?: number;
  private readonly killGraceMs?: number;
  private readonly clientVersion?: string;
  private readonly peerLimits?: AcpPeerLimits;
  private readonly onWarning?: (message: string) => void;

  private readonly servers = new Map<string, AcpSharedServer>();
  private readonly starting = new Map<string, PendingStart>();
  private readonly idleTimers = new Map<AcpSharedServer, ReturnType<typeof setTimeout>>();
  private readonly allLiveServers = new Set<AcpSharedServer>();
  private readonly guard = new AcpServerRetirementGuard();

  private activeStarts = 0;
  private readonly startQueue: Array<() => void> = [];
  private closed = false;
  private readonly exitListener: (() => void) | null = null;

  constructor(options: AcpSharedServerPoolOptions = {}) {
    this.defaultIdleTtlMs = options.defaultIdleTtlMs ?? DEFAULT_IDLE_TTL_MS;
    this.maxConcurrentStarts = Math.max(1, options.maxConcurrentStarts ?? DEFAULT_MAX_CONCURRENT_STARTS);
    this.handshakeTimeoutMs = options.handshakeTimeoutMs;
    this.killGraceMs = options.killGraceMs;
    this.clientVersion = options.clientVersion;
    this.peerLimits = options.peerLimits;
    this.onWarning = options.onWarning;

    if (options.installExitHook !== false) {
      this.exitListener = () => {
        for (const server of this.allLiveServers) {
          server.killSync();
        }
      };
      process.on('exit', this.exitListener);
    }
  }

  get activeServerCount(): number {
    return this.servers.size;
  }

  get retirementGuard(): AcpServerRetirementGuard {
    return this.guard;
  }

  /**
   * Acquires a lease on a pooled ACP server matching `(dialect, cwd, config)`.
   *
   * - `shared-multi-cwd`: reuses one server across workspaces.
   * - `per-cwd`: reuses one server per normalized project directory.
   * - `per-turn`: spawns a dedicated server stopped immediately upon release.
   */
  async open(input: AcpOpenServerInput): Promise<AcpSharedServerLease> {
    if (this.closed) {
      throw new Error('ACP shared server pool is closed');
    }

    const isPerTurn = input.dialect.poolPolicy.cwdScope === 'per-turn';

    for (let attempt = 0; attempt < MAX_OPEN_RETRIES; attempt += 1) {
      throwIfAborted(input.signal);

      const spec = await buildAcpLaunchSpec({
        dialect: input.dialect,
        cwd: input.cwd,
        additionalDirs: input.additionalDirs,
        permissionMode: input.permissionMode,
        homeDir: input.homeDir,
        env: input.env,
        defaultIdleTtlMs: this.defaultIdleTtlMs,
      });

      const openToken = this.guard.beginOpen({ key: spec.poolKey, dialectId: spec.dialectId });
      try {
        // Strictly wait for any retired/stopping server with the same poolKey to finish OS exit.
        await this.guard.awaitForKey(spec.poolKey, input.signal);

        if (openToken.retired) {
          continue;
        }

        // Fast path: reuse healthy existing server with capacity.
        if (!isPerTurn) {
          const existing = this.servers.get(spec.poolKey);
          if (existing && existing.isHealthy && existing.leaseCount < spec.maxSessionsPerServer) {
            this.cancelIdleTimer(existing);
            const lease = this.createLease(existing, input.dialect, false);
            if (openToken.retired) {
              lease.release();
              continue;
            }
            return lease;
          }
        }

        // Coalesce concurrent cold starts for the same poolKey.
        let pending = !isPerTurn ? this.starting.get(spec.poolKey) : undefined;
        if (pending && !pending.retired) {
          pending.waiters += 1;
        } else {
          pending = this.startNewServer(spec, input.dialect, isPerTurn);
          if (!isPerTurn) {
            this.starting.set(spec.poolKey, pending);
          }
        }

        let server: AcpSharedServer;
        try {
          server = await raceWithAbort(pending.promise, input.signal);
        } catch (error) {
          pending.waiters = Math.max(0, pending.waiters - 1);
          if (pending.waiters === 0) {
            pending.retired = true;
            if (!isPerTurn && this.starting.get(spec.poolKey) === pending) {
              this.starting.delete(spec.poolKey);
            }
          }
          throw error;
        }

        pending.waiters = Math.max(0, pending.waiters - 1);

        // If retired while starting (e.g. config changed mid-handshake), discard and loop.
        if (pending.retired || openToken.retired || !server.isHealthy) {
          if (server.leaseCount === 0 && !server.isExited) {
            void this.stopAndGuardServer(server);
          }
          continue;
        }

        // Re-check capacity in case many coalesced waiters raced.
        if (!isPerTurn && server.leaseCount >= spec.maxSessionsPerServer) {
          continue;
        }

        this.cancelIdleTimer(server);
        const lease = this.createLease(server, input.dialect, isPerTurn);
        if (openToken.retired) {
          lease.release();
          continue;
        }
        return lease;
      } finally {
        this.guard.endOpen(openToken);
      }
    }

    throw new Error(`ACP server open for "${input.dialect.id}" exceeded retry limit due to concurrent retirements`);
  }

  /**
   * Retires all active/starting servers matching `predicate`.
   *
   * - `drain`: healthy servers with active leases finish their in-flight turns
   *   and auto-stop on last release without blocking new launches.
   * - `guard`: servers are immediately stopped and block same-key opens until
   *   confirmed OS exit.
   */
  async retireMatching(
    predicate: (server: { poolKey: string; dialectId: string; spec: AcpLaunchSpec }) => boolean,
    mode: 'drain' | 'guard' = 'drain',
  ): Promise<void> {
    this.guard.invalidateActiveOpens((token) =>
      predicate({
        poolKey: token.key,
        dialectId: token.dialectId,
        spec: {
          poolKey: token.key,
          dialectId: token.dialectId,
          accountKey: '',
          launchFingerprint: '',
          cwdScopeKey: null,
          command: '',
          resolvedBinary: '',
          args: [],
          spawnCwd: '',
          env: {},
          configFingerprintPaths: [],
          idleTtlMs: this.defaultIdleTtlMs,
          maxSessionsPerServer: 1,
        },
      }),
    );

    for (const [key, pending] of [...this.starting]) {
      if (predicate({ poolKey: key, dialectId: pending.dialectId, spec: pending.spec })) {
        pending.retired = true;
        this.starting.delete(key);
      }
    }

    const stopTasks: Array<Promise<void>> = [];
    for (const [key, server] of [...this.servers]) {
      if (!predicate(server)) {
        continue;
      }
      this.servers.delete(key);
      this.cancelIdleTimer(server);

      if (mode === 'drain' && server.leaseCount > 0 && server.isHealthy) {
        this.guard.markDraining(server);
      } else {
        stopTasks.push(this.stopAndGuardServer(server));
      }
    }

    await Promise.all(stopTasks);
  }

  /**
   * Releases `lease` and stops its underlying server ONLY if no sibling leases
   * remain on that process. Returns `true` when the server was retired/stopped.
   */
  async retireIfSolo(lease: AcpSharedServerLease): Promise<boolean> {
    const server = lease.server;
    lease.release();

    if (server.leaseCount > 0) {
      return false;
    }

    if (this.servers.get(server.poolKey) === server) {
      this.servers.delete(server.poolKey);
    }
    this.cancelIdleTimer(server);
    await this.stopAndGuardServer(server);
    return true;
  }

  /** Gracefully stops all active, starting, draining, and retired servers. */
  async closeAll(): Promise<void> {
    this.closed = true;

    for (const timer of this.idleTimers.values()) {
      clearTimeout(timer);
    }
    this.idleTimers.clear();

    this.guard.invalidateActiveOpens(() => true);

    const pendingStarts = [...this.starting.values()];
    this.starting.clear();
    for (const pending of pendingStarts) {
      pending.retired = true;
    }

    const toStop = new Set<AcpSharedServer>(this.allLiveServers);
    this.servers.clear();

    // Wait for any in-flight starts to settle so newly spawned children are also stopped.
    await Promise.allSettled(
      pendingStarts.map(async (pending) => {
        try {
          const started = await pending.promise;
          toStop.add(started);
        } catch {
          // Failed start already cleaned up.
        }
      }),
    );

    await Promise.allSettled([...toStop].map((server) => this.stopAndGuardServer(server)));

    if (this.exitListener) {
      process.off('exit', this.exitListener);
    }
  }

  /** Alias for `closeAll()` used during graceful server shutdown. */
  async shutdownAll(): Promise<void> {
    return this.closeAll();
  }

  /** Returns current pool diagnostics for status routes and tests. */
  listStatus(): AcpPoolServerStatus[] {
    const rows: AcpPoolServerStatus[] = [];
    const seen = new Set<AcpSharedServer>();

    for (const server of this.servers.values()) {
      seen.add(server);
      rows.push(toServerStatus(server, 'active'));
    }
    for (const server of this.guard.getDrainingServers()) {
      const concrete = server as AcpSharedServer;
      if (!seen.has(concrete)) {
        seen.add(concrete);
        rows.push(toServerStatus(concrete, 'draining'));
      }
    }
    for (const server of this.guard.getRetiredServers()) {
      const concrete = server as AcpSharedServer;
      if (!seen.has(concrete)) {
        seen.add(concrete);
        rows.push(toServerStatus(concrete, 'retired'));
      }
    }
    return rows;
  }

  private startNewServer(
    spec: AcpLaunchSpec,
    dialect: AcpDialect,
    isPerTurn: boolean,
  ): PendingStart {
    const pending: PendingStart = {
      key: spec.poolKey,
      dialectId: spec.dialectId,
      spec,
      waiters: 1,
      retired: false,
      promise: Promise.resolve(null as unknown as AcpSharedServer),
    };

    pending.promise = (async () => {
      await this.acquireStartSlot();
      let server: AcpSharedServer | null = null;
      try {
        if (pending.retired || this.closed) {
          throw new Error(`ACP server start for "${dialect.id}" was cancelled before spawn`);
        }

        server = new AcpSharedServer(spec, dialect, {
          clientVersion: this.clientVersion,
          handshakeTimeoutMs: this.handshakeTimeoutMs,
          killGraceMs: this.killGraceMs,
          peerLimits: this.peerLimits,
          onWarning: this.onWarning,
          onUnexpectedExit: (exitedServer) => {
            this.handleUnexpectedServerExit(exitedServer);
          },
        });
        this.allLiveServers.add(server);

        await server.initialize();

        if (pending.retired || pending.waiters === 0 || this.closed) {
          void this.stopAndGuardServer(server);
          return server;
        }

        if (!isPerTurn) {
          this.servers.set(spec.poolKey, server);
        }
        return server;
      } catch (error) {
        if (server) {
          void this.stopAndGuardServer(server);
        }
        throw error;
      } finally {
        if (!isPerTurn && this.starting.get(spec.poolKey) === pending) {
          this.starting.delete(spec.poolKey);
        }
        this.releaseStartSlot();
      }
    })();

    // Prevent unhandled rejections if every waiter aborts before start settles.
    pending.promise.catch(() => {});

    return pending;
  }

  private createLease(
    server: AcpSharedServer,
    dialect: AcpDialect,
    isPerTurn: boolean,
  ): AcpSharedServerLease {
    const lease = new AcpSharedServerLease(server, dialect, {
      onRelease: (releasedLease) => {
        this.handleLeaseReleased(server, releasedLease, isPerTurn);
      },
      onRetireIfSolo: (targetLease) => this.retireIfSolo(targetLease),
    });
    server.attachLease(lease);
    return lease;
  }

  private handleLeaseReleased(
    server: AcpSharedServer,
    lease: AcpSharedServerLease,
    isPerTurn: boolean,
  ): void {
    server.detachLease(lease);

    if (server.leaseCount > 0) {
      return;
    }

    if (isPerTurn || this.closed || !server.isHealthy || server.isInitializeInFlight || this.guard.isDraining(server)) {
      if (this.servers.get(server.poolKey) === server) {
        this.servers.delete(server.poolKey);
      }
      this.cancelIdleTimer(server);
      void this.stopAndGuardServer(server);
      return;
    }

    // Active pooled server with 0 leases: schedule idle TTL reaping.
    this.scheduleIdleTimer(server);
  }

  private handleUnexpectedServerExit(server: AcpSharedServer): void {
    if (this.servers.get(server.poolKey) === server) {
      this.servers.delete(server.poolKey);
    }
    this.cancelIdleTimer(server);
    this.allLiveServers.delete(server);
    this.guard.markRetired(server);
    this.guard.clearExited(server);
  }

  private async stopAndGuardServer(server: AcpSharedServer): Promise<void> {
    this.cancelIdleTimer(server);
    if (this.servers.get(server.poolKey) === server) {
      this.servers.delete(server.poolKey);
    }
    this.guard.markRetired(server);

    try {
      await server.stop();
      this.allLiveServers.delete(server);
      this.guard.clearExited(server);
    } catch {
      if (server.isExited) {
        this.allLiveServers.delete(server);
        this.guard.clearExited(server);
      } else {
        this.guard.markStopFailed(server);
      }
    }
  }

  private scheduleIdleTimer(server: AcpSharedServer): void {
    this.cancelIdleTimer(server);
    const ttlMs = server.spec.idleTtlMs;
    if (ttlMs <= 0) {
      if (this.servers.get(server.poolKey) === server) {
        this.servers.delete(server.poolKey);
      }
      void this.stopAndGuardServer(server);
      return;
    }

    const timer = setTimeout(() => {
      this.idleTimers.delete(server);
      if (server.leaseCount > 0) {
        return;
      }
      if (this.servers.get(server.poolKey) === server) {
        this.servers.delete(server.poolKey);
      }
      void this.stopAndGuardServer(server);
    }, ttlMs);
    timer.unref?.();
    this.idleTimers.set(server, timer);
  }

  private cancelIdleTimer(server: AcpSharedServer): void {
    const existing = this.idleTimers.get(server);
    if (existing !== undefined) {
      clearTimeout(existing);
      this.idleTimers.delete(server);
    }
  }

  private acquireStartSlot(): Promise<void> {
    if (this.activeStarts < this.maxConcurrentStarts) {
      this.activeStarts += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.startQueue.push(() => {
        this.activeStarts += 1;
        resolve();
      });
    });
  }

  private releaseStartSlot(): void {
    this.activeStarts = Math.max(0, this.activeStarts - 1);
    const next = this.startQueue.shift();
    if (next) {
      next();
    }
  }
}

function toServerStatus(
  server: AcpSharedServer,
  state: 'active' | 'draining' | 'retired',
): AcpPoolServerStatus {
  return {
    poolKey: server.poolKey,
    dialectId: server.dialectId,
    accountKey: server.spec.accountKey,
    cwdScopeKey: server.spec.cwdScopeKey,
    pid: server.pid,
    leases: server.leaseCount,
    state,
    startedAt: server.startedAt,
  };
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError(signal);
  }
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    return Promise.reject(createAbortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(createAbortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function createAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  const error = new Error(typeof signal.reason === 'string' ? signal.reason : 'Aborted');
  error.name = 'AbortError';
  return error;
}

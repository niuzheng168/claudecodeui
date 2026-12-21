import type { AcpDialect } from '../dialects/acp-dialect.js';
import type {
  AcpClient,
  AcpInitializeResult,
  AcpMcpServer,
  AcpPromptBlock,
  AcpPromptResult,
  AcpSessionConfigOption,
  AcpSessionOpenResult,
} from '../transport/acp-client.js';
import type { AcpRequestOptions } from '../transport/acp-json-rpc-peer.js';

import type { AcpSessionRouteTarget } from './acp-session-router.js';
import type { AcpSharedServer } from './acp-shared-server.js';

export type AcpLeaseCallbacks = {
  onRelease(lease: AcpSharedServerLease): void;
  onRetireIfSolo(lease: AcpSharedServerLease): Promise<boolean>;
};

/**
 * Single-turn/session lease handle against a pooled `AcpSharedServer`.
 *
 * Releasing the lease returns the underlying stdio process to the pool rather
 * than terminating it (unless the dialect is `per-turn` or the server is
 * draining/unhealthy).
 */
export class AcpSharedServerLease {
  readonly server: AcpSharedServer;
  readonly dialect: AcpDialect;

  private readonly callbacks: AcpLeaseCallbacks;
  private readonly registeredSessionIds = new Set<string>();
  private readonly exitListeners = new Set<(error: Error) => void>();
  private released = false;

  constructor(
    server: AcpSharedServer,
    dialect: AcpDialect,
    callbacks: AcpLeaseCallbacks,
  ) {
    this.server = server;
    this.dialect = dialect;
    this.callbacks = callbacks;
  }

  get poolKey(): string {
    return this.server.poolKey;
  }

  get accountKey(): string {
    return this.server.spec.accountKey;
  }

  get client(): AcpClient {
    return this.server.client;
  }

  get isReleased(): boolean {
    return this.released;
  }

  get pid(): number | undefined {
    return this.server.pid;
  }

  get lastAuthUrl(): string | null {
    return this.server.lastAuthUrl;
  }

  initialize(signal?: AbortSignal): Promise<AcpInitializeResult> {
    this.assertActive();
    return this.server.initialize(signal);
  }

  authenticate(methodId: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    this.assertActive();
    return this.server.authenticate(methodId, signal);
  }

  beginSessionCreate(): () => void {
    this.assertActive();
    return this.server.router.beginSessionCreate();
  }

  registerSession(sessionId: string, target: AcpSessionRouteTarget): void {
    this.assertActive();
    this.registeredSessionIds.add(sessionId);
    this.server.router.register(sessionId, target);
  }

  unregisterSession(sessionId: string): void {
    this.registeredSessionIds.delete(sessionId);
    this.server.router.unregister(sessionId);
  }

  sessionNew(
    params: { cwd: string; mcpServers: AcpMcpServer[]; additionalDirectories?: string[] },
    options?: AcpRequestOptions,
  ): Promise<AcpSessionOpenResult> {
    this.assertActive();
    return this.server.client.sessionNew(params, options);
  }

  sessionLoad(
    params: { sessionId: string; cwd: string; mcpServers: AcpMcpServer[] },
    options?: AcpRequestOptions,
  ): Promise<AcpSessionOpenResult> {
    this.assertActive();
    return this.server.client.sessionLoad(params, options);
  }

  sessionResume(
    params: { sessionId: string; cwd: string; mcpServers: AcpMcpServer[] },
    options?: AcpRequestOptions,
  ): Promise<AcpSessionOpenResult> {
    this.assertActive();
    return this.server.client.sessionResume(params, options);
  }

  sessionPrompt(
    params: { sessionId: string; prompt: AcpPromptBlock[] },
    options?: AcpRequestOptions,
  ): Promise<AcpPromptResult> {
    this.assertActive();
    return this.server.client.sessionPrompt(params, options);
  }

  sessionCancel(params: { sessionId: string }): Promise<void> {
    return this.server.client.sessionCancel(params);
  }

  sessionSetMode(
    params: { sessionId: string; modeId: string },
    options?: AcpRequestOptions,
  ): Promise<unknown> {
    this.assertActive();
    return this.server.client.sessionSetMode(params, options);
  }

  sessionSetModel(
    params: { sessionId: string; modelId: string },
    options?: AcpRequestOptions,
  ): Promise<unknown> {
    this.assertActive();
    return this.server.client.sessionSetModel(params, options);
  }

  sessionSetConfigOption(
    params: { sessionId: string; configId: string; value: string },
    options?: AcpRequestOptions,
  ): Promise<{ configOptions?: AcpSessionConfigOption[] }> {
    this.assertActive();
    return this.server.client.sessionSetConfigOption(params, options);
  }

  sessionClose(
    params: { sessionId: string },
    options?: AcpRequestOptions,
  ): Promise<unknown> {
    return this.server.client.sessionClose(params, options);
  }

  sessionFork(
    params: { sessionId: string; cwd?: string },
    options?: AcpRequestOptions,
  ): Promise<{ sessionId: string }> {
    this.assertActive();
    return this.server.client.sessionFork(params, options);
  }

  onServerExited(listener: (error: Error) => void): () => void {
    this.exitListeners.add(listener);
    return () => {
      this.exitListeners.delete(listener);
    };
  }

  /** Internal hook called by `AcpSharedServer` when the child process exits unexpectedly. */
  notifyServerExited(error: Error): void {
    for (const listener of [...this.exitListeners]) {
      try {
        listener(error);
      } catch {
        // Isolate listener failures.
      }
    }
  }

  /** Idempotently releases this lease back to the pool. */
  release(): void {
    if (this.released) {
      return;
    }
    this.released = true;
    for (const sessionId of this.registeredSessionIds) {
      this.server.router.unregister(sessionId);
    }
    this.registeredSessionIds.clear();
    this.exitListeners.clear();
    this.callbacks.onRelease(this);
  }

  /**
   * Releases this lease and retires+kills the underlying server ONLY if no
   * sibling leases remain on it. Used when an aborted turn fails to settle.
   */
  retireIfSolo(): Promise<boolean> {
    return this.callbacks.onRetireIfSolo(this);
  }

  private assertActive(): void {
    if (this.released) {
      throw new Error('ACP server lease has already been released');
    }
  }
}

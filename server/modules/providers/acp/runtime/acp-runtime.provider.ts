import { readFile, stat } from 'node:fs/promises';
import os from 'node:os';

import {
  notifyRunFailed,
  notifyRunStopped,
} from '@/modules/notifications/index.js';
import {
  appendFilesInputTag,
  appendImagesInputTag,
  isAllowedImageSourcePath,
  normalizeAttachmentDescriptors,
  normalizeImageDescriptors,
  resolveImageAbsolutePath,
  resolveImageMediaType,
} from '@/shared/image-attachments.js';
import type { IProviderRuntime } from '@/shared/interfaces.js';
import type {
  AnyRecord,
  NormalizedMessage,
  ProviderAbortOptions,
  ProviderModelOption,
  ProviderModelsDefinition,
  ProviderRuntimeContext,
  ProviderRuntimePermissionGateway,
  ProviderRuntimeWriter,
  SideQuestionOutcome,
  SideQuestionRequest,
  SideQuestionSink,
} from '@/shared/types.js';
import {
  createCompleteMessage,
  createNormalizedMessage,
  errorMessage,
  probeCliVersion,
  readObjectRecord,
  SIDE_CONVERSATION_DEVELOPER_INSTRUCTIONS,
} from '@/shared/utils.js';

import type {
  AcpDialect,
  AcpMcpServer,
  AcpPromptBlock,
  AcpRawModelInfo,
  AcpSessionConfigOption,
  AcpSessionOpenResult,
} from '../dialects/acp-dialect.js';
import { resolveBinaryPath } from '../pool/acp-server-key.js';
import type { AcpSharedServerLease } from '../pool/acp-shared-server-lease.js';
import type { AcpSharedServerPool } from '../pool/acp-shared-server-pool.js';
import { AcpAgentError, isAcpAuthError } from '../transport/acp-errors.js';
import { AcpWorkspaceCapabilitiesHandler } from '../transport/acp-workspace-capabilities.js';

import {
  AcpMessageNormalizer,
  extractUsageFromRecord,
} from './acp-message-normalizer.js';
import { AcpPermissionBridge, type AcpPermissionBridgeOptions } from './acp-permission-bridge.js';
import { AcpTranscriptStore } from './acp-transcript-store.js';
import { AcpUsageStore } from './acp-usage-store.js';

const reportRunStopped = notifyRunStopped as (input: AnyRecord) => void;
const reportRunFailed = notifyRunFailed as (input: AnyRecord) => void;

const DEFAULT_SESSION_ABORT_TIMEOUT_MS = 5_000;
const MODEL_CATALOG_TTL_MS = 10 * 60_000;
const MAX_PROMPT_IMAGE_BYTES = 10 * 1024 * 1024;

type CachedCatalogEntry = {
  definition: ProviderModelsDefinition;
  observedAt: number;
};

/**
 * In-memory dynamic model catalog cache populated whenever an ACP session opens
 * and reports `configOptions` or `models.availableModels` (TTL 10 minutes).
 */
export class AcpDynamicModelCatalogCache {
  private readonly entries = new Map<string, CachedCatalogEntry>();

  private key(dialectId: string, accountKey: string): string {
    return `${dialectId}::${accountKey}`;
  }

  set(dialectId: string, accountKey: string, definition: ProviderModelsDefinition): void {
    this.entries.set(this.key(dialectId, accountKey), {
      definition,
      observedAt: Date.now(),
    });
  }

  get(dialectId: string, accountKey = 'default'): ProviderModelsDefinition | null {
    const entry = this.entries.get(this.key(dialectId, accountKey));
    if (!entry) {
      return null;
    }
    if (Date.now() - entry.observedAt > MODEL_CATALOG_TTL_MS) {
      this.entries.delete(this.key(dialectId, accountKey));
      return null;
    }
    return entry.definition;
  }

  invalidate(dialectId: string): void {
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(`${dialectId}::`)) {
        this.entries.delete(key);
      }
    }
  }
}

export type AcpRuntimeProviderOptions = {
  abortTimeoutMs?: number;
  permissionOptions?: AcpPermissionBridgeOptions;
  modelCatalogCache?: AcpDynamicModelCatalogCache;
  notifyOnRunEnd?: boolean;
};

type ActiveTurn = {
  appSessionId: string;
  providerSessionId: string | null;
  lease: AcpSharedServerLease | null;
  abortController: AbortController;
  aborted: boolean;
  settlePromise: Promise<void>;
  resolveSettle: () => void;
};

type CachedFallbackProbe = {
  binaryPath: string;
  mtimeMs: number;
  supported: boolean;
};

/**
 * Unified `IProviderRuntime` implementation driving any ACP v1 dialect through
 * `AcpSharedServerPool`.
 *
 * - Supports graceful fallback to a dialect's legacy runtime when local CLI
 *   does not support ACP or `transportOverrideEnv` forces `legacy`.
 * - Suppresses `session/load` history replay frames before the RPC resolves.
 * - Bridges interactive permissions and `AskUserQuestion` / `elicitation/create`
 *   through `AcpPermissionBridge` (`ProviderRuntimePermissionGateway`).
 * - Guarantees the Codey Exactly-One-Complete contract across normal completion,
 *   `chat.abort`, error, and unexpected child crash.
 */
export class AcpRuntimeProvider implements IProviderRuntime {
  readonly permissions: ProviderRuntimePermissionGateway;

  private readonly dialect: AcpDialect;
  private readonly pool: AcpSharedServerPool;
  private readonly transcriptStore: AcpTranscriptStore;
  private readonly usageStore: AcpUsageStore;
  private readonly permissionBridge: AcpPermissionBridge;
  private readonly modelCatalogCache: AcpDynamicModelCatalogCache;
  private readonly abortTimeoutMs: number;
  private readonly notifyOnRunEnd: boolean;

  private readonly activeTurns = new Map<string, ActiveTurn>();
  private fallbackProbeCache: CachedFallbackProbe | null = null;

  constructor(
    dialect: AcpDialect,
    pool: AcpSharedServerPool,
    transcriptStore: AcpTranscriptStore = new AcpTranscriptStore(),
    usageStore: AcpUsageStore = new AcpUsageStore(transcriptStore),
    options: AcpRuntimeProviderOptions = {},
  ) {
    this.dialect = dialect;
    this.pool = pool;
    this.transcriptStore = transcriptStore;
    this.usageStore = usageStore;
    this.permissionBridge = new AcpPermissionBridge(dialect, options.permissionOptions);
    const legacyPermissions = dialect.fallback?.legacyRuntime.permissions;
    this.permissions = legacyPermissions
      ? {
        resolve: (requestId, decision) => {
          this.permissionBridge.resolve(requestId, decision);
          legacyPermissions.resolve(requestId, decision);
        },
        listPending: (sessionId) => [
          ...this.permissionBridge.listPending(sessionId),
          ...legacyPermissions.listPending(sessionId),
        ],
      }
      : this.permissionBridge;
    this.modelCatalogCache = options.modelCatalogCache ?? new AcpDynamicModelCatalogCache();
    this.abortTimeoutMs = options.abortTimeoutMs ?? DEFAULT_SESSION_ABORT_TIMEOUT_MS;
    this.notifyOnRunEnd = options.notifyOnRunEnd !== false;
  }

  /** Returns whether ACP transport is currently active (vs legacy fallback). */
  async isUsingAcpTransport(): Promise<boolean> {
    const fallback = this.dialect.fallback;
    if (!fallback) {
      return true;
    }

    if (fallback.transportOverrideEnv) {
      const override = process.env[fallback.transportOverrideEnv]?.trim().toLowerCase();
      if (override === 'legacy') {
        return false;
      }
      if (override === 'acp') {
        return true;
      }
    }

    const homeDir = process.env.HOME || process.env.USERPROFILE || os.homedir();
    const installDirs = this.dialect.installDirectories?.({ homeDir, env: process.env }) ?? [];
    const binaryPath = await resolveBinaryPath(this.dialect.command, process.env, installDirs);
    const binStat = await stat(binaryPath).catch(() => null);
    const mtimeMs = binStat ? Math.trunc(binStat.mtimeMs) : -1;

    if (
      this.fallbackProbeCache
      && this.fallbackProbeCache.binaryPath === binaryPath
      && this.fallbackProbeCache.mtimeMs === mtimeMs
    ) {
      return this.fallbackProbeCache.supported;
    }

    const versionProbe = probeCliVersion(binaryPath);
    const supported = await fallback
      .probeAcpSupport({
        binaryPath,
        version: versionProbe.installed ? versionProbe.version : null,
      })
      .catch(() => false);

    this.fallbackProbeCache = { binaryPath, mtimeMs, supported };
    return supported;
  }

  getObservedModels(accountKey = 'default'): ProviderModelsDefinition | null {
    return this.modelCatalogCache.get(this.dialect.id, accountKey);
  }

  canInterrupt(sessionId: string): boolean {
    if (this.activeTurns.has(sessionId)) {
      return true;
    }
    return this.dialect.fallback?.legacyRuntime.canInterrupt?.(sessionId) ?? false;
  }

  async run(
    command: string,
    options: AnyRecord,
    writer: ProviderRuntimeWriter,
    context: ProviderRuntimeContext,
  ): Promise<unknown> {
    // 1. Legacy fallback gate.
    if (this.dialect.fallback && !(await this.isUsingAcpTransport())) {
      return this.dialect.fallback.legacyRuntime.run(command, options, writer, context);
    }

    const appSessionId = typeof options.sessionId === 'string' && options.sessionId
      ? options.sessionId
      : `acp_${Date.now()}`;
    const workingDir = (typeof options.cwd === 'string' && options.cwd)
      || (typeof options.projectPath === 'string' && options.projectPath)
      || process.cwd();
    const additionalDirs = Array.isArray(options.additionalDirectories)
      ? options.additionalDirectories.filter((d): d is string => typeof d === 'string')
      : undefined;
    const permissionMode = typeof options.permissionMode === 'string' && options.permissionMode
      ? options.permissionMode
      : this.dialect.capabilities.defaultPermissionMode;
    const requestedEffort = typeof options.effort === 'string' && options.effort
      ? options.effort
      : undefined;

    const existingProviderSessionId = context.resolveProviderSessionId(appSessionId);
    const resolvedModel = await context.resolveResumeModel(
      appSessionId,
      typeof options.model === 'string' ? options.model : undefined,
    );

    const abortController = new AbortController();
    let resolveSettle!: () => void;
    const settlePromise = new Promise<void>((resolve) => {
      resolveSettle = resolve;
    });

    const turn: ActiveTurn = {
      appSessionId,
      providerSessionId: existingProviderSessionId,
      lease: null,
      abortController,
      aborted: false,
      settlePromise,
      resolveSettle,
    };
    this.activeTurns.set(appSessionId, turn);

    const normalizer = new AcpMessageNormalizer(this.dialect, appSessionId);
    const workspaceCaps = new AcpWorkspaceCapabilitiesHandler({
      workspaceRoot: workingDir,
      additionalDirectories: additionalDirs,
      enableFs: this.dialect.clientCapabilities?.enableHostFs === true,
      enableTerminal: this.dialect.clientCapabilities?.enableHostTerminal === true,
    });

    let completeSent = false;
    const emitCompleteOnce = (exitCode: number, aborted: boolean) => {
      if (completeSent) {
        return;
      }
      completeSent = true;
      writer.send(
        createCompleteMessage({
          provider: this.dialect.id,
          sessionId: appSessionId,
          exitCode,
          aborted,
        }),
      );
    };

    let accumulatedAssistantText = '';
    let accumulatedThinkingText = '';
    const transcriptBuffer: NormalizedMessage[] = [];
    let observedConfigOptions: AcpSessionConfigOption[] = [];
    let observedRawModels: AcpRawModelInfo[] = [];
    let observedCurrentModeId: string | undefined;
    let lease: AcpSharedServerLease | null = null;
    let unregisterExitListener: (() => void) | null = null;
    let providerSessionId = existingProviderSessionId;

    const persistToCodeyJsonl = this.dialect.historyMode === 'codey-jsonl' || this.dialect.id === 'cursor';

    const handleSessionNotification = (method: string, params: unknown) => {
      const outcome = normalizer.handleNotification(method, params);
      if (outcome.assistantTextDelta) {
        accumulatedAssistantText += outcome.assistantTextDelta;
      }
      if (outcome.thinkingTextDelta) {
        accumulatedThinkingText += outcome.thinkingTextDelta;
      }
      if (outcome.currentModeId) {
        observedCurrentModeId = outcome.currentModeId;
      }
      if (outcome.configOptions) {
        observedConfigOptions = outcome.configOptions;
        this.recordObservedCatalog(lease?.accountKey ?? 'default', observedConfigOptions, observedRawModels);
      }
      if (outcome.usage) {
        this.usageStore.recordUsage(
          this.dialect.id,
          appSessionId,
          providerSessionId,
          outcome.usage,
          persistToCodeyJsonl,
        );
      }
      for (const msg of outcome.messages) {
        writer.send(msg);
      }
      if (persistToCodeyJsonl && outcome.transcriptMessages.length > 0) {
        transcriptBuffer.push(...outcome.transcriptMessages);
      }
    };

    const handleSessionRequest = async (
      method: string,
      params: unknown,
      reqCtx: { id: string | number; signal: AbortSignal },
    ): Promise<unknown> => {
      // Combine turn abort signal with incoming $/cancel_request signal.
      const combined = AbortSignal.any([abortController.signal, reqCtx.signal]);

      const permHandled = await this.permissionBridge.handleIncomingRequest(method, params, {
        appSessionId,
        providerSessionId,
        permissionMode,
        writer,
        signal: combined,
      });
      if (permHandled.handled) {
        return permHandled.result;
      }

      if (workspaceCaps.canHandle(method)) {
        return workspaceCaps.handleRequest(method, params, combined);
      }

      throw new AcpAgentError(-32601, `Unsupported client method: ${method}`);
    };

    let exitCode = 0;
    let turnError: Error | null = null;

    try {
      // 2. Acquire pooled server lease & idempotent initialize.
      lease = await this.pool.open({
        dialect: this.dialect,
        cwd: workingDir,
        additionalDirs,
        permissionMode,
        signal: abortController.signal,
      });
      turn.lease = lease;

      unregisterExitListener = lease.onServerExited((exitErr) => {
        if (!turn.aborted && !abortController.signal.aborted) {
          abortController.abort(exitErr);
        }
      });

      const initResult = await lease.initialize(abortController.signal);
      const mcpServers = normalizeMcpServersOption(options.mcpServers);

      // 3. Open or resume ACP session with early-notification buffering and replay gating.
      const openSession = async (): Promise<AcpSessionOpenResult> => {
        const endCreate = lease!.beginSessionCreate();
        try {
          let result: AcpSessionOpenResult;
          if (!providerSessionId) {
            result = await lease!.sessionNew(
              { cwd: workingDir, mcpServers, additionalDirectories: additionalDirs },
              { signal: abortController.signal },
            );
            providerSessionId = result.sessionId;
            turn.providerSessionId = providerSessionId;
            lease!.registerSession(providerSessionId, {
              onNotification: handleSessionNotification,
              onRequest: handleSessionRequest,
            });
            writer.setSessionId?.(providerSessionId);
            writer.send(
              createNormalizedMessage({
                kind: 'session_created',
                provider: this.dialect.id,
                sessionId: appSessionId,
                newSessionId: providerSessionId,
              }),
            );
          } else {
            const caps = initResult.agentCapabilities;
            const canLoad = caps?.loadSession === true;
            const canResume = caps?.sessionCapabilities?.resume != null;

            // Register before load/resume so replay frames route to normalizer while gated.
            normalizer.replayingHistory = true;
            lease!.registerSession(providerSessionId, {
              onNotification: handleSessionNotification,
              onRequest: handleSessionRequest,
            });

            try {
              if (canLoad) {
                result = await lease!.sessionLoad(
                  { sessionId: providerSessionId, cwd: workingDir, mcpServers },
                  { signal: abortController.signal },
                );
              } else if (canResume) {
                result = await lease!.sessionResume(
                  { sessionId: providerSessionId, cwd: workingDir, mcpServers },
                  { signal: abortController.signal },
                );
              } else {
                // Fallback when agent supports neither load nor resume: open fresh session.
                lease!.unregisterSession(providerSessionId);
                normalizer.replayingHistory = false;
                result = await lease!.sessionNew(
                  { cwd: workingDir, mcpServers, additionalDirectories: additionalDirs },
                  { signal: abortController.signal },
                );
                providerSessionId = result.sessionId;
                turn.providerSessionId = providerSessionId;
                lease!.registerSession(providerSessionId, {
                  onNotification: handleSessionNotification,
                  onRequest: handleSessionRequest,
                });
                writer.setSessionId?.(providerSessionId);
                writer.send(
                  createNormalizedMessage({
                    kind: 'session_created',
                    provider: this.dialect.id,
                    sessionId: appSessionId,
                    newSessionId: providerSessionId,
                  }),
                );
              }
            } finally {
              normalizer.replayingHistory = false;
            }
          }
          return result;
        } finally {
          endCreate();
        }
      };

      // Optional pre-session authentication when dialect requires it.
      if (this.dialect.authenticateBeforeSession && initResult.authMethods?.length) {
        const preAuthMethod = this.dialect.selectAuthMethod?.({
          advertised: initResult.authMethods.map((m) => m.id),
          env: process.env,
        });
        if (preAuthMethod) {
          await lease.authenticate(preAuthMethod, abortController.signal);
        }
      }

      let openResult: AcpSessionOpenResult;
      try {
        openResult = await openSession();
      } catch (error) {
        if (isAcpAuthError(error)) {
          const advertised = (error.authMethods.length > 0 ? error.authMethods : initResult.authMethods ?? [])
            .map((m) => m.id);
          const methodId = this.dialect.selectAuthMethod?.({ advertised, env: process.env });
          if (methodId) {
            await lease.authenticate(methodId, abortController.signal);
            openResult = await openSession();
          } else {
            throw error;
          }
        } else {
          throw error;
        }
      }

      observedConfigOptions = openResult.configOptions ?? observedConfigOptions;
      observedRawModels = openResult.models?.availableModels ?? [];
      observedCurrentModeId = openResult.modes?.currentModeId ?? observedCurrentModeId;
      this.recordObservedCatalog(lease.accountKey, observedConfigOptions, observedRawModels);

      // Persist user message to Codey JSONL store when Codey manages transcript fallback.
      if (persistToCodeyJsonl && command.trim().length > 0) {
        const userMsg = createNormalizedMessage({
          kind: 'text',
          provider: this.dialect.id,
          sessionId: appSessionId,
          role: 'user',
          content: command,
        });
        await this.transcriptStore.appendMessages(this.dialect.id, appSessionId, [userMsg]);
      }

      // 4. Apply permission mode, model, and reasoning effort.
      await this.applySessionControls({
        lease,
        providerSessionId: providerSessionId!,
        permissionMode,
        requestedModel: resolvedModel,
        requestedEffort,
        configOptions: observedConfigOptions,
        rawModels: observedRawModels,
        currentModeId: observedCurrentModeId,
        signal: abortController.signal,
      });

      // 5. Build ACP prompt blocks (native image blocks if supported, else Codey text tags).
      const supportsImageBlocks = initResult.agentCapabilities?.promptCapabilities?.image === true
        && this.dialect.dropsPromptImages !== true;
      const promptBlocks = await buildAcpPromptBlocks(
        command,
        options,
        workingDir,
        supportsImageBlocks,
      );

      // 6. Execute turn via `session/prompt`.
      const promptResult = await lease.sessionPrompt(
        { sessionId: providerSessionId!, prompt: promptBlocks },
        { signal: abortController.signal },
      );

      // Record usage returned on prompt result if present.
      const promptUsage = extractUsageFromRecord(readObjectRecord(promptResult?.usage))
        ?? extractUsageFromRecord(readObjectRecord(readObjectRecord(promptResult?._meta)?.usage));
      if (promptUsage) {
        this.usageStore.recordUsage(
          this.dialect.id,
          appSessionId,
          providerSessionId,
          promptUsage,
          persistToCodeyJsonl,
        );
      }

      // Emit stream_end if we streamed assistant text.
      if (accumulatedAssistantText.length > 0) {
        writer.send(
          createNormalizedMessage({
            kind: 'stream_end',
            provider: this.dialect.id,
            sessionId: appSessionId,
            role: 'assistant',
          }),
        );
      }

      // Flush final assistant transcript records for codey-jsonl and hybrid fallback dialects.
      if (persistToCodeyJsonl) {
        const finalRecords: NormalizedMessage[] = [...transcriptBuffer];
        if (accumulatedThinkingText.length > 0) {
          finalRecords.push(
            createNormalizedMessage({
              kind: 'thinking',
              provider: this.dialect.id,
              sessionId: appSessionId,
              role: 'assistant',
              content: accumulatedThinkingText,
            }),
          );
        }
        if (accumulatedAssistantText.length > 0) {
          finalRecords.push(
            createNormalizedMessage({
              kind: 'text',
              provider: this.dialect.id,
              sessionId: appSessionId,
              role: 'assistant',
              content: accumulatedAssistantText,
              ...(resolvedModel ? { model: resolvedModel } : {}),
            }),
          );
        }
        if (finalRecords.length > 0) {
          await this.transcriptStore.appendMessages(this.dialect.id, appSessionId, finalRecords);
        }
      }

      if (promptResult?.stopReason === 'cancelled' || turn.aborted) {
        turn.aborted = true;
        exitCode = 1;
      }

      return promptResult;
    } catch (error) {
      if (turn.aborted) {
        exitCode = 1;
      } else {
        exitCode = 1;
        turnError = this.formatTurnError(error, lease?.lastAuthUrl ?? null);
        writer.send(
          createNormalizedMessage({
            kind: 'error',
            provider: this.dialect.id,
            sessionId: appSessionId,
            content: turnError.message,
            isError: true,
          }),
        );
      }
      if (!turn.aborted && turnError) {
        throw turnError;
      }
      return undefined;
    } finally {
      this.permissionBridge.cancelForSession(appSessionId, turn.aborted ? 'aborted' : 'turn_ended');
      await workspaceCaps.disposeAll().catch(() => {});

      unregisterExitListener?.();
      if (lease && !lease.isReleased) {
        if (providerSessionId) {
          lease.unregisterSession(providerSessionId);
        }
        lease.release();
      }

      // Enforce Exactly-One-Complete contract.
      emitCompleteOnce(exitCode, turn.aborted);

      this.activeTurns.delete(appSessionId);
      turn.resolveSettle();

      if (this.notifyOnRunEnd) {
        try {
          if (turn.aborted) {
            reportRunStopped({
              userId: writer.userId ?? null,
              provider: this.dialect.id,
              sessionId: appSessionId,
            });
          } else if (turnError) {
            reportRunFailed({
              userId: writer.userId ?? null,
              provider: this.dialect.id,
              sessionId: appSessionId,
              error: turnError.message,
            });
          }
        } catch {
          // Notifications are strictly best-effort.
        }
      }
    }
  }

  /**
   * Aborts an active turn:
   * 1. Cancels all pending approvals for `sessionId`.
   * 2. Sends `session/cancel` notification.
   * 3. Waits up to `abortTimeoutMs` (default 5s) for `session/prompt` to settle.
   * 4. If stuck past timeout: retires & kills server ONLY if solo (`retireIfSolo`),
   *    otherwise attempts `session/close` and releases the lease without harming
   *    sibling sessions sharing the same process.
   */
  async abort(sessionId: string, options?: ProviderAbortOptions): Promise<boolean> {
    const turn = this.activeTurns.get(sessionId);
    if (!turn) {
      if (this.dialect.fallback) {
        return Boolean(await this.dialect.fallback.legacyRuntime.abort(sessionId, options));
      }
      return false;
    }

    turn.aborted = true;
    this.permissionBridge.cancelForSession(sessionId, 'aborted');

    const lease = turn.lease;
    const nativeId = turn.providerSessionId;

    if (lease && nativeId && !lease.isReleased) {
      void lease.sessionCancel({ sessionId: nativeId }).catch(() => {});
    } else {
      turn.abortController.abort(new Error('Aborted by user'));
    }

    let settled = false;
    await Promise.race([
      turn.settlePromise.then(() => {
        settled = true;
      }),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.abortTimeoutMs);
        timer.unref?.();
      }),
    ]);

    if (!settled) {
      // Timed out waiting for graceful `session/cancel` convergence.
      turn.abortController.abort(new Error('Abort timed out waiting for ACP session/cancel'));
      if (lease && !lease.isReleased) {
        const wasSolo = await this.pool.retireIfSolo(lease);
        if (!wasSolo && nativeId) {
          // Sibling sessions remain active on the shared process: close only this session.
          void lease.server.client.sessionClose({ sessionId: nativeId }).catch(() => {});
        }
      }
      await Promise.race([
        turn.settlePromise,
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1_000);
          timer.unref?.();
        }),
      ]);
    }

    return true;
  }

  /**
   * Answers a read-only side question using ACP `session/fork` when supported
   * by the agent, falling back cleanly when unsupported. Never rejects.
   */
  async askSideQuestion(
    request: SideQuestionRequest,
    sink: SideQuestionSink,
    context: ProviderRuntimeContext,
  ): Promise<SideQuestionOutcome> {
    if (this.dialect.fallback && !(await this.isUsingAcpTransport())) {
      if (this.dialect.fallback.legacyRuntime.askSideQuestion) {
        return this.dialect.fallback.legacyRuntime.askSideQuestion(request, sink, context);
      }
    }

    if (!request.providerSessionId) {
      return { status: 'error', error: 'Cannot fork side question without a native provider session ID.', answer: '' };
    }

    const cwd = request.projectPath || process.cwd();
    let lease: AcpSharedServerLease | null = null;
    let forkedSessionId: string | null = null;
    let answer = '';

    try {
      lease = await this.pool.open({
        dialect: this.dialect,
        cwd,
        signal: request.signal,
      });
      const initResult = await lease.initialize(request.signal);
      if (initResult.agentCapabilities?.sessionCapabilities?.fork == null) {
        if (this.dialect.fallback?.legacyRuntime.askSideQuestion) {
          lease.release();
          lease = null;
          return this.dialect.fallback.legacyRuntime.askSideQuestion(request, sink, context);
        }
        return {
          status: 'error',
          error: `ACP agent "${this.dialect.id}" does not advertise session/fork for side questions.`,
          answer: '',
        };
      }

      const endCreate = lease.beginSessionCreate();
      try {
        const forked = await lease.sessionFork(
          { sessionId: request.providerSessionId, cwd },
          { signal: request.signal },
        );
        forkedSessionId = forked.sessionId;
        const normalizer = new AcpMessageNormalizer(this.dialect, request.appSessionId);
        lease.registerSession(forkedSessionId, {
          onNotification: (method, params) => {
            const outcome = normalizer.handleNotification(method, params);
            if (outcome.assistantTextDelta) {
              answer += outcome.assistantTextDelta;
              sink.delta(outcome.assistantTextDelta);
            }
          },
          onRequest: () => ({ outcome: { outcome: 'cancelled' } }),
        });
      } finally {
        endCreate();
      }

      const promptText = `${SIDE_CONVERSATION_DEVELOPER_INSTRUCTIONS}\n\n${request.question}`;
      await lease.sessionPrompt(
        { sessionId: forkedSessionId, prompt: [{ type: 'text', text: promptText }] },
        { signal: request.signal },
      );

      return { status: 'done', answer };
    } catch (error) {
      return {
        status: 'error',
        error: errorMessage(error),
        answer,
      };
    } finally {
      if (lease && !lease.isReleased) {
        if (forkedSessionId) {
          lease.unregisterSession(forkedSessionId);
          void lease.sessionClose({ sessionId: forkedSessionId }).catch(() => {});
        }
        lease.release();
      }
    }
  }

  private async applySessionControls(input: {
    lease: AcpSharedServerLease;
    providerSessionId: string;
    permissionMode: string;
    requestedModel: string | undefined;
    requestedEffort: string | undefined;
    configOptions: AcpSessionConfigOption[];
    rawModels: AcpRawModelInfo[];
    currentModeId: string | undefined;
    signal: AbortSignal;
  }): Promise<void> {
    const { lease, providerSessionId, permissionMode, signal } = input;
    let configOptions = input.configOptions;

    // 1. Orthogonal permission config option (e.g. an `allow_all` switch).
    const permConfig = this.dialect.permissionMapping?.permissionConfig;
    if (permConfig) {
      const targetValue = permConfig.values[permissionMode];
      if (targetValue) {
        const opt = configOptions.find(
          (c) => c.id === permConfig.id || c.category === permConfig.category,
        );
        if (opt && opt.currentValue !== targetValue) {
          const updated = await lease
            .sessionSetConfigOption(
              { sessionId: providerSessionId, configId: opt.id, value: targetValue },
              { signal },
            )
            .catch(() => null);
          if (updated?.configOptions) {
            configOptions = updated.configOptions;
          }
        }
      }
    }

    // 2. Interaction mode mapping (e.g. `default -> build`, `plan -> plan`).
    const mappedMode = this.dialect.permissionMapping?.interactionModes?.[permissionMode];
    if (mappedMode && mappedMode !== input.currentModeId) {
      await lease
        .sessionSetMode({ sessionId: providerSessionId, modeId: mappedMode }, { signal })
        .catch(() => {});
    }

    // 3. Model & Effort selection.
    const aliasedModel = input.requestedModel
      ? (this.dialect.modelIdAliases?.[input.requestedModel] ?? input.requestedModel)
      : undefined;
    const aliasedEffort = input.requestedEffort && input.requestedEffort !== 'default'
      ? (this.dialect.effortValueAliases?.[input.requestedEffort] ?? input.requestedEffort)
      : undefined;

    const modelConfigOpt = configOptions.find((c) => c.category === 'model' || c.id === 'model');
    const effortConfigOpt = configOptions.find(
      (c) =>
        (this.dialect.effortConfigId && c.id === this.dialect.effortConfigId)
        || c.category === 'thought_level'
        || c.category === 'reasoning'
        || c.id === 'reasoning_effort'
        || c.id === 'variant',
    );

    if (aliasedModel) {
      if (modelConfigOpt) {
        const wireId = this.dialect.modelVariantCodec && !effortConfigOpt
          ? this.dialect.modelVariantCodec.toWireModelId(
            aliasedModel,
            aliasedEffort,
            configOptionsToRawModels(modelConfigOpt),
          ) ?? aliasedModel
          : aliasedModel;
        if (modelConfigOpt.currentValue !== wireId) {
          const updated = await lease
            .sessionSetConfigOption(
              { sessionId: providerSessionId, configId: modelConfigOpt.id, value: wireId },
              { signal },
            )
            .catch(() => null);
          if (updated?.configOptions) {
            configOptions = updated.configOptions;
          }
        }
      } else {
        const wireId = this.dialect.modelVariantCodec && input.rawModels.length > 0
          ? this.dialect.modelVariantCodec.toWireModelId(aliasedModel, aliasedEffort, input.rawModels)
            ?? aliasedModel
          : aliasedModel;
        await lease
          .sessionSetModel({ sessionId: providerSessionId, modelId: wireId }, { signal })
          .catch(() => {});
      }
    }

    if (aliasedEffort && effortConfigOpt && effortConfigOpt.currentValue !== aliasedEffort) {
      await lease
        .sessionSetConfigOption(
          { sessionId: providerSessionId, configId: effortConfigOpt.id, value: aliasedEffort },
          { signal },
        )
        .catch(() => {});
    }
  }

  private recordObservedCatalog(
    accountKey: string,
    configOptions: readonly AcpSessionConfigOption[],
    rawModels: readonly AcpRawModelInfo[],
  ): void {
    const modelConfig = configOptions.find((c) => c.category === 'model' || c.id === 'model');
    const effortConfig = configOptions.find(
      (c) =>
        (this.dialect.effortConfigId && c.id === this.dialect.effortConfigId)
        || c.category === 'thought_level'
        || c.category === 'reasoning'
        || c.id === 'reasoning_effort'
        || c.id === 'variant',
    );

    let options: ProviderModelOption[] = [];
    let defaultModel = '';

    if (modelConfig?.options && modelConfig.options.length > 0) {
      const asRaw = configOptionsToRawModels(modelConfig);
      if (effortConfig?.options && effortConfig.options.length > 0) {
        const effortValues = effortConfig.options.map((o) => ({
          value: o.value,
          ...(o.description ? { description: o.description } : {}),
        }));
        options = asRaw.map((m) => ({
          value: m.modelId,
          label: m.name || m.modelId,
          ...(m.description ? { description: m.description } : {}),
          effort: {
            ...(effortConfig.currentValue ? { default: effortConfig.currentValue } : {}),
            values: effortValues,
          },
        }));
      } else if (this.dialect.modelVariantCodec) {
        options = this.dialect.modelVariantCodec.collapseOptions(asRaw);
      } else {
        options = asRaw.map((m) => ({
          value: m.modelId,
          label: m.name || m.modelId,
          ...(m.description ? { description: m.description } : {}),
        }));
      }
      defaultModel = modelConfig.currentValue || options[0]?.value || '';
    } else if (rawModels.length > 0) {
      options = this.dialect.modelVariantCodec
        ? this.dialect.modelVariantCodec.collapseOptions(rawModels)
        : rawModels.map((m) => ({
          value: m.modelId,
          label: m.name || m.modelId,
          ...(m.description ? { description: m.description } : {}),
        }));
      defaultModel = options[0]?.value || '';
    }

    if (options.length > 0) {
      this.modelCatalogCache.set(this.dialect.id, accountKey, {
        OPTIONS: options,
        DEFAULT: defaultModel,
      });
    }
  }

  private formatTurnError(error: unknown, lastAuthUrl: string | null): Error {
    if (error instanceof AcpAgentError) {
      const classified = this.dialect.classifyError?.(error);
      if (classified) {
        if (classified.kind === 'auth_required') {
          const authHint = lastAuthUrl ? ` Sign in at: ${lastAuthUrl}` : '';
          return new Error(
            classified.message
              ?? `${this.dialect.displayName} requires authentication.${authHint}`,
          );
        }
        if (classified.kind === 'session_lost') {
          return new Error(
            classified.message
              ?? `${this.dialect.displayName} session is no longer available. Start a new session to continue.`,
          );
        }
        if (classified.kind === 'session_in_other_folder') {
          return new Error(
            classified.message
              ?? `${this.dialect.displayName} session belongs to a different workspace directory.`,
          );
        }
        if (classified.message) {
          return new Error(classified.message);
        }
      }
    }

    if (isAcpAuthError(error)) {
      const authHint = lastAuthUrl ? ` Sign in at: ${lastAuthUrl}` : '';
      return new Error(`${this.dialect.displayName} requires authentication: ${error.message}${authHint}`);
    }

    return error instanceof Error ? error : new Error(errorMessage(error));
  }
}

function configOptionsToRawModels(option: AcpSessionConfigOption): AcpRawModelInfo[] {
  return (option.options ?? []).map((item) => ({
    modelId: item.value,
    name: item.name || item.value,
    description: item.description,
  }));
}

function normalizeMcpServersOption(raw: unknown): AcpMcpServer[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const result: AcpMcpServer[] = [];
  for (const item of raw) {
    const rec = readObjectRecord(item);
    if (!rec || typeof rec.name !== 'string') {
      continue;
    }
    const type = rec.type === 'http' || rec.type === 'sse' ? rec.type : 'stdio';
    if (type === 'stdio' && typeof rec.command === 'string') {
      result.push({
        type: 'stdio',
        name: rec.name,
        command: rec.command,
        ...(Array.isArray(rec.args) ? { args: rec.args.filter((a): a is string => typeof a === 'string') } : {}),
        ...(Array.isArray(rec.env)
          ? { env: rec.env as Array<{ name: string; value: string }> }
          : {}),
      });
    } else if ((type === 'http' || type === 'sse') && typeof rec.url === 'string') {
      result.push({
        type,
        name: rec.name,
        url: rec.url,
        ...(Array.isArray(rec.headers)
          ? { headers: rec.headers as Array<{ name: string; value: string }> }
          : {}),
      });
    }
  }
  return result;
}

async function buildAcpPromptBlocks(
  command: string,
  options: AnyRecord,
  workingDir: string,
  supportsNativeImages: boolean,
): Promise<AcpPromptBlock[]> {
  const rawAttachments = options.attachments ?? options.files;
  const rawImages = options.images;
  const images = normalizeImageDescriptors(rawImages);
  const nonImageFiles = normalizeAttachmentDescriptors(rawAttachments).filter(
    (item) => !(item.mimeType?.startsWith('image/')),
  );

  let text = command;
  if (nonImageFiles.length > 0) {
    text = appendFilesInputTag(text, nonImageFiles);
  }

  const imageBlocks: AcpPromptBlock[] = [];
  const fallbackImages: typeof images = [];

  if (supportsNativeImages && images.length > 0) {
    for (const img of images) {
      const mimeType = resolveImageMediaType(img);
      const absPath = img.path ? resolveImageAbsolutePath(workingDir, img.path) : null;
      if (mimeType && absPath && isAllowedImageSourcePath(absPath, workingDir)) {
        try {
          const info = await stat(absPath);
          if (info.isFile() && info.size <= MAX_PROMPT_IMAGE_BYTES) {
            const bytes = await readFile(absPath);
            imageBlocks.push({
              type: 'image',
              data: bytes.toString('base64'),
              mimeType,
            });
            continue;
          }
        } catch {
          // Fall through to text tag if image cannot be read.
        }
      }
      fallbackImages.push(img);
    }
  } else {
    fallbackImages.push(...images);
  }

  if (fallbackImages.length > 0) {
    text = appendImagesInputTag(text, fallbackImages);
  }

  const blocks: AcpPromptBlock[] = [];
  if (text.length > 0 || imageBlocks.length === 0) {
    blocks.push({ type: 'text', text });
  }
  blocks.push(...imageBlocks);
  return blocks;
}

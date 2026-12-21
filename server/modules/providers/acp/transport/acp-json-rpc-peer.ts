import type { Readable, Writable } from 'node:stream';

import {
  AcpAgentError,
  AcpConnectionClosedError,
  AcpFrameTooLargeError,
  AcpRequestTimeoutError,
  AcpRpcError,
} from './acp-errors.js';
import {
  AcpNdjsonFramer,
  DEFAULT_MAX_LINE_BYTES,
  type AcpOversizedLineEvent,
} from './acp-ndjson-framer.js';
import {
  AcpWriteQueue,
  DEFAULT_MAX_QUEUED_WRITE_BYTES,
} from './acp-write-queue.js';

export const DEFAULT_MAX_PENDING_REQUESTS = 128;
export const DEFAULT_MAX_INCOMING_REQUESTS = 128;

export type AcpJsonRpcId = string | number;

export type AcpPeerLimits = {
  maxLineBytes?: number;
  maxQueuedWriteBytes?: number;
  maxPendingRequests?: number;
  maxIncomingRequests?: number;
  defaultRequestTimeoutMs?: number | null;
};

export type AcpRequestOptions = {
  timeoutMs?: number | null;
  signal?: AbortSignal;
};

export type AcpIncomingRequestContext = {
  id: AcpJsonRpcId;
  signal: AbortSignal;
};

export type AcpRequestHandler = (
  method: string,
  params: unknown,
  context: AcpIncomingRequestContext,
) => Promise<unknown> | unknown;

export type AcpNotificationHandler = (method: string, params: unknown) => void;

type PendingOutbound = {
  id: AcpJsonRpcId;
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
  cleanupAbort: (() => void) | undefined;
};

/**
 * Bidirectional zero-dependency JSON-RPC 2.0 NDJSON peer over Node streams.
 *
 * - Enforces 31 MiB line limit (with targeted rejection by extracted `id`),
 *   62 MiB write queue limit, and 128-call concurrency bounds.
 * - Tolerates non-JSON stdout banner lines via `onOtherLine`.
 * - Sends `$/cancel_request` on outbound timeout/abort without truncating any
 *   in-flight write, and honours inbound `$/cancel_request` by aborting the
 *   matching incoming handler's `AbortSignal`.
 */
export class AcpJsonRpcPeer {
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly framer: AcpNdjsonFramer;
  private readonly writeQueue: AcpWriteQueue;
  private readonly maxLineBytes: number;
  private readonly maxPendingRequests: number;
  private readonly maxIncomingRequests: number;
  private readonly defaultRequestTimeoutMs: number | null;

  private nextId = 1;
  private readonly pendingOutbound = new Map<AcpJsonRpcId, PendingOutbound>();
  private readonly incomingControllers = new Map<AcpJsonRpcId, AbortController>();
  private readonly notificationHandlers = new Set<AcpNotificationHandler>();
  private readonly otherLineHandlers = new Set<(line: string) => void>();
  private readonly closeHandlers = new Set<(error: Error) => void>();
  private requestHandler: AcpRequestHandler | null = null;

  private closedError: Error | null = null;

  private readonly handleInputData = (chunk: Buffer | string) => {
    if (this.closedError) {
      return;
    }
    this.framer.push(chunk);
  };

  private readonly handleInputEnd = () => {
    if (!this.closedError) {
      this.framer.flush();
      this.close(new AcpConnectionClosedError('ACP stdout closed'));
    }
  };

  private readonly handleInputError = (error: Error) => {
    this.close(new AcpConnectionClosedError(`ACP stdout error: ${error.message}`, error));
  };

  private readonly handleOutputError = (error: Error) => {
    this.close(new AcpConnectionClosedError(`ACP stdin error: ${error.message}`, error));
  };

  constructor(
    streams: { input: Readable; output: Writable },
    limits: AcpPeerLimits = {},
  ) {
    this.input = streams.input;
    this.output = streams.output;
    this.maxLineBytes = limits.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
    this.maxPendingRequests = limits.maxPendingRequests ?? DEFAULT_MAX_PENDING_REQUESTS;
    this.maxIncomingRequests = limits.maxIncomingRequests ?? DEFAULT_MAX_INCOMING_REQUESTS;
    this.defaultRequestTimeoutMs = limits.defaultRequestTimeoutMs ?? null;

    this.writeQueue = new AcpWriteQueue(this.output, {
      maxLineBytes: this.maxLineBytes,
      maxQueuedWriteBytes: limits.maxQueuedWriteBytes ?? DEFAULT_MAX_QUEUED_WRITE_BYTES,
      onOverflow: (error) => {
        this.close(error);
      },
    });

    this.framer = new AcpNdjsonFramer(
      {
        onMessage: (message) => this.handleMessage(message),
        onOtherLine: (line) => this.emitOtherLine(line),
        onOversizedLine: (event) => this.handleOversizedLine(event),
      },
      { maxLineBytes: this.maxLineBytes },
    );

    this.input.on('data', this.handleInputData);
    this.input.once('end', this.handleInputEnd);
    this.input.once('close', this.handleInputEnd);
    this.input.once('error', this.handleInputError);
    this.output.once('error', this.handleOutputError);
  }

  get isClosed(): boolean {
    return this.closedError !== null;
  }

  get pendingRequestCount(): number {
    return this.pendingOutbound.size;
  }

  get incomingRequestCount(): number {
    return this.incomingControllers.size;
  }

  setRequestHandler(handler: AcpRequestHandler | null): void {
    this.requestHandler = handler;
  }

  onNotification(handler: AcpNotificationHandler): () => void {
    this.notificationHandlers.add(handler);
    return () => {
      this.notificationHandlers.delete(handler);
    };
  }

  onOtherLine(handler: (line: string) => void): () => void {
    this.otherLineHandlers.add(handler);
    return () => {
      this.otherLineHandlers.delete(handler);
    };
  }

  onClose(handler: (error: Error) => void): () => void {
    if (this.closedError) {
      handler(this.closedError);
      return () => {};
    }
    this.closeHandlers.add(handler);
    return () => {
      this.closeHandlers.delete(handler);
    };
  }

  async request<T = unknown>(
    method: string,
    params?: unknown,
    options: AcpRequestOptions = {},
  ): Promise<T> {
    if (this.closedError) {
      throw this.closedError;
    }

    if (options.signal?.aborted) {
      throw createAbortError(options.signal);
    }

    if (this.pendingOutbound.size >= this.maxPendingRequests) {
      throw new AcpRpcError(
        -32001,
        `ACP outbound pending request limit (${this.maxPendingRequests}) exceeded`,
      );
    }

    const id = this.nextId++;
    const timeoutMs = options.timeoutMs === undefined
      ? this.defaultRequestTimeoutMs
      : options.timeoutMs;

    const payload: Record<string, unknown> = {
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };

    return new Promise<T>((resolve, reject) => {
      const pending: PendingOutbound = {
        id,
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer: undefined,
        cleanupAbort: undefined,
      };

      const settle = (error: Error | null, value?: unknown) => {
        if (!this.pendingOutbound.delete(id)) {
          return;
        }
        if (pending.timer !== undefined) {
          clearTimeout(pending.timer);
          pending.timer = undefined;
        }
        pending.cleanupAbort?.();
        pending.cleanupAbort = undefined;
        if (error) {
          reject(error);
        } else {
          resolve(value as T);
        }
      };

      if (timeoutMs !== null && timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          settle(new AcpRequestTimeoutError(method, timeoutMs));
          this.sendCancelNotification(id);
        }, timeoutMs);
        pending.timer.unref?.();
      }

      if (options.signal) {
        const onAbort = () => {
          settle(createAbortError(options.signal!));
          this.sendCancelNotification(id);
        };
        options.signal.addEventListener('abort', onAbort, { once: true });
        pending.cleanupAbort = () => {
          options.signal?.removeEventListener('abort', onAbort);
        };
      }

      this.pendingOutbound.set(id, pending);

      void this.writeQueue.enqueue(payload, id).catch((writeError: Error) => {
        settle(writeError);
      });
    });
  }

  async notify(method: string, params?: unknown): Promise<void> {
    if (this.closedError) {
      throw this.closedError;
    }
    const payload: Record<string, unknown> = {
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    };
    await this.writeQueue.enqueue(payload);
  }

  close(reason?: Error): void {
    if (this.closedError) {
      return;
    }
    const closeError = reason ?? new AcpConnectionClosedError();
    this.closedError = closeError;

    this.input.off('data', this.handleInputData);
    this.input.off('end', this.handleInputEnd);
    this.input.off('close', this.handleInputEnd);
    this.input.off('error', this.handleInputError);
    this.output.off('error', this.handleOutputError);

    this.writeQueue.close(closeError);

    for (const [id, pending] of this.pendingOutbound) {
      this.pendingOutbound.delete(id);
      if (pending.timer !== undefined) {
        clearTimeout(pending.timer);
      }
      pending.cleanupAbort?.();
      pending.reject(closeError);
    }

    for (const [id, controller] of this.incomingControllers) {
      this.incomingControllers.delete(id);
      controller.abort(closeError);
    }

    for (const handler of this.closeHandlers) {
      try {
        handler(closeError);
      } catch {
        // Close observers must not prevent remaining cleanup.
      }
    }
    this.closeHandlers.clear();
  }

  private sendCancelNotification(requestId: AcpJsonRpcId): void {
    if (this.closedError) {
      return;
    }
    void this.writeQueue
      .enqueue({
        jsonrpc: '2.0',
        method: '$/cancel_request',
        params: { requestId },
      })
      .catch(() => {
        // Best-effort cancellation; connection may already be closing.
      });
  }

  private handleMessage(message: Record<string, unknown>): void {
    const hasMethod = typeof message.method === 'string';
    const hasId = isJsonRpcId(message.id);

    if (hasMethod && hasId) {
      this.handleIncomingRequest(message.id as AcpJsonRpcId, message.method as string, message.params);
      return;
    }

    if (hasMethod && !hasId) {
      this.handleIncomingNotification(message.method as string, message.params);
      return;
    }

    if (!hasMethod && hasId) {
      this.handleIncomingResponse(message.id as AcpJsonRpcId, message);
      return;
    }

    this.emitOtherLine(JSON.stringify(message));
  }

  private handleIncomingResponse(id: AcpJsonRpcId, message: Record<string, unknown>): void {
    const pending = this.pendingOutbound.get(id);
    if (!pending) {
      return;
    }
    this.pendingOutbound.delete(id);
    if (pending.timer !== undefined) {
      clearTimeout(pending.timer);
    }
    pending.cleanupAbort?.();

    if (message.error !== undefined && message.error !== null && typeof message.error === 'object') {
      const err = message.error as Record<string, unknown>;
      const code = typeof err.code === 'number' ? err.code : -32603;
      const msg = typeof err.message === 'string' ? err.message : 'ACP agent returned an error';
      pending.reject(new AcpAgentError(code, msg, err.data));
      return;
    }

    pending.resolve(message.result);
  }

  private handleIncomingNotification(method: string, params: unknown): void {
    if (method === '$/cancel_request') {
      const record = isPlainObject(params) ? params : null;
      const targetId = isJsonRpcId(record?.requestId)
        ? record.requestId
        : isJsonRpcId(record?.id)
          ? record.id
          : undefined;
      if (targetId !== undefined) {
        this.incomingControllers.get(targetId)?.abort(new Error('Cancelled by remote peer'));
      }
      return;
    }

    for (const handler of this.notificationHandlers) {
      try {
        handler(method, params);
      } catch {
        // Isolate notification listeners from tearing down the peer.
      }
    }
  }

  private handleIncomingRequest(id: AcpJsonRpcId, method: string, params: unknown): void {
    if (this.incomingControllers.size >= this.maxIncomingRequests) {
      this.sendErrorResponse(
        id,
        -32001,
        `Too many concurrent incoming requests (limit ${this.maxIncomingRequests})`,
      );
      return;
    }

    if (!this.requestHandler) {
      this.sendErrorResponse(id, -32601, `Method not found: ${method}`);
      return;
    }

    const controller = new AbortController();
    this.incomingControllers.set(id, controller);

    const handler = this.requestHandler;
    void Promise.resolve()
      .then(() => handler(method, params, { id, signal: controller.signal }))
      .then(
        (result) => {
          this.incomingControllers.delete(id);
          if (this.closedError) {
            return;
          }
          void this.writeQueue
            .enqueue({
              jsonrpc: '2.0',
              id,
              result: result === undefined ? null : result,
            })
            .catch(() => {});
        },
        (error: unknown) => {
          this.incomingControllers.delete(id);
          if (this.closedError) {
            return;
          }
          if (error instanceof AcpRpcError) {
            this.sendErrorResponse(id, error.code, error.message, error.data);
          } else {
            const msg = error instanceof Error ? error.message : String(error ?? 'Internal error');
            this.sendErrorResponse(id, -32603, msg);
          }
        },
      );
  }

  private handleOversizedLine(event: AcpOversizedLineEvent): void {
    if (event.id !== undefined) {
      if (event.hasMethod) {
        this.sendErrorResponse(
          event.id,
          -32600,
          `Invalid Request: frame size ${event.byteLength} exceeds maxLineBytes (${this.maxLineBytes})`,
        );
        return;
      }

      const pending = this.pendingOutbound.get(event.id);
      if (pending) {
        this.pendingOutbound.delete(event.id);
        if (pending.timer !== undefined) {
          clearTimeout(pending.timer);
        }
        pending.cleanupAbort?.();
        pending.reject(new AcpFrameTooLargeError(this.maxLineBytes, 'inbound', event.id));
        return;
      }
    }

    this.emitOtherLine(
      `[acp] dropped oversized inbound line (${event.byteLength} bytes > ${this.maxLineBytes})`,
    );
  }

  private sendErrorResponse(
    id: AcpJsonRpcId,
    code: number,
    message: string,
    data?: unknown,
  ): void {
    if (this.closedError) {
      return;
    }
    const errorObj: Record<string, unknown> = {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    };
    void this.writeQueue
      .enqueue({
        jsonrpc: '2.0',
        id,
        error: errorObj,
      })
      .catch(() => {});
  }

  private emitOtherLine(line: string): void {
    for (const handler of this.otherLineHandlers) {
      try {
        handler(line);
      } catch {
        // Diagnostic observers must not disrupt the peer.
      }
    }
  }
}

function isJsonRpcId(value: unknown): value is AcpJsonRpcId {
  return (typeof value === 'number' && Number.isFinite(value)) || typeof value === 'string';
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function createAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  const error = new Error(typeof signal.reason === 'string' ? signal.reason : 'Aborted');
  error.name = 'AbortError';
  return error;
}

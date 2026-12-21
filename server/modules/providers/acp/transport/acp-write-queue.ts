import type { Writable } from 'node:stream';

import {
  AcpConnectionClosedError,
  AcpFrameTooLargeError,
} from './acp-errors.js';
import { DEFAULT_MAX_LINE_BYTES } from './acp-ndjson-framer.js';

/** 62 MiB backpressure ceiling for queued outbound NDJSON writes. */
export const DEFAULT_MAX_QUEUED_WRITE_BYTES = 62 * 1024 * 1024;

type QueuedWrite = {
  payload: Buffer;
  resolve: () => void;
  reject: (error: Error) => void;
};

/**
 * Serial FIFO NDJSON writer with strict backpressure and frame-size bounds.
 *
 * - Rejects outbound frames exceeding `maxLineBytes` before queuing.
 * - Fails the connection if total queued bytes exceed `maxQueuedWriteBytes`.
 * - Respects `Writable.write()` returning `false` and waits for `drain`,
 *   never truncating a frame mid-write.
 */
export class AcpWriteQueue {
  private readonly stream: Writable;
  private readonly maxLineBytes: number;
  private readonly maxQueuedWriteBytes: number;
  private readonly onOverflow?: (error: AcpConnectionClosedError) => void;

  private readonly queue: QueuedWrite[] = [];
  private queuedBytes = 0;
  private writing = false;
  private closedError: Error | null = null;

  constructor(
    stream: Writable,
    options: {
      maxLineBytes?: number;
      maxQueuedWriteBytes?: number;
      onOverflow?: (error: AcpConnectionClosedError) => void;
    } = {},
  ) {
    this.stream = stream;
    this.maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
    this.maxQueuedWriteBytes = options.maxQueuedWriteBytes ?? DEFAULT_MAX_QUEUED_WRITE_BYTES;
    this.onOverflow = options.onOverflow;
  }

  get pendingBytes(): number {
    return this.queuedBytes;
  }

  get isClosed(): boolean {
    return this.closedError !== null;
  }

  enqueue(message: Record<string, unknown>, requestId?: string | number): Promise<void> {
    if (this.closedError) {
      return Promise.reject(this.closedError);
    }

    const serialized = `${JSON.stringify(message)}\n`;
    const payload = Buffer.from(serialized, 'utf8');
    // Line byte limit applies to the JSON line (excluding trailing \n).
    if (payload.length - 1 > this.maxLineBytes) {
      return Promise.reject(new AcpFrameTooLargeError(this.maxLineBytes, 'outbound', requestId));
    }

    if (this.queuedBytes + payload.length > this.maxQueuedWriteBytes) {
      const overflowError = new AcpConnectionClosedError(
        `ACP outbound write queue exceeded ${this.maxQueuedWriteBytes} bytes`,
      );
      this.close(overflowError);
      this.onOverflow?.(overflowError);
      return Promise.reject(overflowError);
    }

    return new Promise<void>((resolve, reject) => {
      this.queue.push({ payload, resolve, reject });
      this.queuedBytes += payload.length;
      if (!this.writing) {
        void this.pump();
      }
    });
  }

  close(reason?: Error): void {
    if (this.closedError) {
      return;
    }
    this.closedError = reason ?? new AcpConnectionClosedError();
    while (this.queue.length > 0) {
      const item = this.queue.shift()!;
      this.queuedBytes = Math.max(0, this.queuedBytes - item.payload.length);
      item.reject(this.closedError);
    }
  }

  private async pump(): Promise<void> {
    this.writing = true;
    try {
      while (!this.closedError && this.queue.length > 0) {
        const item = this.queue.shift()!;
        this.queuedBytes = Math.max(0, this.queuedBytes - item.payload.length);
        try {
          await this.writeFrame(item.payload);
          item.resolve();
        } catch (error) {
          const closed = error instanceof AcpConnectionClosedError
            ? error
            : new AcpConnectionClosedError(
              error instanceof Error ? error.message : 'ACP stdin write failed',
              error,
            );
          item.reject(closed);
          this.close(closed);
          this.onOverflow?.(closed);
          return;
        }
      }
    } finally {
      this.writing = false;
    }
  }

  private writeFrame(payload: Buffer): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (this.stream.destroyed || this.stream.writableEnded) {
        reject(new AcpConnectionClosedError('ACP stdin stream is closed'));
        return;
      }

      let settled = false;
      let needsDrain = false;
      let callbackDone = false;
      let drained = false;
      let writeReturned = false;

      const cleanup = () => {
        this.stream.off('drain', onDrain);
        this.stream.off('error', onError);
        this.stream.off('close', onClose);
      };

      const done = (error?: Error | null) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      };

      const maybeFinish = () => {
        if (!writeReturned || settled) {
          return;
        }
        if (needsDrain) {
          if (drained) {
            done();
          }
        } else if (callbackDone) {
          done();
        }
      };

      const onDrain = () => {
        drained = true;
        maybeFinish();
      };
      const onError = (error: Error) => done(error);
      const onClose = () => done(new AcpConnectionClosedError('ACP stdin closed during write'));

      this.stream.once('error', onError);
      this.stream.once('close', onClose);

      try {
        needsDrain = !this.stream.write(payload, (error) => {
          if (error) {
            done(error);
            return;
          }
          callbackDone = true;
          maybeFinish();
        });
        writeReturned = true;
      } catch (error) {
        done(error instanceof Error ? error : new Error(String(error)));
        return;
      }

      if (needsDrain && !settled) {
        this.stream.once('drain', onDrain);
      } else {
        maybeFinish();
      }
    });
  }
}

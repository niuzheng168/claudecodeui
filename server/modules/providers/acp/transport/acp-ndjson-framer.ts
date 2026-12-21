import {
  extractJsonRpcIdFromPrefix,
  hasJsonRpcMethodInPrefix,
} from './acp-errors.js';

/** 31 MiB — strictly below upstream 32 MiB stdin/stdout limits. */
export const DEFAULT_MAX_LINE_BYTES = 31 * 1024 * 1024;

/** Maximum prefix retained from an oversized line for targeted ID rejection. */
const OVERSIZED_PREFIX_CAPTURE_BYTES = 4096;

export type AcpOversizedLineEvent = {
  id: string | number | undefined;
  hasMethod: boolean;
  byteLength: number;
};

export type AcpNdjsonFramerCallbacks = {
  onMessage(message: Record<string, unknown>): void;
  onOtherLine?(line: string): void;
  onOversizedLine?(event: AcpOversizedLineEvent): void;
};

/**
 * Zero-dependency incremental UTF-8 NDJSON framer for ACP stdio streams.
 *
 * - Accumulates raw `Buffer` slices across arbitrary chunk boundaries so
 *   multi-byte UTF-8 sequences split across chunks decode intact.
 * - Tolerates `\r\n` and `\n` delimiters and non-JSON startup banners without
 *   disrupting the connection.
 * - Enforces `maxLineBytes` strictly in byte space: once exceeded, discards
 *   remaining bytes until `\n` and reports the extracted JSON-RPC `id` from
 *   the first 4 KiB prefix so only the affected call fails.
 */
export class AcpNdjsonFramer {
  private readonly maxLineBytes: number;
  private readonly callbacks: AcpNdjsonFramerCallbacks;

  private lineChunks: Buffer[] = [];
  private lineByteLength = 0;

  private skippingOversized = false;
  private oversizedPrefixChunks: Buffer[] = [];
  private oversizedPrefixBytes = 0;
  private oversizedTotalBytes = 0;

  constructor(
    callbacks: AcpNdjsonFramerCallbacks,
    options: { maxLineBytes?: number } = {},
  ) {
    this.callbacks = callbacks;
    this.maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
  }

  /** Feed an incoming raw Buffer (or string) chunk from stdout. */
  push(input: Buffer | string): void {
    const chunk = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
    if (chunk.length === 0) {
      return;
    }

    let offset = 0;
    while (offset < chunk.length) {
      const newlineIndex = chunk.indexOf(0x0a, offset);
      if (newlineIndex === -1) {
        this.appendSegment(chunk.subarray(offset));
        return;
      }

      if (newlineIndex > offset) {
        this.appendSegment(chunk.subarray(offset, newlineIndex));
      }
      this.finishLine();
      offset = newlineIndex + 1;
    }
  }

  /** Flush any trailing unterminated line at EOF. */
  flush(): void {
    if (this.skippingOversized || this.lineByteLength > 0) {
      this.finishLine();
    }
  }

  private appendSegment(segment: Buffer): void {
    if (segment.length === 0) {
      return;
    }

    if (this.skippingOversized) {
      this.oversizedTotalBytes += segment.length;
      this.captureOversizedPrefix(segment);
      return;
    }

    if (this.lineByteLength + segment.length > this.maxLineBytes) {
      this.skippingOversized = true;
      this.oversizedTotalBytes = this.lineByteLength + segment.length;
      for (const existing of this.lineChunks) {
        this.captureOversizedPrefix(existing);
      }
      this.captureOversizedPrefix(segment);
      this.lineChunks = [];
      this.lineByteLength = 0;
      return;
    }

    this.lineChunks.push(segment);
    this.lineByteLength += segment.length;
  }

  private captureOversizedPrefix(segment: Buffer): void {
    if (this.oversizedPrefixBytes >= OVERSIZED_PREFIX_CAPTURE_BYTES) {
      return;
    }
    const remaining = OVERSIZED_PREFIX_CAPTURE_BYTES - this.oversizedPrefixBytes;
    const slice = segment.length > remaining ? segment.subarray(0, remaining) : segment;
    this.oversizedPrefixChunks.push(slice);
    this.oversizedPrefixBytes += slice.length;
  }

  private finishLine(): void {
    if (this.skippingOversized) {
      const prefix = Buffer.concat(this.oversizedPrefixChunks, this.oversizedPrefixBytes).toString('utf8');
      const totalBytes = this.oversizedTotalBytes;
      this.skippingOversized = false;
      this.oversizedPrefixChunks = [];
      this.oversizedPrefixBytes = 0;
      this.oversizedTotalBytes = 0;

      this.callbacks.onOversizedLine?.({
        id: extractJsonRpcIdFromPrefix(prefix),
        hasMethod: hasJsonRpcMethodInPrefix(prefix),
        byteLength: totalBytes,
      });
      return;
    }

    if (this.lineByteLength === 0) {
      return;
    }

    let rawBuffer = this.lineChunks.length === 1
      ? this.lineChunks[0]
      : Buffer.concat(this.lineChunks, this.lineByteLength);
    this.lineChunks = [];
    this.lineByteLength = 0;

    // Strip trailing CR from CRLF line endings.
    if (rawBuffer.length > 0 && rawBuffer[rawBuffer.length - 1] === 0x0d) {
      rawBuffer = rawBuffer.subarray(0, rawBuffer.length - 1);
    }
    if (rawBuffer.length === 0) {
      return;
    }

    const line = rawBuffer.toString('utf8');
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }

    if (trimmed.startsWith('{')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          this.callbacks.onMessage(parsed as Record<string, unknown>);
          return;
        }
      } catch {
        // Non-JSON line (e.g. startup banner / OAuth URL) — hand to onOtherLine.
      }
    }

    this.callbacks.onOtherLine?.(line);
  }
}

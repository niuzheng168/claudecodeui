/**
 * Structured error hierarchy for the zero-dependency ACP JSON-RPC 2.0 client.
 *
 * Strictly separates local protocol/transport faults (`AcpRpcError`,
 * `AcpFrameTooLargeError`, `AcpRequestTimeoutError`, `AcpConnectionClosedError`,
 * `AcpAgentExitedError`) from remote JSON-RPC errors returned by the agent
 * (`AcpAgentError`, `AcpAuthRequiredError`).
 */

export type AcpAuthMethod = {
  id: string;
  name?: string;
  description?: string;
};

export class AcpError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** Local JSON-RPC 2.0 protocol error (e.g. -32600, -32601, -32602, -32603). */
export class AcpRpcError extends AcpError {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

/** Remote JSON-RPC error returned by the external ACP agent. */
export class AcpAgentError extends AcpError {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

/** Authentication required error (-32000 or dialect-classified auth error). */
export class AcpAuthRequiredError extends AcpAgentError {
  readonly authMethods: readonly AcpAuthMethod[];

  constructor(
    message: string,
    authMethods: readonly AcpAuthMethod[] = [],
    data?: unknown,
    code = -32000,
  ) {
    super(code, message, data);
    this.authMethods = authMethods;
  }
}

/** Outbound JSON-RPC request exceeded its configured timeout. */
export class AcpRequestTimeoutError extends AcpError {
  readonly method: string;
  readonly timeoutMs: number;

  constructor(method: string, timeoutMs: number) {
    super(`ACP request "${method}" timed out after ${timeoutMs}ms`);
    this.method = method;
    this.timeoutMs = timeoutMs;
  }
}

/** Inbound or outbound NDJSON frame exceeded the 31 MiB safety limit. */
export class AcpFrameTooLargeError extends AcpError {
  readonly maxBytes: number;
  readonly direction: 'inbound' | 'outbound';
  readonly requestId?: string | number;

  constructor(
    maxBytes: number,
    direction: 'inbound' | 'outbound',
    requestId?: string | number,
  ) {
    super(`ACP ${direction} JSON-RPC frame exceeded limit of ${maxBytes} bytes`);
    this.maxBytes = maxBytes;
    this.direction = direction;
    this.requestId = requestId;
  }
}

/** Transport closed or write queue exceeded backpressure limit. */
export class AcpConnectionClosedError extends AcpError {
  constructor(message = 'ACP connection closed', cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
  }
}

/** Underlying ACP child process exited unexpectedly. */
export class AcpAgentExitedError extends AcpConnectionClosedError {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderrTail: string;

  constructor(
    message: string,
    exitCode: number | null,
    signal: NodeJS.Signals | null,
    stderrTail: string,
  ) {
    super(message);
    this.exitCode = exitCode;
    this.signal = signal;
    this.stderrTail = stderrTail;
  }
}

/** Returns true when an error represents an ACP authentication requirement. */
export function isAcpAuthError(error: unknown): error is AcpAuthRequiredError {
  if (error instanceof AcpAuthRequiredError) {
    return true;
  }
  return error instanceof AcpAgentError && error.code === -32000;
}

/**
 * Best-effort extraction of a JSON-RPC `"id"` field from the captured prefix
 * of an oversized inbound NDJSON line so only the affected request is rejected.
 */
export function extractJsonRpcIdFromPrefix(prefix: string): string | number | undefined {
  const stringMatch = /"id"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(prefix);
  if (stringMatch) {
    try {
      return JSON.parse(`"${stringMatch[1]}"`) as string;
    } catch {
      return stringMatch[1];
    }
  }
  const numberMatch = /"id"\s*:\s*(-?\d+(?:\.\d+)?)(?=[\s,}\]])/.exec(prefix);
  if (numberMatch) {
    const parsed = Number(numberMatch[1]);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return undefined;
}

/** Best-effort detection of whether an oversized line prefix carries `"method"`. */
export function hasJsonRpcMethodInPrefix(prefix: string): boolean {
  return /"method"\s*:\s*"/.test(prefix);
}

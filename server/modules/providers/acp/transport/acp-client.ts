import {
  AcpAgentError,
  AcpAuthRequiredError,
  type AcpAuthMethod,
} from './acp-errors.js';
import type { AcpJsonRpcPeer, AcpRequestOptions } from './acp-json-rpc-peer.js';

export const ACP_PROTOCOL_VERSION = 1;
export const ACP_HANDSHAKE_TIMEOUT_MS = 60_000;
export const ACP_CONTROL_TIMEOUT_MS = 30_000;

export type AcpClientCapabilities = {
  fs?: {
    readTextFile?: boolean;
    writeTextFile?: boolean;
  };
  terminal?: boolean;
  elicitation?: {
    form?: boolean;
  };
  _meta?: Record<string, unknown>;
};

export type AcpMcpCapabilities = {
  http?: boolean;
  sse?: boolean;
  acp?: boolean;
};

export type AcpAgentCapabilities = {
  loadSession?: boolean;
  promptCapabilities?: {
    image?: boolean;
    audio?: boolean;
    embeddedContext?: boolean;
  };
  mcpCapabilities?: AcpMcpCapabilities;
  sessionCapabilities?: {
    list?: Record<string, unknown> | null;
    delete?: Record<string, unknown> | null;
    fork?: Record<string, unknown> | null;
    resume?: Record<string, unknown> | null;
    close?: Record<string, unknown> | null;
    additionalDirectories?: Record<string, unknown> | null;
  };
};

export type AcpInitializeParams = {
  protocolVersion: 1;
  clientInfo: { name: string; version: string };
  clientCapabilities: AcpClientCapabilities;
};

export type AcpInitializeResult = {
  protocolVersion: number;
  agentInfo?: { name: string; title?: string | null; version: string };
  agentCapabilities?: AcpAgentCapabilities;
  authMethods?: AcpAuthMethod[];
};

export type AcpMcpServer =
  | {
    type?: 'stdio';
    name: string;
    command: string;
    args?: string[];
    env?: Array<{ name: string; value: string }>;
  }
  | {
    type: 'http' | 'sse';
    name: string;
    url: string;
    headers?: Array<{ name: string; value: string }>;
  };

export type AcpRawModelInfo = {
  modelId: string;
  name?: string;
  description?: string;
};

export type AcpSessionConfigOptionValue = {
  value: string;
  name?: string;
  description?: string;
};

export type AcpSessionConfigOption = {
  id: string;
  name?: string;
  description?: string;
  category?: string;
  type?: string;
  currentValue?: string;
  options?: AcpSessionConfigOptionValue[];
};

export type AcpSessionModeInfo = {
  id: string;
  name?: string;
  description?: string;
};

export type AcpSessionOpenResult = {
  sessionId: string;
  modes?: {
    currentModeId?: string;
    availableModes?: AcpSessionModeInfo[];
  };
  models?: {
    currentModelId?: string;
    availableModels?: AcpRawModelInfo[];
  };
  configOptions?: AcpSessionConfigOption[];
  _meta?: Record<string, unknown>;
};

export type AcpPromptBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string; uri?: string }
  | { type: 'resource_link'; uri: string; name?: string; mimeType?: string }
  | { type: 'resource'; resource: { uri: string; text?: string; blob?: string; mimeType?: string } };

export type AcpPromptResult = {
  stopReason: string;
  usage?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
};

/**
 * Filters MCP servers according to the agent's advertised `mcpCapabilities`.
 *
 * When `mcpCapabilities` is omitted altogether, all servers are kept to stay
 * compatible with agents that do not populate that capability block.
 */
export function filterMcpServersForCapabilities(
  servers: readonly AcpMcpServer[],
  mcpCapabilities: AcpMcpCapabilities | undefined,
  onSkipped?: (server: AcpMcpServer) => void,
): AcpMcpServer[] {
  if (!mcpCapabilities) {
    return [...servers];
  }

  const kept: AcpMcpServer[] = [];
  for (const server of servers) {
    const type = server.type ?? 'stdio';
    if (type === 'stdio') {
      kept.push(server);
      continue;
    }
    if (type === 'http' && mcpCapabilities.http === true) {
      kept.push(server);
      continue;
    }
    if (type === 'sse' && mcpCapabilities.sse === true) {
      kept.push(server);
      continue;
    }
    onSkipped?.(server);
  }
  return kept;
}

/**
 * Strongly typed ACP v1 client layered directly over `AcpJsonRpcPeer`.
 */
export class AcpClient {
  private readonly peer: AcpJsonRpcPeer;
  private readonly handshakeTimeoutMs: number;
  private readonly controlTimeoutMs: number;
  private readonly onWarning?: (message: string) => void;
  private initializeResult: AcpInitializeResult | null = null;

  constructor(
    peer: AcpJsonRpcPeer,
    options: {
      handshakeTimeoutMs?: number;
      controlTimeoutMs?: number;
      onWarning?: (message: string) => void;
    } = {},
  ) {
    this.peer = peer;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? ACP_HANDSHAKE_TIMEOUT_MS;
    this.controlTimeoutMs = options.controlTimeoutMs ?? ACP_CONTROL_TIMEOUT_MS;
    this.onWarning = options.onWarning;
  }

  get rpcPeer(): AcpJsonRpcPeer {
    return this.peer;
  }

  get cachedInitializeResult(): AcpInitializeResult | null {
    return this.initializeResult;
  }

  async initialize(
    params: AcpInitializeParams,
    options: AcpRequestOptions = {},
  ): Promise<AcpInitializeResult> {
    const result = await this.call<AcpInitializeResult>('initialize', params, {
      timeoutMs: options.timeoutMs ?? this.handshakeTimeoutMs,
      signal: options.signal,
    });
    this.initializeResult = result;
    return result;
  }

  async authenticate(
    params: { methodId: string },
    options: AcpRequestOptions = {},
  ): Promise<Record<string, unknown>> {
    const result = await this.call<Record<string, unknown> | undefined>('authenticate', params, {
      timeoutMs: options.timeoutMs ?? this.controlTimeoutMs,
      signal: options.signal,
    });
    return result ?? {};
  }

  async sessionNew(
    params: {
      cwd: string;
      mcpServers: AcpMcpServer[];
      additionalDirectories?: string[];
    },
    options: AcpRequestOptions = {},
  ): Promise<AcpSessionOpenResult> {
    const filteredMcp = this.filterMcpServers(params.mcpServers);
    const payload: Record<string, unknown> = {
      cwd: params.cwd,
      mcpServers: filteredMcp,
    };
    if (
      params.additionalDirectories?.length
      && this.initializeResult?.agentCapabilities?.sessionCapabilities?.additionalDirectories !== null
    ) {
      payload.additionalDirectories = params.additionalDirectories;
    }
    return this.call<AcpSessionOpenResult>('session/new', payload, {
      timeoutMs: options.timeoutMs ?? this.handshakeTimeoutMs,
      signal: options.signal,
    });
  }

  async sessionLoad(
    params: {
      sessionId: string;
      cwd: string;
      mcpServers: AcpMcpServer[];
    },
    options: AcpRequestOptions = {},
  ): Promise<AcpSessionOpenResult> {
    const filteredMcp = this.filterMcpServers(params.mcpServers);
    const result = await this.call<Partial<AcpSessionOpenResult> | null>('session/load', {
      sessionId: params.sessionId,
      cwd: params.cwd,
      mcpServers: filteredMcp,
    }, {
      timeoutMs: options.timeoutMs ?? this.handshakeTimeoutMs,
      signal: options.signal,
    });
    return {
      ...(result ?? {}),
      sessionId: result?.sessionId || params.sessionId,
    };
  }

  async sessionResume(
    params: {
      sessionId: string;
      cwd: string;
      mcpServers: AcpMcpServer[];
    },
    options: AcpRequestOptions = {},
  ): Promise<AcpSessionOpenResult> {
    const filteredMcp = this.filterMcpServers(params.mcpServers);
    const result = await this.call<Partial<AcpSessionOpenResult> | null>('session/resume', {
      sessionId: params.sessionId,
      cwd: params.cwd,
      mcpServers: filteredMcp,
    }, {
      timeoutMs: options.timeoutMs ?? this.handshakeTimeoutMs,
      signal: options.signal,
    });
    return {
      ...(result ?? {}),
      sessionId: result?.sessionId || params.sessionId,
    };
  }

  async sessionPrompt(
    params: {
      sessionId: string;
      prompt: AcpPromptBlock[];
    },
    options: AcpRequestOptions = {},
  ): Promise<AcpPromptResult> {
    // Prompts may run for tens of minutes; default timeout is explicitly null.
    return this.call<AcpPromptResult>('session/prompt', params, {
      timeoutMs: options.timeoutMs ?? null,
      signal: options.signal,
    });
  }

  async sessionCancel(params: { sessionId: string }): Promise<void> {
    await this.peer.notify('session/cancel', params);
  }

  async sessionSetMode(
    params: { sessionId: string; modeId: string },
    options: AcpRequestOptions = {},
  ): Promise<unknown> {
    return this.call('session/set_mode', params, {
      timeoutMs: options.timeoutMs ?? this.controlTimeoutMs,
      signal: options.signal,
    });
  }

  async sessionSetModel(
    params: { sessionId: string; modelId: string },
    options: AcpRequestOptions = {},
  ): Promise<unknown> {
    return this.call('session/set_model', params, {
      timeoutMs: options.timeoutMs ?? this.controlTimeoutMs,
      signal: options.signal,
    });
  }

  async sessionSetConfigOption(
    params: { sessionId: string; configId: string; value: string },
    options: AcpRequestOptions = {},
  ): Promise<{ configOptions?: AcpSessionConfigOption[] }> {
    const result = await this.call<{ configOptions?: AcpSessionConfigOption[] } | null>(
      'session/set_config_option',
      params,
      {
        timeoutMs: options.timeoutMs ?? this.controlTimeoutMs,
        signal: options.signal,
      },
    );
    return result ?? {};
  }

  async sessionClose(
    params: { sessionId: string },
    options: AcpRequestOptions = {},
  ): Promise<unknown> {
    return this.call('session/close', params, {
      timeoutMs: options.timeoutMs ?? this.controlTimeoutMs,
      signal: options.signal,
    });
  }

  async sessionFork(
    params: { sessionId: string; cwd?: string },
    options: AcpRequestOptions = {},
  ): Promise<{ sessionId: string }> {
    return this.call<{ sessionId: string }>('session/fork', params, {
      timeoutMs: options.timeoutMs ?? this.handshakeTimeoutMs,
      signal: options.signal,
    });
  }

  private filterMcpServers(servers: readonly AcpMcpServer[]): AcpMcpServer[] {
    return filterMcpServersForCapabilities(
      servers,
      this.initializeResult?.agentCapabilities?.mcpCapabilities,
      (skipped) => {
        this.onWarning?.(
          `[acp] skipping MCP server "${skipped.name}" (${skipped.type ?? 'stdio'}): unsupported by agent capabilities`,
        );
      },
    );
  }

  private async call<T>(
    method: string,
    params: unknown,
    options: AcpRequestOptions,
  ): Promise<T> {
    try {
      return await this.peer.request<T>(method, params, options);
    } catch (error) {
      if (error instanceof AcpAgentError && error.code === -32000) {
        throw new AcpAuthRequiredError(
          error.message,
          this.initializeResult?.authMethods ?? [],
          error.data,
          error.code,
        );
      }
      throw error;
    }
  }
}

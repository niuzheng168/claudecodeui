import path from 'node:path';

import { copilotHome } from '@/modules/providers/list/copilot/copilot-settings.service.js';
import { McpProvider } from '@/modules/providers/shared/mcp/mcp.provider.js';
import {
  AppError, readJsonConfig, readObjectRecord, readOptionalString,
  readStringArray, readStringRecord, writeJsonConfig,
} from '@/shared/index.js';
import type { McpScope, ProviderMcpServer, UpsertProviderMcpServerInput } from '@/shared/index.js';

const configPath = (scope: McpScope, workspace: string) => scope === 'user'
  ? path.join(copilotHome(), 'mcp-config.json')
  : path.join(workspace, '.mcp.json');

/** The registry/settings edit the files Copilot itself reads, so its own terminal sees the same servers. */
export class CopilotMcpProvider extends McpProvider {
  constructor() { super('copilot', ['user', 'project'], ['stdio', 'http', 'sse']); }

  protected async readScopedServers(scope: McpScope, workspace: string) {
    return readObjectRecord((await readJsonConfig(configPath(scope, workspace))).mcpServers) ?? {};
  }

  protected async writeScopedServers(scope: McpScope, workspace: string, servers: Record<string, unknown>) {
    const file = configPath(scope, workspace);
    await writeJsonConfig(file, { ...await readJsonConfig(file), mcpServers: servers });
  }

  protected buildServerConfig(input: UpsertProviderMcpServerInput): Record<string, unknown> {
    if (input.transport === 'stdio') {
      if (!input.command?.trim()) {
        throw new AppError('command is required for stdio MCP servers.', { code: 'MCP_COMMAND_REQUIRED', statusCode: 400 });
      }
      return {
        // `.mcp.json` is shared with Claude Code, which knows this transport as `stdio`; Copilot reads both names.
        type: input.scope === 'project' ? 'stdio' : 'local',
        command: input.command, args: input.args ?? [], env: input.env ?? {},
        ...(input.cwd ? { cwd: input.cwd } : {}), tools: ['*'],
      };
    }
    if (!input.url?.trim()) {
      throw new AppError('url is required for http/sse MCP servers.', { code: 'MCP_URL_REQUIRED', statusCode: 400 });
    }
    return { type: input.transport, url: input.url, headers: input.headers ?? {}, tools: ['*'] };
  }

  protected normalizeServerConfig(scope: McpScope, name: string, raw: unknown): ProviderMcpServer | null {
    const value = readObjectRecord(raw);
    if (!value) return null;
    const command = readOptionalString(value.command);
    if (command) {
      return {
        provider: 'copilot', scope, name, transport: 'stdio', command,
        args: readStringArray(value.args), env: readStringRecord(value.env),
        ...(value.cwd ? { cwd: readOptionalString(value.cwd) } : {}),
      };
    }
    const url = readOptionalString(value.url);
    return url ? {
      provider: 'copilot', scope, name, transport: value.type === 'sse' ? 'sse' : 'http', url, headers: readStringRecord(value.headers),
    } : null;
  }
}

import { codeyClaudeGateway } from '@/modules/providers/services/codey-claude-gateway.service.js';
import { resolveClaudeCodeExecutablePath } from '@/shared/claude-cli-path.js';

/**
 * The CLI the SDK should launch, or undefined for the binary the SDK ships.
 * Shared by runs, side questions and slash-command discovery, which must all
 * use the same CLI.
 */
export function resolveClaudeExecutableOption(
  gateway: Pick<typeof codeyClaudeGateway, 'isManaged'> = codeyClaudeGateway,
): string | undefined {
  // Resolve the executable eagerly on Windows because the SDK uses raw child_process.spawn,
  // which does not reliably follow npm's shell wrappers like cross-spawn does.
  // When nothing resolves the option stays unset on purpose: the SDK then falls back to the
  // binary it ships, which beats handing it a bare `claude` that raw spawn can never launch.
  // Managed deployments already bundle a tested SDK binary. An explicitly
  // configured executable still wins; do not pick an unrelated global CLI.
  return gateway.isManaged() && !process.env.CLAUDE_CLI_PATH
    ? undefined
    : resolveClaudeCodeExecutablePath(process.env.CLAUDE_CLI_PATH);
}

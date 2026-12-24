import { CopilotProviderAuth } from '@/modules/providers/list/copilot/copilot-auth.provider.js';
import { CopilotForkProvider } from '@/modules/providers/list/copilot/copilot-fork.provider.js';
import { CopilotMcpProvider } from '@/modules/providers/list/copilot/copilot-mcp.provider.js';
import { CopilotProviderModels } from '@/modules/providers/list/copilot/copilot-models.provider.js';
import { copilotRuntime } from '@/modules/providers/list/copilot/copilot-runtime.provider.js';
import { CopilotSessionsProvider, CopilotSessionSynchronizer } from '@/modules/providers/list/copilot/copilot-sessions.provider.js';
import { CopilotSkillsProvider } from '@/modules/providers/list/copilot/copilot-skills.provider.js';
import { AbstractProvider } from '@/modules/providers/shared/base/abstract.provider.js';

/** Provider registry entry for GitHub Copilot, run through its official SDK. */
export class CopilotProvider extends AbstractProvider {
  readonly runtime = copilotRuntime;
  readonly models = new CopilotProviderModels();
  readonly auth = new CopilotProviderAuth();
  readonly mcp = new CopilotMcpProvider();
  readonly skills = new CopilotSkillsProvider();
  readonly sessions = new CopilotSessionsProvider();
  readonly sessionSynchronizer = new CopilotSessionSynchronizer();
  readonly fork = new CopilotForkProvider();

  constructor() { super('copilot'); }
}

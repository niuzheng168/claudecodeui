import { copilotDirectory, copilotLoginHint, findCopilotRuntime } from '@/modules/providers/list/copilot/copilot-client.service.js';
import type { CliVersionProbe, IProviderAuth, ProviderAuthStatus } from '@/shared/index.js';


/** The registry/settings report the bundled Copilot runtime and the GitHub account it signs in with. */
export class CopilotProviderAuth implements IProviderAuth {
  constructor(private readonly dependencies = { directory: copilotDirectory, findRuntime: findCopilotRuntime }) {}

  checkInstalled(): CliVersionProbe {
    const runtime = this.dependencies.findRuntime();
    return { installed: runtime !== null, version: runtime?.version ?? null, exitCode: runtime ? 0 : null };
  }

  async getStatus(): Promise<ProviderAuthStatus> {
    const probe = this.checkInstalled();
    const status: ProviderAuthStatus = {
      provider: 'copilot', installed: probe.installed, installedVersion: probe.version,
      authenticated: false, email: null, method: null,
    };
    if (!probe.installed) {
      return { ...status, error: 'The GitHub Copilot runtime for this platform is not installed. Reinstall Codey with its optional packages.' };
    }
    try {
      const credential = await this.dependencies.directory.credential();
      if (!credential) return { ...status, error: copilotLoginHint() };
      return { ...status, authenticated: true, email: credential.login, method: credential.method };
    } catch (error) {
      return { ...status, error: error instanceof Error ? error.message : String(error) };
    }
  }
}

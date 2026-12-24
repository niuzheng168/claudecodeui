import path from 'node:path';

import { copilotHome } from '@/modules/providers/list/copilot/copilot-settings.service.js';
import { appendSharedSkillSources } from '@/modules/providers/shared/skills/shared-skill-roots.js';
import { SkillsProvider } from '@/modules/providers/shared/skills/skills.provider.js';
import type { ProviderSkillSource } from '@/shared/index.js';
import { addUniqueProviderSkillSource } from '@/shared/utils.js';

/** Registry/settings list Copilot's own skills and the shared roots its sessions are opened with. */
export class CopilotSkillsProvider extends SkillsProvider {
  constructor() { super('copilot'); }

  protected async getSkillSources(workspace: string): Promise<ProviderSkillSource[]> {
    const sources: ProviderSkillSource[] = [];
    const seenRootDirs = new Set<string>();
    addUniqueProviderSkillSource(sources, seenRootDirs, {
      scope: 'project', rootDir: path.join(workspace, '.github', 'skills'), commandPrefix: '/',
    });
    addUniqueProviderSkillSource(sources, seenRootDirs, await this.getGlobalSkillSource());
    await appendSharedSkillSources(sources, seenRootDirs, {
      workspacePath: workspace, commandPrefix: '/', projectScope: 'project',
    });
    return sources;
  }

  protected async getGlobalSkillSource(): Promise<ProviderSkillSource> {
    return { scope: 'user', rootDir: path.join(copilotHome(), 'skills'), commandPrefix: '/' };
  }
}

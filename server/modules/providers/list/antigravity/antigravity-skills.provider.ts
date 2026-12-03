import os from 'node:os';
import path from 'node:path';

import { appendSharedSkillSources } from '@/modules/providers/shared/skills/shared-skill-roots.js';
import { SkillsProvider } from '@/modules/providers/shared/skills/skills.provider.js';
import type { ProviderSkillSource } from '@/shared/index.js';

/** Registry/settings share the same cross-platform skill roots passed to the SDK runtime. */
export class AntigravitySkillsProvider extends SkillsProvider {
  constructor() { super('antigravity'); }

  protected async getSkillSources(workspace: string): Promise<ProviderSkillSource[]> {
    const sources: ProviderSkillSource[] = [];
    const seenRootDirs = new Set<string>();
    await appendSharedSkillSources(sources, seenRootDirs, {
      workspacePath: workspace,
      commandPrefix: '$',
      projectScope: 'project',
    });
    return sources;
  }

  protected async getGlobalSkillSource(): Promise<ProviderSkillSource> {
    return { scope: 'user', rootDir: path.join(os.homedir(), '.agents', 'skills'), commandPrefix: '$' };
  }
}

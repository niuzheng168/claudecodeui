import os from 'node:os';
import path from 'node:path';

import { appendSharedSkillSources } from '@/modules/providers/shared/skills/shared-skill-roots.js';
import { SkillsProvider } from '@/modules/providers/shared/skills/skills.provider.js';
import type { ProviderSkillSource } from '@/shared/types.js';

export class CursorSkillsProvider extends SkillsProvider {
  constructor() {
    super('cursor');
  }

  protected async getSkillSources(workspacePath: string): Promise<ProviderSkillSource[]> {
    const sources: ProviderSkillSource[] = [];
    const seenRootDirs = new Set<string>();
    await appendSharedSkillSources(sources, seenRootDirs, {
      workspacePath,
      commandPrefix: '/',
      projectScope: 'project',
      projectDirs: [
        ['.cursor', 'skills'],
        ['.agents', 'skills'],
        ['.claude', 'skills'],
      ],
      userDirs: [
        ['.cursor', 'skills'],
        ['.agents', 'skills'],
        ['.claude', 'skills'],
        ['.codex', 'skills'],
      ],
    });
    return sources;
  }

  protected async getGlobalSkillSource(): Promise<ProviderSkillSource> {
    return {
      scope: 'user',
      rootDir: path.join(os.homedir(), '.cursor', 'skills'),
      commandPrefix: '/',
    };
  }
}

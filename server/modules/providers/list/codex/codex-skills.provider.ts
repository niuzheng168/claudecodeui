import os from 'node:os';
import path from 'node:path';

import { appendSharedSkillSources } from '@/modules/providers/shared/skills/shared-skill-roots.js';
import { SkillsProvider } from '@/modules/providers/shared/skills/skills.provider.js';
import type { ProviderSkillSource } from '@/shared/types.js';
import { addUniqueProviderSkillSource } from '@/shared/utils.js';

export class CodexSkillsProvider extends SkillsProvider {
  constructor() {
    super('codex');
  }

  protected async getSkillSources(workspacePath: string): Promise<ProviderSkillSource[]> {
    const sources: ProviderSkillSource[] = [];
    const seenRootDirs = new Set<string>();

    await appendSharedSkillSources(sources, seenRootDirs, {
      workspacePath,
      commandPrefix: '$',
      projectScope: 'repo',
      projectDirs: [
        ['.agents', 'skills'],
        ['.claude', 'skills'],
      ],
      userDirs: [
        ['.agents', 'skills'],
        ['.codex', 'skills'],
        ['.claude', 'skills'],
      ],
    });

    addUniqueProviderSkillSource(sources, seenRootDirs, {
      scope: 'admin',
      rootDir: path.join('/etc', 'codex', 'skills'),
      commandPrefix: '$',
    });
    addUniqueProviderSkillSource(sources, seenRootDirs, {
      scope: 'system',
      rootDir: path.join(os.homedir(), '.codex', 'skills', '.system'),
      commandPrefix: '$',
    });

    return sources;
  }

  protected async getGlobalSkillSource(): Promise<ProviderSkillSource> {
    return {
      scope: 'user',
      rootDir: path.join(os.homedir(), '.agents', 'skills'),
      commandPrefix: '$',
    };
  }
}

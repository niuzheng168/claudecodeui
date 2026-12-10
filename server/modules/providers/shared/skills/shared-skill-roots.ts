import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { codeyBundledSkillsDir } from '@/modules/providers/shared/skills/codey-bundled-skills.js';
import type { ProviderSkill, ProviderSkillSource } from '@/shared/types.js';
import { addUniqueProviderSkillSource, findTopmostGitRoot } from '@/shared/utils.js';

type RelativeSkillDir = readonly string[];

const DEFAULT_PROJECT_SKILL_DIRS: readonly RelativeSkillDir[] = [
  ['.agents', 'skills'],
  ['.claude', 'skills'],
];

const DEFAULT_USER_SKILL_DIRS: readonly RelativeSkillDir[] = [
  ['.agents', 'skills'],
  ['.claude', 'skills'],
  ['.codex', 'skills'],
];

/**
 * Walks upward from `workspacePath` to `repoRoot` (inclusive), returning unique
 * ancestor directories in precedence order (nearest workspace folder first).
 */
export function getProjectSkillSearchRoots(workspacePath: string, repoRoot: string | null): string[] {
  const roots: string[] = [];
  const normalizedWorkspacePath = path.resolve(workspacePath);
  const normalizedRepoRoot = repoRoot ? path.resolve(repoRoot) : null;
  let currentPath = normalizedWorkspacePath;

  while (true) {
    roots.push(currentPath);
    if (!normalizedRepoRoot || currentPath === normalizedRepoRoot) {
      break;
    }

    const parentPath = path.dirname(currentPath);
    if (parentPath === currentPath) {
      break;
    }

    currentPath = parentPath;
  }

  return roots;
}

/**
 * Appends shared project/repo and user skill directories to `sources` in precedence order,
 * allowing every harness to discover skills stored under `.agents/skills`, `.claude/skills`,
 * and `~/.codex/skills` alongside any provider-specific folders, then the skills Codey ships.
 */
export async function appendSharedSkillSources(
  sources: ProviderSkillSource[],
  seenRootDirs: Set<string>,
  options: {
    workspacePath: string;
    commandPrefix: '/' | '$';
    projectScope: 'project' | 'repo';
    projectDirs?: readonly RelativeSkillDir[];
    userDirs?: readonly RelativeSkillDir[];
  },
): Promise<void> {
  const repoRoot = await findTopmostGitRoot(options.workspacePath);
  const projectDirs = options.projectDirs ?? DEFAULT_PROJECT_SKILL_DIRS;
  const userDirs = options.userDirs ?? DEFAULT_USER_SKILL_DIRS;

  for (const projectRoot of getProjectSkillSearchRoots(options.workspacePath, repoRoot)) {
    for (const segments of projectDirs) {
      addUniqueProviderSkillSource(sources, seenRootDirs, {
        scope: options.projectScope,
        rootDir: path.join(projectRoot, ...segments),
        commandPrefix: options.commandPrefix,
      });
    }
  }

  const homeDir = os.homedir();
  for (const segments of userDirs) {
    addUniqueProviderSkillSource(sources, seenRootDirs, {
      scope: 'user',
      rootDir: path.join(homeDir, ...segments),
      commandPrefix: options.commandPrefix,
    });
  }

  // Codey's own skills come last, so a user or repo skill of the same name wins.
  const bundledDir = codeyBundledSkillsDir();
  if (bundledDir) {
    addUniqueProviderSkillSource(sources, seenRootDirs, {
      scope: 'system',
      rootDir: bundledDir,
      commandPrefix: options.commandPrefix,
    });
  }
}

/**
 * Resolves all existing cross-platform skill root directories for a workspace,
 * used by runtimes (like Antigravity) that accept explicit `skills_paths`.
 */
export async function resolveExistingSharedSkillRoots(workspacePath: string): Promise<string[]> {
  const sources: ProviderSkillSource[] = [];
  const seenRootDirs = new Set<string>();
  await appendSharedSkillSources(sources, seenRootDirs, {
    workspacePath,
    commandPrefix: '$',
    projectScope: 'project',
  });
  return sources.map((source) => source.rootDir).filter((dir) => existsSync(dir));
}

/**
 * Resolves existing roots Codex does not scan by default: `.claude/skills`
 * (workspace up to git root + user home) and Codey's bundled skills, so Codex
 * can load shared Claude skills and Codey's own.
 */
export async function resolveExistingExtraClaudeSkillRoots(workspacePath: string): Promise<string[]> {
  const sources: ProviderSkillSource[] = [];
  const seenRootDirs = new Set<string>();
  await appendSharedSkillSources(sources, seenRootDirs, {
    workspacePath,
    commandPrefix: '$',
    projectScope: 'repo',
    projectDirs: [['.claude', 'skills']],
    userDirs: [['.claude', 'skills']],
  });
  return sources.map((source) => source.rootDir).filter((dir) => existsSync(dir));
}

/**
 * Extracts explicit skill tokens (`$skill-name` or `/skill-name`) from user text.
 * Matches only standalone tokens at the start of text or after whitespace so
 * filesystem paths (`/usr/bin`) and URLs are ignored.
 */
export function extractInvokedSkillTokens(text: string): Array<{ prefix: '/' | '$'; name: string }> {
  const tokens: Array<{ prefix: '/' | '$'; name: string }> = [];
  const seen = new Set<string>();
  const pattern = /(?:^|\s)([/$])([a-zA-Z0-9][a-zA-Z0-9._-]*)(?=$|[\s,.;:!?)'"])/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const prefix = match[1] as '/' | '$';
    const name = match[2];
    const key = `${prefix}${name.toLowerCase()}`;
    if (!seen.has(key)) {
      seen.add(key);
      tokens.push({ prefix, name });
    }
  }
  return tokens;
}

/**
 * Checks whether a path resides under one of the given root directories.
 */
export function isPathInsideAnyRoot(targetPath: string, roots: readonly string[]): boolean {
  const resolvedTarget = path.resolve(targetPath);
  return roots.some((root) => {
    const resolvedRoot = path.resolve(root);
    const relative = path.relative(resolvedRoot, resolvedTarget);
    return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
  });
}

/**
 * Deduplicates skills by normalized command/name while preserving precedence order.
 */
export function dedupeSkillsByCommand(skills: ProviderSkill[]): ProviderSkill[] {
  const seen = new Set<string>();
  return skills.filter((skill) => {
    const key = skill.command.toLowerCase();
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

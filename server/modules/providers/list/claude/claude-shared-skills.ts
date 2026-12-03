import os from 'node:os';
import path from 'node:path';

import { ClaudeSkillsProvider } from '@/modules/providers/list/claude/claude-skills.provider.js';
import {
  extractInvokedSkillTokens,
  getProjectSkillSearchRoots,
  isPathInsideAnyRoot,
} from '@/modules/providers/shared/skills/shared-skill-roots.js';
import type { ProviderSkill } from '@/shared/types.js';
import { findTopmostGitRoot } from '@/shared/utils.js';

/**
 * Returns cross-platform skills visible to Claude that live outside Claude Code's
 * native `.claude/skills` directories (for example `.agents/skills`, `~/.agents/skills`,
 * and `~/.codex/skills`) and do not collide with a native Claude skill of the same name.
 */
export async function resolveClaudeExternalSharedSkills(workspacePath?: string): Promise<ProviderSkill[]> {
  const resolvedWorkspace = path.resolve(workspacePath || process.cwd());
  const repoRoot = await findTopmostGitRoot(resolvedWorkspace);
  const nativeClaudeRoots = [
    ...getProjectSkillSearchRoots(resolvedWorkspace, repoRoot).map((root) => path.join(root, '.claude', 'skills')),
    path.join(os.homedir(), '.claude', 'skills'),
  ];

  const allSkills = await new ClaudeSkillsProvider().listSkills({ workspacePath: resolvedWorkspace });
  return allSkills
    .filter((skill) => (
      skill.scope !== 'plugin'
      && Boolean(skill.sourcePath)
      && !isPathInsideAnyRoot(skill.sourcePath, nativeClaudeRoots)
    ))
    .sort((left, right) => left.name.localeCompare(right.name));
}

/**
 * Formats a concise, deterministic `systemPrompt.append` block advertising
 * non-native shared skills so Claude Code discovers them alongside `.claude/skills`.
 */
export function buildClaudeSharedSkillsSystemPromptAppend(sharedSkills: readonly ProviderSkill[]): string | undefined {
  if (sharedSkills.length === 0) {
    return undefined;
  }

  const lines = sharedSkills.map((skill) => {
    const description = skill.description?.trim();
    return description
      ? `- ${skill.name} (${skill.sourcePath}): ${description}`
      : `- ${skill.name} (${skill.sourcePath})`;
  });

  return [
    'Shared cross-platform skills available in this workspace (in addition to native .claude/skills):',
    ...lines,
    'If a shared skill is relevant to the user request or explicitly referenced as /<name> or $<name>, read its SKILL.md file before proceeding.',
  ].join('\n');
}

/**
 * Rewrites explicit `/<skill>` or `$<skill>` invocations of non-native shared skills
 * so Claude Code reads the shared `SKILL.md` instead of rejecting `/<skill>` as an
 * unknown slash command.
 */
export function rewriteClaudeSharedSkillCommand(
  command: string,
  sharedSkills: readonly ProviderSkill[],
): string {
  if (sharedSkills.length === 0 || !command.trim()) {
    return command;
  }

  const byName = new Map(sharedSkills.map((skill) => [skill.name.toLowerCase(), skill]));
  const leadingMatch = command.trimStart().match(/^([/$])([a-zA-Z0-9][a-zA-Z0-9._-]*)(?:\s+([\s\S]*))?$/);
  if (leadingMatch) {
    const matched = byName.get(leadingMatch[2].toLowerCase());
    if (matched) {
      const rest = (leadingMatch[3] ?? '').trim();
      const header = `Use the shared skill "${matched.name}" by reading its instructions at ${matched.sourcePath} before proceeding.`;
      return rest ? `${header}\n\n${rest}` : header;
    }
  }

  const referenced = extractInvokedSkillTokens(command)
    .filter((token) => token.prefix === '$')
    .map((token) => byName.get(token.name.toLowerCase()))
    .filter((skill): skill is ProviderSkill => Boolean(skill));

  if (referenced.length === 0) {
    return command;
  }

  const unique = Array.from(new Map(referenced.map((skill) => [skill.sourcePath, skill])).values());
  const refs = unique.map((skill) => `- ${skill.name}: ${skill.sourcePath}`).join('\n');
  return `${command}\n\n<referenced_shared_skills>\nRead the SKILL.md file(s) below before proceeding:\n${refs}\n</referenced_shared_skills>`;
}

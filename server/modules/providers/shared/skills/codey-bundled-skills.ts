import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Skills Codey ships with the node for its own background workers (PR 持续攻坚, 深化落实); `codey-ado-plan` (统筹规划) beside them is only ever invoked by name. */
export const CODEY_PR_SHEPHERD_SKILL = 'codey-pr-shepherd';
export const CODEY_DEPLOY_VERIFY_SKILL = 'codey-deploy-verify';

/**
 * The packaged `shared/skills` root, in source and compiled builds, or null
 * when this build does not include it. Every harness lists it as a system
 * skill root so the skills can also be invoked by name in any session.
 */
export function codeyBundledSkillsDir(): string | null {
  for (const relative of [
    '../../../../../shared/skills',
    '../../../../../../shared/skills',
  ]) {
    const dir = fileURLToPath(new URL(relative, import.meta.url));
    if (existsSync(dir)) return dir;
  }
  return null;
}

/** Absolute path of a bundled skill's `SKILL.md`, for prompts that name it directly. */
export function codeyBundledSkillFile(name: string): string | null {
  const root = codeyBundledSkillsDir();
  if (!root) return null;
  const file = path.join(root, name, 'SKILL.md');
  return existsSync(file) ? file : null;
}

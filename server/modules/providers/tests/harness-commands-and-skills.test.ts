import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildClaudeSharedSkillsSystemPromptAppend,
  resolveClaudeExternalSharedSkills,
  rewriteClaudeSharedSkillCommand,
} from '@/modules/providers/list/claude/claude-shared-skills.js';
import { projectCodexDaemonItem } from '@/modules/providers/list/codex/codex-daemon-items.js';
import { parseCodexReviewCommand } from '@/modules/providers/list/codex/codex-shared-runtime.provider.js';
import { extractInvokedSkillTokens } from '@/modules/providers/shared/skills/shared-skill-roots.js';

const patchHomeDir = (nextHomeDir: string) => {
  const original = os.homedir;
  (os as any).homedir = () => nextHomeDir;
  return () => {
    (os as any).homedir = original;
  };
};

test('parseCodexReviewCommand parses default, base branch, commit, and custom review targets', () => {
  assert.deepEqual(parseCodexReviewCommand('/review'), { type: 'uncommittedChanges' });
  assert.deepEqual(parseCodexReviewCommand('  /review  '), { type: 'uncommittedChanges' });
  assert.deepEqual(parseCodexReviewCommand('/review base main'), { type: 'baseBranch', branch: 'main' });
  assert.deepEqual(parseCodexReviewCommand('/review --base release/1.0'), { type: 'baseBranch', branch: 'release/1.0' });
  assert.deepEqual(parseCodexReviewCommand('/review commit abc1234'), { type: 'commit', sha: 'abc1234', title: null });
  assert.deepEqual(parseCodexReviewCommand('/review --commit def5678'), { type: 'commit', sha: 'def5678', title: null });
  assert.deepEqual(parseCodexReviewCommand('/review focus on concurrency races'), {
    type: 'custom',
    instructions: 'focus on concurrency races',
  });
  assert.equal(parseCodexReviewCommand('not a review command'), undefined);
});

test('projectCodexDaemonItem projects enteredReviewMode and exitedReviewMode items cleanly', () => {
  const timestamp = '2026-12-03T12:00:00.000Z';
  const entered = projectCodexDaemonItem(
    { id: 'rev-1', type: 'enteredReviewMode', review: 'uncommitted changes' },
    'turn-1',
    timestamp,
  );
  assert.deepEqual(entered, [{
    uuid: 'rev-1',
    itemId: 'rev-1',
    timestamp,
    type: 'status_note',
    content: 'Started Codex code review: uncommitted changes',
  }]);

  const exited = projectCodexDaemonItem(
    { id: 'rev-2', type: 'exitedReviewMode', review: 'Looks good, no regressions found.' },
    'turn-1',
    timestamp,
  );
  assert.deepEqual(exited, [{
    uuid: 'rev-2',
    itemId: 'rev-2',
    timestamp,
    message: {
      role: 'assistant',
      content: 'Looks good, no regressions found.',
    },
  }]);
});

test('extractInvokedSkillTokens finds both /skill and $skill tokens cleanly', () => {
  assert.deepEqual(
    extractInvokedSkillTokens('Use $deploy-prod and /verify-build on $Deploy-Prod'),
    [
      { prefix: '$', name: 'deploy-prod' },
      { prefix: '/', name: 'verify-build' },
    ],
  );
  assert.deepEqual(extractInvokedSkillTokens('plain text with no skills'), []);
});

test('claude shared skills helpers expose external skills and rewrite explicit invocations', { concurrency: false }, async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-shared-skills-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  const nativeSkillDir = path.join(workspacePath, '.claude', 'skills', 'native-only');
  const sharedAgentsDir = path.join(workspacePath, '.agents', 'skills', 'shared-agent-skill');
  const sharedCodexDir = path.join(tempRoot, '.codex', 'skills', 'shared-codex-skill');
  await fs.mkdir(nativeSkillDir, { recursive: true });
  await fs.mkdir(sharedAgentsDir, { recursive: true });
  await fs.mkdir(sharedCodexDir, { recursive: true });

  await fs.writeFile(
    path.join(nativeSkillDir, 'SKILL.md'),
    '---\nname: native-only\ndescription: Native Claude skill\n---\n',
    'utf8',
  );
  await fs.writeFile(
    path.join(sharedAgentsDir, 'SKILL.md'),
    '---\nname: shared-agent-skill\ndescription: Shared from .agents\n---\n',
    'utf8',
  );
  await fs.writeFile(
    path.join(sharedCodexDir, 'SKILL.md'),
    '---\nname: shared-codex-skill\ndescription: Shared from ~/.codex\n---\n',
    'utf8',
  );

  const restoreHomeDir = patchHomeDir(tempRoot);
  try {
    const external = await resolveClaudeExternalSharedSkills(workspacePath);
    const names = external.map((skill) => skill.name).sort();
    // Codey's own skills (shared/skills) come with every workspace.
    // The old names are one-release stubs that point to the new ones.
    assert.deepEqual(names, ['codey-ado-plan', 'codey-brood', 'codey-deploy-verify', 'codey-oversee', 'codey-pr-shepherd', 'codey-siege', 'shared-agent-skill', 'shared-codex-skill']);

    const systemAppend = buildClaudeSharedSkillsSystemPromptAppend(external);
    assert.ok(systemAppend, 'expected non-empty system prompt append');
    assert.match(systemAppend, /shared-agent-skill/);
    assert.match(systemAppend, /shared-codex-skill/);
    assert.match(systemAppend, /codey-oversee \(.*shared\/skills\/codey-oversee\/SKILL\.md\)/);
    assert.match(systemAppend, /SKILL\.md/);

    const rewrittenSlash = rewriteClaudeSharedSkillCommand('/shared-agent-skill deploy staging', external);
    assert.match(rewrittenSlash, /Use the shared skill "shared-agent-skill"/);
    assert.match(rewrittenSlash, /deploy staging/);

    const rewrittenDollar = rewriteClaudeSharedSkillCommand('Please run $shared-codex-skill on this repo', external);
    assert.match(rewrittenDollar, /<referenced_shared_skills>/);
    assert.match(rewrittenDollar, /shared-codex-skill/);

    // Native Claude skills or unrelated prompts stay untouched
    assert.equal(rewriteClaudeSharedSkillCommand('/native-only run', external), '/native-only run');
    assert.equal(rewriteClaudeSharedSkillCommand('hello world', external), 'hello world');
  } finally {
    restoreHomeDir();
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

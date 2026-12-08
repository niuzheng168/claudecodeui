import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { CodeProbeService } from '../services/code-probe.service.js';

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
    encoding: 'utf8',
  });
}

async function createTempRepo(t: test.TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'codey-code-probe-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  git(dir, 'init', '-b', 'main');
  await mkdir(path.join(dir, 'src'), { recursive: true });
  await writeFile(path.join(dir, 'src/app.ts'), 'export const VERSION = "1.0";\nexport function greet() { return "hello"; }\n');
  await writeFile(path.join(dir, '.env'), 'SECRET_TOKEN=sk-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'initial commit');
  return dir;
}

test('CodeProbeService defaults to main branch and ignores dirty working tree and checked-out feature branch', async (t) => {
  const repo = await createTempRepo(t);
  const probe = new CodeProbeService();

  // Create feature branch with a new file, and also leave an uncommitted dirty file in working tree
  git(repo, 'checkout', '-b', 'feat/voice-v2');
  await writeFile(path.join(repo, 'src/feature.ts'), 'export const FEATURE = true;\n');
  git(repo, 'add', 'src/feature.ts');
  git(repo, 'commit', '-m', 'add feature.ts on feat/voice-v2');
  await writeFile(path.join(repo, 'src/uncommitted.ts'), 'export const DIRTY = true;\n');
  await writeFile(path.join(repo, 'src/app.ts'), 'export const VERSION = "DIRTY";\n');

  // Default ref_status resolves to main, NOT feat/voice-v2
  const def = await probe.probe({ op: 'ref_status', root: repo });
  assert.equal(def.defaultBranch, 'main');
  assert.equal(def.branch, null);
  assert.equal(def.branchExists, true);

  // stat_paths on default branch sees src/app.ts, does NOT see feat/voice-v2 or dirty files
  const statMain = await probe.probe({
    op: 'stat_paths', root: repo, ref: def.ref,
    paths: ['src/app.ts', 'src/feature.ts', 'src/uncommitted.ts', '.env'],
  }) as { results: Array<{ path: string; exists: boolean; blocked?: boolean }> };
  assert.deepEqual(statMain.results.map(r => [r.path, r.exists, Boolean(r.blocked)]), [
    ['src/app.ts', true, false],
    ['src/feature.ts', false, false],
    ['src/uncommitted.ts', false, false],
    ['.env', false, true],
  ]);

  // read_slice on default branch reads committed main content, NOT dirty working tree
  const sliceMain = await probe.probe({ op: 'read_slice', root: repo, ref: def.ref, path: 'src/app.ts', startLine: 1, endLine: 5 }) as { content: string };
  assert.match(sliceMain.content, /VERSION = "1\.0"/);
  assert.doesNotMatch(sliceMain.content, /DIRTY/);

  // Explicit feature branch probe sees src/feature.ts and reports mergedIntoDefault: false
  const featStatus = await probe.probe({ op: 'ref_status', root: repo, branch: 'feat/voice-v2' });
  assert.equal(featStatus.branchExists, true);
  assert.equal(featStatus.mergedIntoDefault, false);

  const statFeat = await probe.probe({
    op: 'stat_paths', root: repo, ref: featStatus.ref,
    paths: ['src/feature.ts'],
  }) as { results: Array<{ path: string; exists: boolean }> };
  assert.equal(statFeat.results[0].exists, true);

  // grep finds symbol on feature branch
  const grepRes = await probe.probe({ op: 'grep', root: repo, ref: featStatus.ref, pattern: 'FEATURE' }) as { matches: Array<{ path: string; line: number }> };
  assert.equal(grepRes.matches.length, 1);
  assert.equal(grepRes.matches[0].path, 'src/feature.ts');

  // After merging feat/voice-v2 into main, mergedIntoDefault becomes true
  git(repo, 'checkout', '--', 'src/app.ts');
  await rm(path.join(repo, 'src/uncommitted.ts'));
  git(repo, 'checkout', 'main');
  git(repo, 'merge', '--no-ff', 'feat/voice-v2', '-m', 'Merge feat/voice-v2');
  const mergedStatus = await probe.probe({ op: 'ref_status', root: repo, branch: 'feat/voice-v2' });
  assert.equal(mergedStatus.mergedIntoDefault, true);

  // Deleted unmerged branch reports branchExists: false, mergedIntoDefault: false
  const missingStatus = await probe.probe({ op: 'ref_status', root: repo, branch: 'feat/abandoned-branch' });
  assert.equal(missingStatus.branchExists, false);
  assert.equal(missingStatus.mergedIntoDefault, false);
});

test('CodeProbeService blocks sensitive files and path traversal', async (t) => {
  const repo = await createTempRepo(t);
  const probe = new CodeProbeService();

  await assert.rejects(
    probe.probe({ op: 'read_slice', root: repo, path: '.env' }),
    { statusCode: 403 },
  );
  await assert.rejects(
    probe.probe({ op: 'read_slice', root: repo, path: '../etc/passwd' }),
    { statusCode: 400 },
  );
  await assert.rejects(
    probe.probe({ op: 'git_log', root: repo, ref: '--exec=whoami' }),
    { statusCode: 400 },
  );
});

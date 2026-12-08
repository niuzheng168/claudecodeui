import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { CodeProbeService } from '../services/code-probe.service.js';
import { MaintenanceJobsService } from '../services/maintenance-jobs.service.js';
import { ProjectMemoryService } from '../services/project-memory.service.js';

const OWNER = 'alice';
const PROJECT = 'p-1111222233334444';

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

test('Weekly maintenance protects manual entries (staleWarning only), verifies code against main/branch, rolls up old releases, and supports one-click rollback', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'codey-maint-store-'));
  const repo = await mkdtemp(path.join(os.tmpdir(), 'codey-maint-repo-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(repo, { recursive: true, force: true });
  });

  // Setup a real git repo with main + one merged branch + one active branch
  git(repo, 'init', '-b', 'main');
  await mkdir(path.join(repo, 'src'), { recursive: true });
  await writeFile(path.join(repo, 'src/alive.ts'), 'export const ALIVE = true;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'init main');
  git(repo, 'checkout', '-b', 'feat/merged');
  await writeFile(path.join(repo, 'src/merged.ts'), 'export const MERGED = true;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'feat merged');
  git(repo, 'checkout', 'main');
  git(repo, 'merge', '--no-ff', 'feat/merged', '-m', 'Merge feat/merged');

  const store = new ProjectMemoryService({ root });
  const probe = new CodeProbeService();

  // 1. Manual entry referencing a deleted file -> MUST NOT be modified or archived, only receive staleWarning
  const manualEntry = (await store.create(OWNER, PROJECT, {
    kind: 'decision', title: 'Manual Rule', filename: 'manual-rule.md', mode: 'manual',
    body: 'Always check `src/deleted-module.ts` before deploying.',
  })).memory;

  // 2. Auto entry referencing a deleted file -> should be soft-archived as obsolete
  const obsoleteAuto = (await store.create(OWNER, PROJECT, {
    kind: 'experience', title: 'Old Bug', filename: 'old-bug.md', mode: 'auto',
    body: 'Workaround for `src/removed-legacy.ts` crash.',
  })).memory;

  // 3. Auto entry scoped to a merged feature branch -> should be promoted to main (branch cleared)
  const mergedBranchAuto = (await store.create(OWNER, PROJECT, {
    kind: 'fact', title: 'Merged Feature', filename: 'merged-feature.md', mode: 'auto', branch: 'feat/merged',
    body: 'Added `src/merged.ts` for new workflow.',
  })).memory;

  // 4. Auto entry scoped to an abandoned/deleted branch -> should be archived
  const abandonedBranchAuto = (await store.create(OWNER, PROJECT, {
    kind: 'fact', title: 'Abandoned Idea', filename: 'abandoned.md', mode: 'auto', branch: 'feat/never-merged',
    body: 'Draft notes for abandoned branch.',
  })).memory;

  // 5. Six release notes -> keep latest 3 active, rollup older 3 into a compact rollup file
  for (let i = 1; i <= 6; i++) {
    await store.create(OWNER, PROJECT, {
      kind: 'fact', title: `codey 0.3.${i} release`, filename: `codey-0.3.${i}-release.md`, mode: 'auto',
      body: `Released version 0.3.${i} with minor fixes.`,
    });
  }

  // 6. Active evergreen auto entry referencing an existing file -> stays active & gets verified commit
  const aliveAuto = (await store.create(OWNER, PROJECT, {
    kind: 'fact', title: 'Alive Module', filename: 'alive-module.md', mode: 'auto',
    body: 'Core logic lives in `src/alive.ts`.',
  })).memory;

  const worker = new MaintenanceJobsService(
    store,
    async (_url, body) => ({ ...(await probe.probe({ ...(body as Record<string, unknown>), root: repo })), codeNodeId: 'n-aaaaaaaaaaaaaaaaaaaaaaaa' }),
    undefined,
    { maxMutationsPerRun: 20 },
  );

  const run = await worker.runNow(OWNER, PROJECT, { trigger: 'manual', deep: true });
  assert.equal(run.status, 'completed');
  assert.equal(run.defaultBranch, 'main');
  assert.ok(run.verifiedCommit);
  assert.equal(run.stats.flaggedManual, 1);
  assert.equal(run.stats.archived, 2); // obsoleteAuto + abandonedBranchAuto
  assert.equal(run.stats.promotedBranch, 1); // mergedBranchAuto
  assert.equal(run.stats.rolledUp, 3); // 3 older release notes

  // Verify manual entry was NOT modified or archived, only flagged with staleWarning
  const listed = await store.list(OWNER, PROJECT);
  const manualAfter = listed.memory.find(m => m.id === manualEntry.id)!;
  assert.equal(manualAfter.version, manualEntry.version);
  assert.equal(manualAfter.body, manualEntry.body);
  assert.equal(manualAfter.archived, undefined);
  assert.ok(manualAfter.staleWarning?.reason.includes('src/deleted-module.ts'));

  // Verify obsolete & abandoned auto entries are soft-archived and excluded from briefs & default search
  const obsoleteAfter = listed.memory.find(m => m.id === obsoleteAuto.id)!;
  assert.equal(obsoleteAfter.archived, true);
  assert.equal(obsoleteAfter.archivedReason, 'obsolete');

  const abandonedAfter = listed.memory.find(m => m.id === abandonedBranchAuto.id)!;
  assert.equal(abandonedAfter.archived, true);
  assert.equal(abandonedAfter.archivedReason, 'branch_deleted_unmerged');

  // Verify merged branch entry was promoted (branch removed)
  const mergedAfter = listed.memory.find(m => m.id === mergedBranchAuto.id)!;
  assert.equal(mergedAfter.branch, undefined);
  assert.equal(mergedAfter.archived, undefined);

  // Verify alive entry stayed active and got verified commit
  const aliveAfter = listed.memory.find(m => m.id === aliveAuto.id)!;
  assert.equal(aliveAfter.archived, undefined);
  assert.equal(aliveAfter.lastVerifiedCommit, run.verifiedCommit);

  // Briefs exclude archived entries
  const briefs = await store.briefs(OWNER, { projects: [{ id: PROJECT }] });
  const briefIds = new Set(briefs.projects[0].topics.map((topic: { id: string }) => topic.id));
  assert.ok(briefIds.has(manualEntry.id));
  assert.ok(briefIds.has(aliveAuto.id));
  assert.ok(!briefIds.has(obsoleteAuto.id));
  assert.ok(!briefIds.has(abandonedBranchAuto.id));

  // Default search excludes archived entries but hints archivedMatchCount; includeArchived=true finds them
  const searchDefault = await store.search(OWNER, PROJECT, { query: 'removed-legacy' });
  assert.equal(searchDefault.entries.some((e: { id: string }) => e.id === obsoleteAuto.id), false);
  assert.equal(searchDefault.archivedMatchCount, 1);

  const searchAll = await store.search(OWNER, PROJECT, { query: 'removed-legacy', includeArchived: true });
  assert.equal(searchAll.entries.some((e: { id: string }) => e.id === obsoleteAuto.id), true);

  // Reading manual entry surfaces staleWarning and increments accessCount without changing revision
  const revBeforeRead = (await store.list(OWNER, PROJECT)).revision;
  const readManual = await store.read(OWNER, PROJECT, { id: manualEntry.id });
  assert.ok(readManual.staleWarning);
  assert.equal((await store.list(OWNER, PROJECT)).revision, revBeforeRead);

  // One-click rollback restores everything cleanly
  const rollback = await store.rollbackMaintenanceRun(OWNER, PROJECT, run.runId);
  assert.equal(rollback.rolledBack, true);
  assert.equal(rollback.status, 'rolled_back');

  const afterRollback = await store.list(OWNER, PROJECT);
  assert.equal(afterRollback.memory.find(m => m.id === manualEntry.id)?.staleWarning, undefined);
  assert.equal(afterRollback.memory.find(m => m.id === obsoleteAuto.id)?.archived, undefined);
  assert.equal(afterRollback.memory.find(m => m.id === mergedBranchAuto.id)?.branch, 'feat/merged');
  // Rollup file created by the run is removed on rollback
  assert.equal(afterRollback.memory.some(m => m.lifecycle === 'rollup'), false);
});

test('Tiered aging archives cold evergreen auto topics ONLY when active count exceeds soft limit, and degrades gracefully when code node is offline', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'codey-maint-aging-'));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });

  const store = new ProjectMemoryService({ root });
  const createdIds: string[] = [];
  for (let i = 0; i < 6; i++) {
    const m = (await store.create(OWNER, PROJECT, {
      kind: 'fact', title: `Evergreen ${i}`, filename: `evergreen-${i}.md`, mode: 'auto',
      body: `Long-term architecture note ${i}.`,
    })).memory;
    createdIds.push(m.id);
  }
  // Read entry 0 once so it has accessCount = 1 (not cold!)
  await store.read(OWNER, PROJECT, { id: createdIds[0] });

  // Simulate 200 days passing, code node offline (503), softLimit = 4
  const futureNow = Date.now() + 200 * 86400_000;
  const worker = new MaintenanceJobsService(
    store,
    async () => { const err = new Error('offline') as Error & { status: number }; err.status = 503; throw err; },
    undefined,
    { now: () => futureNow, activeSoftLimit: 4, coldEvergreenDays: 180, maxMutationsPerRun: 10 },
  );

  const run = await worker.runNow(OWNER, PROJECT, { trigger: 'weekly' });
  assert.equal(run.status, 'completed');
  assert.equal(run.codeNodeId, null);
  // Excess = 6 - 4 = 2 cold evergreen entries archived
  assert.equal(run.stats.archived, 2);

  const after = await store.list(OWNER, PROJECT);
  // Entry 0 was read, so it MUST NOT be cold-archived
  assert.equal(after.memory.find(m => m.id === createdIds[0])?.archived, undefined);
  const coldArchived = after.memory.filter(m => m.archivedReason === 'cold_evergreen');
  assert.equal(coldArchived.length, 2);
});

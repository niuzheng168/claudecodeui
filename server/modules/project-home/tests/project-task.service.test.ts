import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { ProjectTaskService, readTaskInput, refreshHomeCheckouts } from '@/modules/project-home/services/project-task.service.js';

const SCRIPT = fileURLToPath(new URL('../../../../shared/project-task/task.mjs', import.meta.url));
const IDENTITY = ['-c', 'user.name=t', '-c', 'user.email=t@example.com'];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();
}

async function commit(checkout: string, file: string, text: string): Promise<string> {
  await writeFile(path.join(checkout, file), text);
  git(checkout, 'add', '.');
  git(checkout, ...IDENTITY, 'commit', '-q', '-m', file);
  return git(checkout, 'rev-parse', 'HEAD');
}

/**
 * A main folder with two checkouts cloned from bare repositories (vienna on
 * master, spec on main), and `upstream`, another clone of vienna, to change
 * the remote with as someone else would.
 */
async function fixture(t: test.TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'codey-project-task-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, 'voice-agent');
  await mkdir(home);
  for (const [name, branch] of [['vienna', 'master'], ['spec', 'main']]) {
    const source = path.join(root, `${name}-source`);
    await mkdir(source);
    git(source, 'init', '-q', '-b', branch);
    await commit(source, 'README.md', `${name}\n`);
    git(root, 'clone', '-q', '--bare', source, path.join(root, `${name}.git`));
    git(home, 'clone', '-q', path.join(root, `${name}.git`), name);
  }
  // Not a repository: a notes folder, and the folders Codey makes.
  await mkdir(path.join(home, 'notes'));
  const upstream = path.join(root, 'upstream');
  git(root, 'clone', '-q', path.join(root, 'vienna.git'), upstream);
  const sessions = new Map<string, number>();
  const refreshed: string[] = [];
  const service = new ProjectTaskService({
    register: async (taskPath) => `cli-${path.basename(taskPath)}`,
    sessions: (taskPath) => sessions.get(taskPath) ?? 0,
    script: () => SCRIPT,
    refresh: (homePath) => { refreshed.push(homePath); },
    now: () => new Date('2026-12-17T12:00:00Z'),
  });
  const run = (taskPath: string, ...args: string[]) => {
    const result = spawnSync(process.execPath, [path.join(taskPath, '.codey', 'task.mjs'), ...args], { cwd: taskPath, encoding: 'utf8' });
    return { code: result.status, out: result.stdout, err: result.stderr };
  };
  return { root, home, upstream, service, sessions, refreshed, run };
}

const task = (name: string, extra: Partial<ReturnType<typeof readTaskInput>> = {}) => ({
  name, branch: name.replace(/^codey-(task|ado)-/, (_, kind) => `codey/${kind === 'ado' ? 'wi' : 'task'}-`), title: null, link: null, project: null, ...extra,
});

test('a task is read strictly: its name, branch and what it is about', () => {
  assert.deepEqual(readTaskInput({ name: 'codey-ado-42013', branch: 'zhn/wi-42013', title: 'Trace staging', link: 'https://dev.azure.com/o/p/_workitems/edit/42013' }),
    { name: 'codey-ado-42013', branch: 'zhn/wi-42013', title: 'Trace staging', link: 'https://dev.azure.com/o/p/_workitems/edit/42013', project: null });
  for (const value of [{ name: 'codey-task-1' }, { name: 'task-1', branch: 'b' }, { name: 'codey-task-x', branch: 'b' },
    { name: 'codey-task-1', branch: 'a b' }, { name: 'codey-task-1', branch: 'b', link: 'javascript:x' }, { name: 'codey-task-1', branch: 'b', title: 'a\nb' },
    { name: 'codey-task-1', branch: 'b', other: 1 }, null, 'codey-task-1']) {
    assert.throws(() => readTaskInput(value), /invalid|must|Expected|unsupported/, JSON.stringify(value));
  }
});

test('a task folder is made once, with its helper and the instructions every harness reads', async (t) => {
  const { home, service, refreshed } = await fixture(t);
  const opened = await service.open(home, task('codey-ado-42013', { title: 'Trace staging', link: 'https://dev.azure.com/o/p/_workitems/edit/42013', project: 'Voice Agent' }));
  const folder = path.join(home, 'tasks', 'codey-ado-42013');
  assert.deepEqual(opened, { path: folder, name: 'codey-ado-42013', branch: 'codey/wi-42013', created: true, projectId: 'cli-codey-ado-42013' });
  assert.deepEqual((await readdir(folder)).sort(), ['.codey', 'AGENTS.md', 'CLAUDE.md']);
  assert.equal(await readFile(path.join(folder, 'CLAUDE.md'), 'utf8'), '@AGENTS.md\n', 'Claude Code reads CLAUDE.md, which imports AGENTS.md');
  const agents = await readFile(path.join(folder, 'AGENTS.md'), 'utf8');
  assert.match(agents, /^# codey-ado-42013\n/);
  assert.match(agents, /项目「Voice Agent」/);
  assert.match(agents, /工单：\[Trace staging\]\(https:\/\/dev\.azure\.com\/o\/p\/_workitems\/edit\/42013\)/);
  assert.match(agents, /（spec、vienna）/, 'the main folder\'s repositories, not the notes folder');
  assert.ok(agents.includes(`node "${path.join(folder, '.codey', 'task.mjs')}" worktree vienna`));
  assert.match(agents, /codey\/wi-42013/);
  assert.match(agents, /不会自动加载/);
  assert.deepEqual(JSON.parse(await readFile(path.join(folder, '.codey', 'task.json'), 'utf8')), {
    schema: 1, name: 'codey-ado-42013', branch: 'codey/wi-42013', home, title: 'Trace staging',
    link: 'https://dev.azure.com/o/p/_workitems/edit/42013', project: 'Voice Agent', createdAt: '2026-12-17T12:00:00.000Z',
  });
  assert.deepEqual(refreshed, [home], 'the main folder\'s checkouts are brought up to date');

  // Opened again (a cross-check, an execution): the same folder, branch and instructions.
  await writeFile(path.join(folder, 'AGENTS.md'), 'edited\n');
  const again = await service.open(home, task('codey-ado-42013', { branch: 'other/branch' }));
  assert.deepEqual([again.created, again.branch], [false, 'codey/wi-42013']);
  assert.equal(await readFile(path.join(folder, 'AGENTS.md'), 'utf8'), 'edited\n');
  assert.deepEqual(refreshed, [home]);

  await assert.rejects(service.open(path.join(home, 'missing'), task('codey-task-0001')), { code: 'PROJECT_HOME_MISSING' });
});

test('the helper adds a worktree of a repository on the task branch from the fresh default branch, once', async (t) => {
  const { home, upstream, service, run } = await fixture(t);
  const { path: folder } = await service.open(home, task('codey-task-0001'));
  // Someone pushes to master after the main checkout was cloned: the worktree starts from that.
  const latest = await commit(upstream, 'fix.txt', 'fix\n');
  git(upstream, 'push', '-q', 'origin', 'master');

  const added = run(folder, 'worktree', 'vienna');
  assert.equal(added.code, 0, added.err);
  const worktree = path.join(folder, 'vienna');
  assert.match(added.out, new RegExp(`worktree：${worktree.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(added.out, /分支：codey\/task-0001（从 origin\/master 开始）/);
  assert.equal(git(worktree, 'branch', '--show-current'), 'codey/task-0001');
  assert.equal(git(worktree, 'rev-parse', 'HEAD'), latest);
  assert.equal(spawnSync('git', ['rev-parse', '--abbrev-ref', '@{upstream}'], { cwd: worktree }).status, 128, 'no upstream until pushed: a plain push cannot land on master');
  assert.equal(git(path.join(home, 'vienna'), 'branch', '--show-current'), 'master', 'the main checkout stays on its branch');

  const repeated = run(folder, 'worktree', 'vienna');
  assert.equal(repeated.code, 0);
  assert.match(repeated.out, /已经有了：.*\n分支：codey\/task-0001/);

  const unknown = run(folder, 'worktree', 'notes');
  assert.equal(unknown.code, 1);
  assert.match(unknown.err, /没有仓库 notes；有：spec、vienna/);
  assert.equal(run(folder, 'worktree', '../vienna').code, 1);
  await mkdir(path.join(folder, 'spec'));
  assert.match(run(folder, 'worktree', 'spec').err, /已存在，但不是 spec 的 worktree/);

  await writeFile(path.join(worktree, 'change.txt'), 'x\n');
  const status = run(folder, 'status');
  assert.equal(status.code, 0);
  assert.match(status.out, /- vienna：分支 codey\/task-0001，1 个文件没提交，还没推送/);
  assert.match(status.out, /主目录里的仓库：spec、vienna/);
});

test('a task branch already on the remote is continued, not started over', async (t) => {
  const { root, home, service, run } = await fixture(t);
  // Another machine worked on the item and pushed its branch.
  const elsewhere = path.join(root, 'elsewhere');
  git(root, 'clone', '-q', path.join(root, 'vienna.git'), elsewhere);
  git(elsewhere, 'checkout', '-q', '-b', 'codey/wi-7');
  const pushed = await commit(elsewhere, 'work.txt', 'work\n');
  git(elsewhere, 'push', '-q', 'origin', 'codey/wi-7');

  const { path: folder } = await service.open(home, task('codey-ado-7'));
  const added = run(folder, 'worktree', 'vienna');
  assert.equal(added.code, 0, added.err);
  assert.match(added.out, /从 远端已有的 origin\/codey\/wi-7 开始/);
  const worktree = path.join(folder, 'vienna');
  assert.equal(git(worktree, 'rev-parse', 'HEAD'), pushed);
  assert.equal(git(worktree, 'rev-parse', '--abbrev-ref', '@{upstream}'), 'origin/codey/wi-7');
});

test('a task started by hand that nothing happened in is used again before taking another number', async (t) => {
  const { home, service, sessions, run } = await fixture(t);
  assert.equal(await service.reusable(home), null);
  for (const name of ['codey-task-0007', 'codey-task-0012', 'codey-task-0010', 'codey-ado-99']) await service.open(home, task(name));
  const folder = (name: string) => path.join(home, 'tasks', name);
  assert.equal((await service.reusable(home))?.name, 'codey-task-0012', 'the newest');

  sessions.set(folder('codey-task-0012'), 1);
  assert.equal((await service.reusable(home))?.name, 'codey-task-0010');
  // A worktree, or anything else the agent left, means the task was worked on.
  assert.equal(run(folder('codey-task-0010'), 'worktree', 'spec').code, 0);
  const reused = await service.reusable(home);
  assert.deepEqual([reused?.name, reused?.branch, reused?.created, reused?.projectId], ['codey-task-0007', 'codey/task-0007', false, 'cli-codey-task-0007']);
  await writeFile(path.join(folder('codey-task-0007'), 'notes.md'), 'x');
  assert.equal(await service.reusable(home), null, 'a work item\'s folder is never handed out');
});

test('the main folder\'s clean checkouts on their default branch are fast-forwarded; others are left alone', async (t) => {
  const { root, home, upstream } = await fixture(t);
  const latest = await commit(upstream, 'fix.txt', 'fix\n');
  git(upstream, 'push', '-q', 'origin', 'master');
  const spec = path.join(root, 'spec-upstream');
  git(root, 'clone', '-q', path.join(root, 'spec.git'), spec);
  await commit(spec, 'spec.txt', 'spec\n');
  git(spec, 'push', '-q', 'origin', 'main');
  const specBefore = git(path.join(home, 'spec'), 'rev-parse', 'HEAD');
  // spec has a local change: it is not touched.
  await writeFile(path.join(home, 'spec', 'README.md'), 'edited\n');

  await refreshHomeCheckouts(home);
  assert.equal(git(path.join(home, 'vienna'), 'rev-parse', 'HEAD'), latest);
  assert.equal(git(path.join(home, 'spec'), 'rev-parse', 'HEAD'), specBefore);
  assert.equal(await readFile(path.join(home, 'spec', 'README.md'), 'utf8'), 'edited\n');
});

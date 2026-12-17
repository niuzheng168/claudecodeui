import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import express from 'express';

import { createProjectHomeRoutes } from '@/modules/project-home/project-home.routes.js';
import { ProjectHomeService, displayRemote, readHome, readRepos } from '@/modules/project-home/services/project-home.service.js';

const GITHUB = 'https://github.com/contoso/vienna';
const ADO = 'https://msazure@dev.azure.com/msazure/One/_git/spec';

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'codey-project-home-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const remotes = path.join(root, 'remotes');
  const workspace = path.join(root, 'home');
  await mkdir(workspace);
  // A bare repository with one commit stands in for each remote.
  const source = path.join(root, 'source');
  await mkdir(source);
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  git(source, 'init', '-q', '-b', 'main');
  await writeFile(path.join(source, 'README.md'), 'hello\n');
  git(source, 'add', '.');
  git(source, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'init');
  git(root, 'clone', '-q', '--bare', source, path.join(remotes, 'vienna.git'));
  git(root, 'clone', '-q', '--bare', source, path.join(remotes, 'spec.git'));
  const clones: Array<{ url: string; env: NodeJS.ProcessEnv }> = [];
  const service = new ProjectHomeService({
    root: workspace,
    validatePath: async () => ({ valid: true }),
    credentials: async (url) => (url === ADO ? { CODEY_TEST_CREDENTIAL: 'ado' } : {}),
    spawnClone: (url, target, env) => {
      clones.push({ url, env });
      const name = url.split('/').pop() as string;
      return spawn('git', ['clone', '--progress', '--', path.join(remotes, `${name}.git`), target], { stdio: ['ignore', 'pipe', 'pipe'] });
    },
    // The fixtures' origin is a local path; read what the clone recorded.
    readRemote: async (checkout) => execFileSync('git', ['config', '--get', 'remote.origin.url'], { cwd: checkout }).toString().trim(),
  });
  return { root, workspace, service, clones };
}

async function settled(service: ProjectHomeService, home: string[], repos: ReturnType<typeof readRepos>) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const status = await service.status(home, repos);
    if (status.repos.every((repo) => !['queued', 'cloning'].includes(repo.state))) return status;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('clones did not finish');
}

test('the main folder and repositories are read strictly', () => {
  assert.deepEqual(readHome('~/voice-agent'), ['voice-agent']);
  assert.deepEqual(readHome('g\\voice-agent/'), ['g', 'voice-agent']);
  for (const value of ['', '~', '/home/me/x', '../x', 'a/../b', '.hidden', 'a/b/c/d/e', 7, null]) {
    assert.throws(() => readHome(value), /home must be/, String(value));
  }
  assert.deepEqual(readRepos([{ name: 'spec', url: ADO }, { name: 'v', url: 'git@ssh.dev.azure.com:v3/msazure/One/v' }]).map((repo) => repo.name), ['spec', 'v']);
  for (const repos of [
    [{ name: 'x', url: 'https://me:secret@github.com/a/x' }], [{ name: 'x', url: '--upload-pack=touch /tmp/x' }],
    [{ name: 'x', url: 'file:///tmp/x' }], [{ name: '.git', url: GITHUB }], [{ name: 'x', url: GITHUB }, { name: 'X', url: ADO }],
    [{ url: GITHUB }], [{ name: 'x', url: GITHUB, branch: 'main' }], 'x',
  ]) {
    assert.throws(() => readRepos(repos), /repo|url/, JSON.stringify(repos));
  }
  assert.equal(displayRemote('https://user:pat@dev.azure.com/o/p/_git/r'), 'https://dev.azure.com/o/p/_git/r');
  assert.equal(displayRemote('git@github.com:a/b.git'), 'git@github.com:a/b.git');
});

test('prepare creates the main folder, clones what is missing and leaves what is there', async (t) => {
  const { workspace, service, clones } = await fixture(t);
  const home = ['voice-agent'];
  const repos = readRepos([{ name: 'vienna', url: GITHUB }, { name: 'spec', url: ADO }, { name: 'notes', url: 'https://github.com/contoso/notes' }]);
  const homePath = path.join(workspace, 'voice-agent');

  const before = await service.status(home, repos);
  assert.deepEqual([before.path, before.exists, before.repos.map((repo) => repo.state)], [homePath, false, ['missing', 'missing', 'missing']]);

  // Something else already sits where one repository goes: it is reported, never replaced.
  await mkdir(path.join(homePath, 'notes'), { recursive: true });
  const started = await service.prepare(home, repos);
  assert.equal(started.exists, true);
  assert.deepEqual(started.repos.map((repo) => repo.state), ['cloning', 'cloning', 'not-git']);
  const done = await settled(service, home, repos);
  assert.deepEqual(done.repos.map((repo) => [repo.name, repo.state, repo.branch]), [
    ['vienna', 'ready', 'main'], ['spec', 'ready', 'main'], ['notes', 'not-git', undefined],
  ]);
  assert.ok(done.repos[0].remote?.endsWith('vienna.git'));
  assert.equal(clones.find((clone) => clone.url === ADO)?.env.CODEY_TEST_CREDENTIAL, 'ado');
  assert.equal(clones[0].env.GIT_TERMINAL_PROMPT, '0');
  assert.deepEqual((await readdir(homePath)).sort(), ['notes', 'spec', 'vienna'], 'no staging folder is left behind');

  // Preparing again clones nothing.
  await service.prepare(home, repos);
  assert.equal(clones.length, 2);
});

test('a failed or stalled clone leaves no folder, reports why, and is tried again on the next prepare', async (t) => {
  const { workspace } = await fixture(t);
  let mode: 'fail' | 'stall' = 'fail';
  const service = new ProjectHomeService({
    root: workspace,
    validatePath: async () => ({ valid: true }),
    credentials: async () => ({}),
    idleMs: 50,
    spawnClone: (_url, target) => {
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: () => child.emit('close', null) });
      void mkdir(target, { recursive: true }).then(() => {
        if (mode === 'fail') {
          child.stderr.write("Cloning into 'x'...\nfatal: Authentication failed for 'https://github.com/contoso/vienna/'\n");
          setTimeout(() => child.emit('close', 128), 5);
        }
      });
      return child;
    },
  });
  const repos = readRepos([{ name: 'vienna', url: GITHUB }]);
  await service.prepare(['va'], repos);
  const failed = await settled(service, ['va'], repos);
  assert.equal(failed.repos[0].state, 'failed');
  assert.match(failed.repos[0].error ?? '', /凭据/);
  assert.deepEqual(await readdir(path.join(workspace, 'va')), []);

  mode = 'stall';
  assert.equal((await service.prepare(['va'], repos)).repos[0].state, 'cloning');
  const stalled = await settled(service, ['va'], repos);
  assert.match(stalled.repos[0].error ?? '', /没有进展/);
});

test('the routes take only { home, repos } or a task, and answer with the status or the task folder', async (t) => {
  const calls: unknown[] = [];
  const app = express();
  app.use(express.json());
  const view = { path: '/h/va/tasks/codey-task-0001', name: 'codey-task-0001', branch: 'codey/task-0001', created: true, projectId: 'p1' };
  app.use('/api/project-home', createProjectHomeRoutes({
    status: async (home, repos) => { calls.push(['status', home, repos]); return { path: '/h/va', exists: false, repos: [], tasks: true }; },
    prepare: async (home, repos) => { calls.push(['prepare', home, repos]); return { path: '/h/va', exists: true, repos: [], tasks: true }; },
    resolve: async (home) => `/h/${home.join('/')}`,
  }, {
    open: async (home, task) => { calls.push(['open', home, task]); return view; },
    reusable: async (home) => { calls.push(['reusable', home]); return null; },
  }));
  app.use((error: { statusCode?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(error.statusCode ?? 500).json({ success: false });
  });
  const server = app.listen(0);
  t.after(() => server.close());
  const { port } = server.address() as { port: number };
  const post = (route: string, body: unknown) => fetch(`http://127.0.0.1:${port}/api/project-home/${route}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const status = await post('status', { home: 'va', repos: [{ name: 'vienna', url: GITHUB }] });
  assert.deepEqual(await status.json(), { success: true, data: { path: '/h/va', exists: false, repos: [], tasks: true } });
  assert.equal((await post('prepare', { home: 'va' })).status, 200);
  assert.deepEqual(calls.splice(0), [['status', ['va'], [{ name: 'vienna', url: GITHUB }]], ['prepare', ['va'], []]]);
  assert.equal((await post('prepare', { home: 'va', path: '/etc' })).status, 400);
  assert.equal((await post('prepare', { home: '/etc' })).status, 400);

  const opened = await post('tasks', { home: '~/va', name: 'codey-task-0001', branch: 'codey/task-0001' });
  assert.deepEqual(await opened.json(), { success: true, data: view });
  assert.deepEqual(await (await post('tasks/reusable', { home: 'va' })).json(), { success: true, data: { task: null } });
  assert.deepEqual(calls.splice(0), [
    ['open', '/h/va', { name: 'codey-task-0001', branch: 'codey/task-0001', title: null, link: null, project: null }], ['reusable', '/h/va'],
  ]);
  for (const bad of [{ home: 'va', name: '../etc', branch: 'b' }, { home: 'va', name: 'codey-task-1', branch: 'a..b' },
    { home: 'va', name: 'codey-task-1', branch: 'b', path: '/etc' }, { home: '/etc', name: 'codey-task-1', branch: 'b' }]) {
    assert.equal((await post('tasks', bad)).status, 400, JSON.stringify(bad));
  }
  assert.deepEqual(calls, []);
});

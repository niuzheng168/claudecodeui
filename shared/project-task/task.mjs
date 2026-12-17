#!/usr/bin/env node
// A Codey task folder's helper (codey/docs/codey-project-home.md §8). The node
// copies it into every task folder as `.codey/task.mjs`; the agent working
// there runs it through its shell, whichever harness it is:
//
//   node <task folder>/.codey/task.mjs worktree <repo>   a worktree of <repo> on the task's branch, at <task folder>/<repo>
//   node <task folder>/.codey/task.mjs status            the task's worktrees: branch, upstream, uncommitted changes
//
// `.codey/task.json` beside it names the task, its branch and the main folder
// holding the repositories' checkouts. Plain Node and git, no dependencies.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const FETCH_TIMEOUT_MS = 5 * 60_000;
const ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };

const here = path.dirname(fileURLToPath(import.meta.url));
const taskDir = path.dirname(here);

class Failure extends Error {}

function git(args, cwd, { timeout = 60_000 } = {}) {
  return execFileSync('git', args, {
    cwd, env: ENV, encoding: 'utf8', timeout, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024,
  }).trim();
}

function tryGit(args, cwd, options) {
  try {
    return git(args, cwd, options);
  } catch {
    return null;
  }
}

function gitError(error) {
  const text = String(error?.stderr || error?.message || error).trim().split('\n').filter(Boolean).slice(-3).join(' ');
  return text || 'git failed';
}

function same(left, right) {
  try {
    const [a, b] = [realpathSync(left), realpathSync(right)];
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

function readTask() {
  let task;
  try {
    task = JSON.parse(readFileSync(path.join(here, 'task.json'), 'utf8'));
  } catch {
    throw new Failure(`读不到 ${path.join(here, 'task.json')}，这不是 Codey 建的任务目录`);
  }
  if (typeof task?.branch !== 'string' || typeof task?.home !== 'string') throw new Failure('task.json 缺少 branch 或 home');
  return task;
}

/** The main folder's repositories: its folders that are the root of their own Git checkout. */
function repositories(home) {
  let names = [];
  try {
    names = readdirSync(home, { withFileTypes: true }).filter((entry) => entry.isDirectory() && SEGMENT.test(entry.name)
      && entry.name !== 'tasks' && !entry.name.endsWith('-worktrees')).map((entry) => entry.name);
  } catch {
    return [];
  }
  return names.filter((name) => existsSync(path.join(home, name, '.git'))).sort((a, b) => a.localeCompare(b));
}

/** `origin/master` or the like: what origin's HEAD names, else origin/main or origin/master. */
function defaultBranch(checkout) {
  const named = tryGit(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], checkout);
  if (named) return named;
  for (const candidate of ['origin/main', 'origin/master']) {
    if (tryGit(['rev-parse', '--verify', '--quiet', `refs/remotes/${candidate}`], checkout) !== null) return candidate;
  }
  return null;
}

function worktree(task, repo) {
  if (!repo || !SEGMENT.test(repo)) throw new Failure('用法：node task.mjs worktree <仓库目录名>');
  const available = repositories(task.home);
  const checkout = path.join(task.home, repo);
  const top = existsSync(checkout) ? tryGit(['rev-parse', '--show-toplevel'], checkout) : null;
  if (!top || !same(top, checkout)) {
    throw new Failure(`主目录 ${task.home} 里没有仓库 ${repo}${available.length ? `；有：${available.join('、')}` : ''}`);
  }
  const target = path.join(taskDir, repo);
  if (existsSync(target)) {
    // git prints the common directory relative to where it runs, or absolute.
    const commonDir = (cwd) => {
      const value = tryGit(['rev-parse', '--git-common-dir'], cwd);
      return value ? path.resolve(cwd, value) : null;
    };
    const [common, mainCommon] = [commonDir(target), commonDir(checkout)];
    const root = tryGit(['rev-parse', '--show-toplevel'], target);
    if (common && mainCommon && same(common, mainCommon) && root && same(root, target)) {
      const branch = tryGit(['branch', '--show-current'], target) || '（detached）';
      console.log(`已经有了：${target}\n分支：${branch}`);
      return;
    }
    throw new Failure(`${target} 已存在，但不是 ${repo} 的 worktree；没有动它`);
  }

  const base = defaultBranch(checkout);
  const notes = [];
  if (base) {
    try {
      git(['fetch', '--quiet', '--no-tags', 'origin', base.replace(/^origin\//, '')], checkout, { timeout: FETCH_TIMEOUT_MS });
    } catch (error) {
      notes.push(`fetch ${base} 失败，用上次 fetch 到的版本：${gitError(error)}`);
    }
  }
  // The branch may already be on the remote, pushed from another machine; it is then continued, not started over.
  tryGit(['fetch', '--quiet', '--no-tags', 'origin', `+refs/heads/${task.branch}:refs/remotes/origin/${task.branch}`], checkout, { timeout: FETCH_TIMEOUT_MS });

  const local = tryGit(['rev-parse', '--verify', '--quiet', `refs/heads/${task.branch}`], checkout) !== null;
  const remote = tryGit(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${task.branch}`], checkout) !== null;
  let from;
  try {
    if (local) {
      git(['worktree', 'add', target, task.branch], checkout);
      from = `已有的本地分支 ${task.branch}`;
    } else if (remote) {
      git(['worktree', 'add', '--track', '-b', task.branch, target, `origin/${task.branch}`], checkout);
      from = `远端已有的 origin/${task.branch}`;
    } else {
      if (!base) throw new Failure(`${repo} 找不到远端默认分支（origin/HEAD、origin/main、origin/master 都没有）`);
      git(['worktree', 'add', '--no-track', '-b', task.branch, target, base], checkout);
      from = base;
    }
  } catch (error) {
    if (error instanceof Failure) throw error;
    throw new Failure(`git worktree add 失败：${gitError(error)}`);
  }
  console.log([
    `worktree：${target}`,
    `分支：${task.branch}（从 ${from} 开始）`,
    `推送：git -C "${target}" push -u origin ${task.branch}`,
    ...notes,
  ].join('\n'));
}

function status(task) {
  const lines = [`任务目录：${taskDir}`, `分支：${task.branch}`, `主目录：${task.home}`];
  const worktrees = [];
  for (const entry of readdirSync(taskDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const target = path.join(taskDir, entry.name);
    if (!existsSync(path.join(target, '.git'))) continue;
    const branch = tryGit(['branch', '--show-current'], target) || '（detached）';
    const changes = (tryGit(['status', '--porcelain'], target) ?? '').split('\n').filter(Boolean).length;
    const upstream = tryGit(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], target);
    const counts = upstream ? tryGit(['rev-list', '--left-right', '--count', `${upstream}...HEAD`], target) : null;
    const [behind, ahead] = counts ? counts.split(/\s+/) : [];
    worktrees.push(`- ${entry.name}：分支 ${branch}，${changes ? `${changes} 个文件没提交` : '没有未提交的改动'}，${
      upstream ? `上游 ${upstream}（领先 ${ahead}，落后 ${behind}）` : '还没推送'}`);
  }
  lines.push(worktrees.length ? `worktree：\n${worktrees.join('\n')}` : 'worktree：还没有');
  const repos = repositories(task.home);
  if (repos.length) lines.push(`主目录里的仓库：${repos.join('、')}`);
  console.log(lines.join('\n'));
}

try {
  const [command, argument] = process.argv.slice(2);
  const task = readTask();
  if (command === 'worktree') worktree(task, argument);
  else if (command === 'status' || command === undefined) status(task);
  else throw new Failure('用法：node task.mjs worktree <仓库> | node task.mjs status');
} catch (error) {
  console.error(error instanceof Failure ? error.message : `出错了：${error?.message ?? error}`);
  process.exitCode = 1;
}

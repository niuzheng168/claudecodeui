import { execFile } from 'node:child_process';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';

import { sessionsDb } from '@/modules/database/index.js';
import { AppError } from '@/shared/index.js';

/**
 * How far the branches a session works on are from the branch they will be
 * merged into, for a plan's run (codey/docs/codey-delivery-map.md §7): what
 * was merged meanwhile may conflict with the work, or change the rules the
 * agent has to follow, and nothing tells it. Fetches that branch; the
 * session's files, index and branches are left alone.
 */

const FETCH_TIMEOUT_MS = 30_000;
const GIT_TIMEOUT_MS = 15_000;
const MAX_DIRECTORIES = 10;
const MAX_FILES = 20;
/** What agents and people read for how to work in a repository. */
const RULES = /(?:^|\/)(?:AGENTS|CLAUDE|GEMINI|CONTRIBUTING)\.md$|^\.github\/(?:copilot-instructions|pull_request_template)\.md$/i;

export type SessionBranch = {
  repository: string;
  directory: string;
  branch: string;
  base: string;
  /** The commit the base branch is at now. */
  baseHead: string;
  behind: number;
  /** Rule files changed on the base branch since this branch left it, and the last commit that did. */
  rules: string[];
  rulesAt: string;
  /** Files a merge would conflict in; empty also when this Git cannot tell. */
  conflicts: string[];
};

type Git = (args: string[], cwd: string, timeout?: number) => Promise<{ code: number; stdout: string }>;

const git: Git = (args, cwd, timeout = GIT_TIMEOUT_MS) => new Promise((resolve) => {
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_'))),
    // Nobody is there to answer a prompt.
    GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never',
  };
  execFile('git', args, { cwd, env, timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
    const code = (error as { code?: unknown } | null)?.code;
    resolve({ code: !error ? 0 : typeof code === 'number' ? code : -1, stdout: String(stdout) });
  });
});

/** The session's directory when it is a checkout, else the worktrees right below it, as in a task folder. */
async function checkouts(root: string): Promise<string[]> {
  const isCheckout = (directory: string) => stat(path.join(directory, '.git')).then(() => true, () => false);
  if (await isCheckout(root)) return [root];
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const found: string[] = [];
  for (const entry of entries) {
    if (found.length < MAX_DIRECTORIES && entry.isDirectory() && !entry.name.startsWith('.') && await isCheckout(path.join(root, entry.name))) found.push(path.join(root, entry.name));
  }
  return found;
}

async function readBranch(directory: string, run: Git): Promise<SessionBranch | null> {
  const line = async (args: string[]) => {
    const { code, stdout } = await run(args, directory);
    return code === 0 ? stdout.trim() : '';
  };
  const branch = await line(['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const base = (await line(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])).replace(/^origin\//, '');
  if (!branch || !base || branch === base) return null;
  const fetched = await run(['fetch', '--quiet', '--no-tags', 'origin', `+refs/heads/${base}:refs/remotes/origin/${base}`], directory, FETCH_TIMEOUT_MS);
  if (fetched.code !== 0) return null;
  const [baseHead, left, remote] = [await line(['rev-parse', `refs/remotes/origin/${base}`]), await line(['merge-base', 'HEAD', `refs/remotes/origin/${base}`]), await line(['config', '--get', 'remote.origin.url'])];
  if (!baseHead || !left) return null;
  const result = {
    repository: remote.replace(/\/+$|\.git$/g, '').split(/[/:]/).at(-1) || path.basename(directory), directory: path.basename(directory),
    branch, base, baseHead, behind: Number(await line(['rev-list', '--count', `HEAD..${baseHead}`])) || 0,
  };
  if (left === baseHead) return { ...result, rules: [], rulesAt: '', conflicts: [] };
  const rules = (await line(['diff', '--name-only', left, baseHead])).split('\n').filter((file) => RULES.test(file)).slice(0, MAX_FILES);
  // Exits with 1 on conflicts and lists the files after the tree; a Git from before 2.38 does not know it.
  const merged = await run(['merge-tree', '--write-tree', '--name-only', '--no-messages', 'HEAD', baseHead], directory);
  return {
    ...result, rules, rulesAt: rules.length ? await line(['rev-list', '-1', baseHead, '--', ...rules]) : '',
    conflicts: merged.code === 1 ? [...new Set(merged.stdout.trim().split('\n').slice(1).filter(Boolean))].slice(0, MAX_FILES) : [],
  };
}

export async function sessionBranches(sessionId: string, run: Git = git): Promise<{ sessionId: string; branches: SessionBranch[] }> {
  const session = sessionsDb.getSessionById(sessionId);
  if (!session) throw new AppError('No such session on this machine.', { code: 'SESSION_TURN_NO_SESSION', statusCode: 404 });
  const branches: SessionBranch[] = [];
  for (const directory of session.project_path ? await checkouts(session.project_path) : []) {
    const branch = await readBranch(directory, run);
    if (branch) branches.push(branch);
  }
  return { sessionId, branches };
}

import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';

// cross-spawn: drop-in spawn with Windows .cmd/PATHEXT resolution (az is az.cmd there).
import spawn from 'cross-spawn';

import { readProjectRepository } from '@/modules/projects/index.js';
import type { WorkspacePathValidationResult } from '@/shared/types.js';
import { AppError, WORKSPACES_ROOT, validateWorkspacePath } from '@/shared/utils.js';

/**
 * A Codey project's main folder (主目录, codey/docs/codey-project-home.md):
 * `<workspace root>/<home>` on every machine, with the project's repositories
 * cloned into `<home>/<name>`. Worktrees then land beside each checkout as
 * usual (`<home>/<name>-worktrees/<branch>`), inside the main folder too.
 */
export type HomeRepo = { name: string; url: string };

export type HomeRepoStatus = {
  name: string;
  path: string;
  /** missing: not there; queued/cloning: being cloned; failed: the last clone failed; ready: a Git checkout; not-git: something else is there. */
  state: 'missing' | 'queued' | 'cloning' | 'failed' | 'ready' | 'not-git';
  branch?: string | null;
  /** `origin`, without any user name or password it was cloned with. */
  remote?: string | null;
  progress?: string;
  error?: string;
};

/** `tasks`: this machine makes task folders (`POST /tasks`); Workspaces before it do not say. */
export type HomeStatus = { path: string; exists: boolean; repos: HomeRepoStatus[]; tasks: true };

type CloneProcess = {
  stdout: NodeJS.ReadableStream | null;
  stderr: NodeJS.ReadableStream | null;
  on(event: 'close', listener: (code: number | null) => void): void;
  on(event: 'error', listener: (error: NodeJS.ErrnoException) => void): void;
  kill(signal?: NodeJS.Signals): void;
};

type Dependencies = {
  root: string;
  validatePath: (target: string) => Promise<WorkspacePathValidationResult>;
  spawnClone: (url: string, target: string, env: NodeJS.ProcessEnv) => CloneProcess;
  /** Extra environment for one clone: how it signs in to the repository's host. */
  credentials: (url: string) => Promise<NodeJS.ProcessEnv>;
  readRemote: (checkout: string) => Promise<string | null>;
  /** A clone that writes nothing for this long is stopped (it is likely waiting for a credential). */
  idleMs: number;
  concurrency: number;
};

type CloneJob = { state: 'queued' | 'cloning' | 'failed'; progress: string; error: string };

const MAX_REPOS = 32;
const MAX_HOME_DEPTH = 4;
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
// https with at most a user name (ADO's copied clone URLs carry one, never a password), ssh://, or scp-like git@host:path.
const HTTPS_URL = /^https:\/\/(?:[A-Za-z0-9._~%-]+@)?([A-Za-z0-9.-]+)(?::\d{1,5})?\/[^\s?#]+$/;
const SSH_URL = /^ssh:\/\/(?:[A-Za-z0-9._~%-]+@)?([A-Za-z0-9.-]+)(?::\d{1,5})?\/[^\s?#]+$/;
const SCP_URL = /^[A-Za-z0-9._-]+@([A-Za-z0-9.-]+):(?!\/\/)[^\s]+$/;
const ADO_RESOURCE = '499b84ac-1321-427f-aa17-267ca6975798';
const ADO_TOKEN_TTL_MS = 10 * 60_000;

function invalid(message: string): AppError {
  return new AppError(message, { code: 'INVALID_PROJECT_HOME', statusCode: 400 });
}

/** The main folder, relative to the workspace root: `voice-agent` or `g/voice-agent`, as path segments. */
export function readHome(value: unknown): string[] {
  const text = typeof value === 'string' ? value.trim().replace(/\\/g, '/').replace(/^~(?:\/+|$)/, '').replace(/\/+$/, '') : '';
  const segments = text.split('/');
  if (!text || segments.length > MAX_HOME_DEPTH || segments.some((segment) => !SEGMENT.test(segment))) {
    throw invalid('home must be a folder under the home directory, such as voice-agent');
  }
  return segments;
}

export function readRepos(value: unknown): HomeRepo[] {
  if (!Array.isArray(value) || value.length > MAX_REPOS) throw invalid(`repos must be a list of at most ${MAX_REPOS}`);
  const names = new Set<string>();
  return value.map((item) => {
    const record = item as Record<string, unknown>;
    if (!record || typeof record !== 'object' || Array.isArray(record) ||
        Object.keys(record).some((key) => !['name', 'url'].includes(key))) throw invalid('each repo needs a name and a url');
    const name = typeof record.name === 'string' ? record.name : '';
    const url = typeof record.url === 'string' ? record.url.trim() : '';
    if (!SEGMENT.test(name) || names.has(name.toLowerCase())) throw invalid(`invalid or repeated repo name: ${name}`);
    if (url.length > 500 || !(HTTPS_URL.test(url) || SSH_URL.test(url) || SCP_URL.test(url))) throw invalid(`invalid clone url for ${name}`);
    names.add(name.toLowerCase());
    return { name, url };
  });
}

function hostOf(url: string): string {
  return (HTTPS_URL.exec(url) ?? SSH_URL.exec(url) ?? SCP_URL.exec(url))?.[1]?.toLowerCase() ?? '';
}

/** A remote as it may be shown: http(s) without user name or password. */
export function displayRemote(remote: string | null): string | null {
  if (!remote) return null;
  if (!/^https?:\/\//i.test(remote)) return remote;
  try {
    const parsed = new URL(remote);
    parsed.username = '';
    parsed.password = '';
    return parsed.toString();
  } catch {
    return null;
  }
}

async function statOrNull(target: string) {
  try {
    return await stat(target);
  } catch {
    return null;
  }
}

/** Never returns CLI diagnostics: stdout is a token, stderr may name the account. */
function azureDevOpsToken(): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn('az', [
      'account', 'get-access-token', '--resource', ADO_RESOURCE, '--query', 'accessToken', '--output', 'tsv', '--only-show-errors',
    ], { shell: false, windowsHide: true, timeout: 20_000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    child.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.on('error', () => resolve(null));
    child.on('close', (code) => {
      const token = Buffer.concat(chunks).toString('utf8').trim();
      resolve(code === 0 && token && token.length < 32768 && !/\s/.test(token) ? token : null);
    });
  });
}

let adoToken: { value: string | null; expiresAt: number } | null = null;

/**
 * How a clone (or a task's fetch) signs in, on top of the credential helpers
 * configured on the machine (never instead of them). Azure DevOps over https gets the signed-in
 * Azure CLI's token as a header scoped to that host; GitHub over https may also
 * ask `gh` after the machine's own helpers. Both go in env-only config, so
 * nothing is written into the clone's `.git/config`, its argv or its output.
 */
export async function gitCredentials(url: string): Promise<NodeJS.ProcessEnv> {
  if (!/^https:\/\//i.test(url)) return {};
  const host = hostOf(url);
  const entries: Array<[string, string]> = [];
  if (host === 'dev.azure.com' || host.endsWith('.visualstudio.com')) {
    if (!adoToken || adoToken.expiresAt <= Date.now()) adoToken = { value: await azureDevOpsToken(), expiresAt: Date.now() + ADO_TOKEN_TTL_MS };
    if (adoToken.value) entries.push([`http.https://${host}/.extraHeader`, `AUTHORIZATION: bearer ${adoToken.value}`]);
  } else if (host === 'github.com') {
    entries.push(['credential.https://github.com.helper', '!gh auth git-credential']);
  }
  const offset = Number.parseInt(process.env.GIT_CONFIG_COUNT ?? '0', 10) || 0;
  return entries.length ? {
    GIT_CONFIG_COUNT: String(offset + entries.length),
    ...Object.fromEntries(entries.flatMap(([key, value], index) => [
      [`GIT_CONFIG_KEY_${offset + index}`, key], [`GIT_CONFIG_VALUE_${offset + index}`, value],
    ])),
  } : {};
}

function defaultReadRemote(checkout: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', ['config', '--get', 'remote.origin.url'], { cwd: checkout, timeout: 5000, windowsHide: true },
      (error, stdout) => resolve(error ? null : String(stdout).trim() || null));
  });
}

const defaultDependencies: Dependencies = {
  root: WORKSPACES_ROOT,
  validatePath: validateWorkspacePath,
  spawnClone: (url, target, env) => spawn('git', ['clone', '--progress', '--', url, target], {
    stdio: ['ignore', 'pipe', 'pipe'], env, windowsHide: true,
  }) as unknown as CloneProcess,
  credentials: gitCredentials,
  readRemote: defaultReadRemote,
  idleMs: 3 * 60_000,
  concurrency: 2,
};

function cloneFailure(output: string): string {
  if (/Authentication failed|could not read (?:Username|Password)|terminal prompts disabled|\b40[13]\b|Permission denied \(publickey/i.test(output)) {
    return '这台机器上没有这个仓库可用的凭据（GitHub：gh auth login；Azure DevOps：az login 或 Git Credential Manager）';
  }
  if (/Repository not found|not found|does not exist/i.test(output)) return '仓库不存在，或这台机器没有访问权限';
  return output.slice(0, 300) || 'git clone failed';
}

export class ProjectHomeService {
  private readonly deps: Dependencies;
  /** Clones by target path, while queued or running, and the last failure until the next prepare. */
  private readonly jobs = new Map<string, CloneJob>();
  private readonly queue: Array<() => Promise<void>> = [];
  private running = 0;

  constructor(overrides: Partial<Dependencies> = {}) {
    this.deps = { ...defaultDependencies, ...overrides };
  }

  /** The main folder's path on this machine; inside the workspace root and outside system directories. */
  async resolve(home: string[]): Promise<string> {
    const target = path.join(this.deps.root, ...home);
    const checked = await this.deps.validatePath(target);
    if (!checked.valid) throw invalid(checked.error || 'Invalid main folder');
    return target;
  }

  async status(home: string[], repos: HomeRepo[]): Promise<HomeStatus> {
    const homePath = await this.resolve(home);
    const exists = Boolean((await statOrNull(homePath))?.isDirectory());
    return { path: homePath, exists, repos: await Promise.all(repos.map((repo) => this.repoStatus(homePath, repo))), tasks: true };
  }

  /** Creates the main folder and starts cloning the repositories not there yet; answers with the status. */
  async prepare(home: string[], repos: HomeRepo[]): Promise<HomeStatus> {
    const homePath = await this.resolve(home);
    await mkdir(homePath, { recursive: true });
    for (const repo of repos) {
      const target = path.join(homePath, repo.name);
      const job = this.jobs.get(target);
      if ((job && job.state !== 'failed') || await statOrNull(target)) continue;
      this.jobs.set(target, { state: 'queued', progress: '', error: '' });
      this.queue.push(() => this.clone(homePath, repo, target));
    }
    this.drain();
    return this.status(home, repos);
  }

  private async repoStatus(homePath: string, repo: HomeRepo): Promise<HomeRepoStatus> {
    const target = path.join(homePath, repo.name);
    const base = { name: repo.name, path: target };
    const job = this.jobs.get(target);
    if (job && job.state !== 'failed') return { ...base, state: job.state, ...(job.progress ? { progress: job.progress } : {}) };
    const entry = await statOrNull(target);
    if (!entry) return job ? { ...base, state: 'failed', error: job.error } : { ...base, state: 'missing' };
    // A folder inside some other checkout (a home directory kept in Git) is not this repository's checkout.
    const repository = entry.isDirectory() ? await readProjectRepository(target).catch(() => null) : null;
    if (!repository || path.resolve(repository.checkout) !== path.resolve(target)) return { ...base, state: 'not-git' };
    return { ...base, state: 'ready', branch: repository.branch, remote: displayRemote(await this.deps.readRemote(target)) };
  }

  private drain(): void {
    while (this.running < this.deps.concurrency && this.queue.length) {
      const next = this.queue.shift() as () => Promise<void>;
      this.running += 1;
      void next().finally(() => {
        this.running -= 1;
        this.drain();
      });
    }
  }

  /** Clones beside the target and moves it into place only when complete, so a half clone never looks ready. */
  private async clone(homePath: string, repo: HomeRepo, target: string): Promise<void> {
    const job = this.jobs.get(target) as CloneJob;
    job.state = 'cloning';
    const staging = path.join(homePath, `.${repo.name}.codey-clone-${randomBytes(4).toString('hex')}`);
    try {
      const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', ...(await this.deps.credentials(repo.url)) };
      await this.run(repo.url, staging, env, job);
      if (await statOrNull(target)) throw new Error(`clone 期间 ${repo.name} 已被创建，保留原样`);
      await rename(staging, target);
      this.jobs.delete(target);
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined);
      Object.assign(job, { state: 'failed', progress: '', error: error instanceof Error ? error.message : 'git clone failed' });
    }
  }

  private run(url: string, staging: string, env: NodeJS.ProcessEnv, job: CloneJob): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = this.deps.spawnClone(url, staging, env);
      let output = '';
      let stalled = false;
      let idle: NodeJS.Timeout | undefined;
      const watch = () => {
        clearTimeout(idle);
        idle = setTimeout(() => {
          stalled = true;
          child.kill('SIGKILL');
        }, this.deps.idleMs);
      };
      // git --progress rewrites one line with \r; keep the latest line as the progress.
      const read = (chunk: Buffer | string) => {
        const lines = chunk.toString().split(/[\r\n]+/).map((line) => line.trim()).filter(Boolean);
        if (lines.length) {
          output = `${output}\n${lines.join('\n')}`.slice(-2000);
          job.progress = (lines.at(-1) as string).slice(0, 200);
        }
        watch();
      };
      child.stdout?.on('data', read);
      child.stderr?.on('data', read);
      watch();
      child.on('error', (error) => {
        clearTimeout(idle);
        reject(new Error(error.code === 'ENOENT' ? '这台机器上没有安装 git' : error.message));
      });
      child.on('close', (code) => {
        clearTimeout(idle);
        if (code === 0) resolve();
        else if (stalled) reject(new Error(`${Math.round(this.deps.idleMs / 60_000)} 分钟没有进展，已停止（可能在等待凭据）`));
        else reject(new Error(cloneFailure(output.split('\n').filter((line) => /^(?:fatal|error|remote):/i.test(line)).join(' ') || output.trim().split('\n').at(-1) || '')));
      });
    });
  }
}

export const projectHomeService = new ProjectHomeService();

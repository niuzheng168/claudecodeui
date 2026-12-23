import { isPathWithin, normalizePath, pathKey } from '@/modules/workbench-shell/model/workbenchModel';

/**
 * Pure helpers for a project's main folder (`主目录`), repositories, branch
 * prefixes, and task folders (`codey-task-0042`, `codey-auto-0042`, `codey-ado-42013`).
 */

export const MAX_HOME_REPOS = 32;
const MAX_HOME_DEPTH = 4;
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const HTTPS_URL = /^https:\/\/(?:[A-Za-z0-9._~%-]+@)?([A-Za-z0-9.-]+)(?::\d{1,5})?\/([^\s?#]+)$/;
const SCP_URL = /^[A-Za-z0-9._-]+@([A-Za-z0-9.-]+):(?!\/\/)([^\s]+)$/;
const SSH_URL = /^ssh:\/\/(?:[A-Za-z0-9._~%-]+@)?([A-Za-z0-9.-]+)(?::\d{1,5})?\/([^\s?#]+)$/;

export type RepoProvider = 'github' | 'ado' | 'git';

export type ProjectRepoSpec = {
  name: string;
  url: string;
};

export type ProjectHomeDirectoryLike = {
  nodeId: string;
  path: string;
  addedAt?: string;
  repo?: string;
  formerly?: ProjectHomeDirectoryLike[];
  [key: string]: unknown;
};

export type ProjectHomeLike = {
  home?: string | null;
  branchPrefix?: string | null;
  repos?: readonly ProjectRepoSpec[];
  directories?: readonly ProjectHomeDirectoryLike[];
};

export type HomeRepoStatusEntry = {
  name: string;
  state: string;
  remote?: string;
  progress?: string;
  error?: string;
};

export type HomeMachineStatus = {
  path?: string;
  exists?: boolean;
  repos?: readonly HomeRepoStatusEntry[];
};

/**
 * The main folder as stored: a path relative to the home directory, `/`
 * separated, without `~/`. Empty means null.
 */
export function readProjectHome(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw new Error('主目录需为 ~ 下的相对路径');
  if (!value.trim()) return null;
  const text = value.trim().replace(/\\/g, '/').replace(/^~(?:\/+|$)/, '').replace(/\/+$/, '');
  const segments = text.split('/');
  if (!text || segments.length > MAX_HOME_DEPTH || segments.some((segment) => !SEGMENT.test(segment))) {
    throw new Error('主目录需为 ~ 下的相对路径，例如 checkout；每级只用字母、数字、. _ -，不以 . 开头');
  }
  return segments.join('/');
}

function urlParts(url: string): { host: string; path: string } | null {
  const match = HTTPS_URL.exec(url) ?? SSH_URL.exec(url) ?? SCP_URL.exec(url);
  return match ? { host: match[1].toLowerCase(), path: match[2] } : null;
}

/** GitHub, Azure DevOps (`dev.azure.com`, `*.visualstudio.com` and their ssh hosts) or another Git server. */
export function repoProvider(url: unknown): RepoProvider {
  const host = urlParts(String(url ?? ''))?.host ?? '';
  if (host === 'github.com' || host === 'ssh.github.com') return 'github';
  if (host === 'dev.azure.com' || host === 'ssh.dev.azure.com' || host.endsWith('.visualstudio.com')) return 'ado';
  return 'git';
}

/**
 * Canonical repository identity across HTTPS / SSH / SCP spellings.
 */
export function repoKey(url: unknown): string {
  const parts = urlParts(String(url ?? '').trim());
  if (!parts) return '';
  let path = parts.path.replace(/\/+$/, '').replace(/\.git$/i, '');
  try {
    path = decodeURIComponent(path);
  } catch {
    // Keep as written
  }
  const segments = path.split('/').filter(Boolean);
  const provider = repoProvider(url);
  if (provider === 'github') return `github:${segments.slice(-2).join('/')}`.toLowerCase();
  if (provider === 'ado') {
    const git = segments.indexOf('_git');
    let org: string;
    let project: string;
    let repo: string;
    if (git > 0) {
      [project, repo] = [segments[git - 1], segments[git + 1]];
      org = parts.host.endsWith('.visualstudio.com') && !parts.host.startsWith('vs-ssh.')
        ? parts.host.slice(0, -'.visualstudio.com'.length)
        : segments[0];
    } else {
      [org, project, repo] = segments[0] === 'v3' ? segments.slice(1, 4) : segments.slice(-3);
    }
    return `ado:${org}/${project}/${repo}`.toLowerCase();
  }
  return `${parts.host}/${segments.join('/')}`.toLowerCase();
}

/** The folder a repository is cloned into by default: its name, as Git would pick it. */
export function repoNameFromUrl(url: unknown): string {
  const parts = urlParts(String(url ?? '').trim());
  if (!parts) return '';
  let name = (parts.path.replace(/\/+$/, '').split('/').pop() ?? '').replace(/\.git$/i, '');
  try {
    name = decodeURIComponent(name);
  } catch {
    // Keep as written
  }
  return name.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 100);
}

/**
 * Validates and normalizes `[{ name?, url }]` repository entries for a project.
 */
export function readProjectRepos(value: unknown): ProjectRepoSpec[] {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_HOME_REPOS) {
    throw new Error(`一个项目最多 ${MAX_HOME_REPOS} 个仓库`);
  }
  const names = new Set<string>();
  const keys = new Set<string>();
  return value.map((item) => {
    if (
      !item
      || typeof item !== 'object'
      || Array.isArray(item)
      || Object.keys(item).some((key) => !['name', 'url'].includes(key))
    ) {
      throw new Error('仓库需包含 url，可选 name');
    }
    const record = item as { name?: unknown; url?: unknown };
    const url = typeof record.url === 'string' ? record.url.trim() : '';
    if (!url || url.length > 500 || CONTROL.test(url) || !urlParts(url)) {
      throw new Error(`仓库地址需为 https、ssh 或 git@ 形式的 clone 地址，不带密码：${url || '（空）'}`);
    }
    const given = typeof record.name === 'string' ? record.name.trim() : '';
    const name = given || repoNameFromUrl(url);
    if (!SEGMENT.test(name)) throw new Error(`仓库目录名只用字母、数字、. _ -，不以 . 开头：${name || url}`);
    if (names.has(name.toLowerCase())) throw new Error(`仓库目录名重复：${name}`);
    const key = repoKey(url);
    if (keys.has(key)) throw new Error(`仓库重复：${url}`);
    names.add(name.toLowerCase());
    keys.add(key);
    return { name, url };
  });
}

/** Whether a project directory is the main folder on its machine. */
export function isHomeDirectory(home: string | null | undefined, path: string): boolean {
  if (!home) return false;
  const key = pathKey(path);
  const suffix = `/${/^(?:[A-Za-z]:\/|\/\/)/.test(normalizePath(path)) ? home.toLowerCase() : home}`;
  return key.length > suffix.length && key.endsWith(suffix);
}

/** A repository's checkout in a machine's main folder, matching that machine's separator. */
export function homeRepoPath(homePath: string, name: string): string {
  const separator = String(homePath).includes('\\') ? '\\' : '/';
  return `${String(homePath).replace(/[\\/]+$/, '')}${separator}${name}`;
}

/** The project's main folder on each machine that has one, by machine ID. */
export function homeDirectories(project?: ProjectHomeLike | null): Map<string, ProjectHomeDirectoryLike> {
  const found = new Map<string, ProjectHomeDirectoryLike>();
  if (!project?.home) return found;
  for (const directory of project.directories ?? []) {
    if (!found.has(directory.nodeId) && isHomeDirectory(project.home, directory.path)) {
      found.set(directory.nodeId, directory);
    }
  }
  return found;
}

/** The machines a project works on, in first-seen order, plus `extra`. */
export function projectMachineIds(
  project?: ProjectHomeLike | null,
  extra: readonly string[] = [],
): string[] {
  return [...new Set([...(project?.directories ?? []).map((directory) => directory.nodeId), ...extra])];
}

/** Where work in the project may start: explicit directories plus repo checkouts in home folders. */
export function workDirectories(project?: ProjectHomeLike | null): ProjectHomeDirectoryLike[] {
  const repos = project?.repos ?? [];
  const seen = new Set<string>();
  return (project?.directories ?? [])
    .flatMap((directory) =>
      isHomeDirectory(project?.home, directory.path)
        ? [
          directory,
          ...repos.map((repo) => ({
            nodeId: directory.nodeId,
            path: homeRepoPath(directory.path, repo.name),
            addedAt: directory.addedAt,
            repo: repo.name,
          })),
        ]
        : [directory],
    )
    .filter((directory) => {
      const key = `${directory.nodeId}\n${pathKey(directory.path)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

/** Whether a project directory is a main folder holding repositories (not a Git checkout itself). */
export function isRepoHome(project: ProjectHomeLike | null | undefined, path: string): boolean {
  return Boolean(project?.repos?.length) && isHomeDirectory(project?.home, path);
}

const lastSegment = (path: string) => String(path).replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '';

/** Work directories filtered for ADO intake diagnosis. */
export function intakeDirectories(project?: ProjectHomeLike | null): ProjectHomeDirectoryLike[] {
  const homes = homeDirectories(project);
  const repos = project?.repos ?? [];
  const all = workDirectories(project);
  if (!homes.size || !repos.length) return all;
  const formerly = new Map<string, ProjectHomeDirectoryLike[]>();
  const kept = all.filter((directory) => {
    const home = homes.get(directory.nodeId);
    if (!home) return true;
    if (isRepoHome(project, directory.path)) return false;
    if (isPathWithin(directory.path, home.path)) return true;
    const name = lastSegment(directory.path).toLowerCase();
    const repo = repos.find((entry) => entry.name.toLowerCase() === name);
    if (!repo) return true;
    const key = `${directory.nodeId}\n${pathKey(homeRepoPath(home.path, repo.name))}`;
    formerly.set(key, [...(formerly.get(key) ?? []), directory]);
    return false;
  });
  return kept.map((directory) => {
    const before = formerly.get(`${directory.nodeId}\n${pathKey(directory.path)}`);
    return before ? { ...directory, formerly: before } : directory;
  });
}

// ─── Task folders ───────────────────────────────────────────────────────────

/** Task branches start with this unless the project names its own prefix. */
export const DEFAULT_BRANCH_PREFIX = 'codey/';
const PREFIX_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;

/** The project's branch prefix as stored: `alex/`, `users/alex/`. Empty means null. */
export function readBranchPrefix(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw new Error('分支前缀需为文本，例如 alex/');
  const text = value.trim().replace(/\/+$/, '');
  if (!text) return null;
  const segments = text.split('/');
  if (
    text.length > 60
    || segments.some(
      (segment) => !PREFIX_SEGMENT.test(segment) || segment.toLowerCase().endsWith('.lock') || segment.includes('..'),
    )
  ) {
    throw new Error('分支前缀只用字母、数字、. _ -，用 / 分级，例如 alex/');
  }
  return `${text}/`;
}

export function branchPrefix(project?: { branchPrefix?: string | null } | null): string {
  return project?.branchPrefix || DEFAULT_BRANCH_PREFIX;
}

/** A task started by hand (`codey-task-0042`) or an automation (`codey-auto-0042`). */
export function taskName(number: number, kind: 'task' | 'auto' = 'task'): string {
  const prefix = kind === 'auto' ? 'auto' : 'task';
  return `codey-${prefix}-${String(number).padStart(4, '0')}`;
}

/** An automation's task: `codey-auto-0042`. */
export function autoTaskName(number: number): string {
  return taskName(number, 'auto');
}

/** A work item's task: `codey-ado-42013`. */
export function adoTaskName(itemId: string | number): string {
  return `codey-ado-${itemId}`;
}

/** A task's branch: `<prefix>task-0042`, `<prefix>auto-0042`, or `<prefix>wi-42013`. */
export function taskBranch(project: { branchPrefix?: string | null } | null | undefined, name: string): string {
  const match = /^codey-(task|ado|auto)-([0-9]+)$/.exec(name);
  if (!match) throw new Error(`不是任务名：${name}`);
  return `${branchPrefix(project)}${match[1] === 'ado' ? 'wi' : match[1]}-${match[2]}`;
}

/** Whether a path is a task folder (`…/tasks/codey-task-0042`, `codey-auto-0042`, `codey-ado-42013`). */
export function isTaskPath(path: unknown): boolean {
  return /[\\/]tasks[\\/]codey-(?:task|ado|auto)-[0-9]+[\\/]?$/.test(String(path ?? ''));
}

/** The main folder a work directory belongs to when work there may run in a task folder. */
export function taskHome(
  project: ProjectHomeLike | null | undefined,
  directory: { nodeId: string; path: string } | null | undefined,
): ProjectHomeDirectoryLike | null {
  if (!project?.repos?.length || !directory) return null;
  const home = homeDirectories(project).get(directory.nodeId);
  return home && isPathWithin(directory.path, home.path) ? home : null;
}

/** The index of the most specific directory choice on `nodeId` holding one of `paths`, else -1. */
export function deepestChoice(
  choices: readonly Array<{ nodeId: string; path: string; task?: boolean }>[number][],
  nodeId: string,
  paths: readonly (string | null | undefined)[],
): number {
  let best = -1;
  choices.forEach((choice, index) => {
    if (choice.task || choice.nodeId !== nodeId || !paths.some((value) => value && isPathWithin(value, choice.path))) {
      return;
    }
    if (best < 0 || pathKey(choice.path).length > pathKey(choices[best].path).length) best = index;
  });
  return best;
}

/** Parses repository text lines (`<url> [name]`, `#` comments). */
export function parseRepoLines(text: unknown): Array<{ url: string; name?: string }> {
  return String(text ?? '')
    .split(/\r?\n/)
    .map((line) => line.replace(/(?:^|\s)#.*$/, '').trim())
    .filter(Boolean)
    .map((line) => {
      const [url, name, extra] = line.split(/\s+/);
      if (extra !== undefined) throw new Error(`每行一个仓库：clone 地址，后面可加目录名：${line}`);
      return name ? { url, name } : { url };
    });
}

export function repoLines(repos?: readonly ProjectRepoSpec[] | null): string {
  return (repos ?? [])
    .map((repo) => (repo.name === repoNameFromUrl(repo.url) ? repo.url : `${repo.url} ${repo.name}`))
    .join('\n');
}

const PROVIDER_LABELS: Readonly<Record<RepoProvider, string>> = Object.freeze({
  github: 'GitHub',
  ado: 'ADO',
  git: 'Git',
});

export function repoProviderLabel(url: unknown): string {
  return PROVIDER_LABELS[repoProvider(url)];
}

/** Summary line for one machine's main folder status in project settings. */
export function homeMachineSummary({
  repos = [],
  status,
  registered,
}: {
  repos?: readonly ProjectRepoSpec[];
  status?: HomeMachineStatus | null;
  registered?: boolean;
}): { text: string; tone: 'error' | 'busy' | 'pending' | 'ready'; action: '准备' | '补齐' | '重试' | null } {
  const states = status?.repos ?? [];
  const named = (list: readonly HomeRepoStatusEntry[]) => list.map((repo) => repo.name).join('、');
  const of = (...names: string[]) => states.filter((repo) => names.includes(repo.state));
  const ready = of('ready');
  const active = of('queued', 'cloning');
  const failed = of('failed');
  const missing = of('missing');
  const other = of('not-git');
  const elsewhere = ready.filter((repo) => {
    const wanted = repos.find((entry) => entry.name === repo.name);
    return Boolean(wanted && repo.remote && repoKey(repo.remote) !== repoKey(wanted.url));
  });
  const parts = [!status?.exists ? '未准备' : repos.length ? `${ready.length}/${repos.length} 个仓库就绪` : '已创建'];
  if (active.length) {
    parts.push(`正在 clone ${active.map((repo) => (repo.progress ? `${repo.name}（${repo.progress}）` : repo.name)).join('、')}`);
  }
  if (status?.exists && missing.length) parts.push(`缺 ${named(missing)}`);
  for (const repo of failed) parts.push(`${repo.name} clone 失败：${repo.error || '原因未知'}`);
  if (other.length) parts.push(`${named(other)} 已存在但不是这个仓库的 Git checkout，没有动它`);
  if (elsewhere.length) parts.push(`${named(elsewhere)} 的 origin 不是配置的仓库`);
  if (status?.exists && !registered) parts.push('还没加入项目目录');
  const action = !status?.exists || !registered
    ? '准备'
    : active.length
      ? null
      : missing.length
        ? '补齐'
        : failed.length
          ? '重试'
          : null;
  const tone = failed.length || other.length || elsewhere.length
    ? 'error'
    : active.length
      ? 'busy'
      : action
        ? 'pending'
        : 'ready';
  return { text: parts.join(' · '), tone, action };
}

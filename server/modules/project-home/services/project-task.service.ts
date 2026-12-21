import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { projectsDb, sessionsDb } from '@/modules/database/index.js';
import { createProject } from '@/modules/projects/index.js';
import { validateWorktreeBranchName } from '@/modules/worktrees/index.js';
import { AppError } from '@/shared/utils.js';

import { gitCredentials } from './project-home.service.js';

/**
 * Task folders (codey/docs/codey-project-home.md §8): `<main folder>/tasks/<name>`,
 * one per task: `codey-task-0042` for a session started by hand (the number
 * is the project's, from the Portal), `codey-ado-42013` for a work item.
 * Sessions run there. The agent adds a worktree of each repository it changes
 * with the folder's `.codey/task.mjs`, on the task's branch, so what one task
 * changes across repositories sits side by side. The folder's AGENTS.md tells
 * it how (CLAUDE.md imports it), which every harness reads at session start.
 */
export type TaskInput = {
  name: string;
  branch: string;
  /** What the task is about, when known: a work item's title and link. */
  title: string | null;
  link: string | null;
  /** The Codey project's name, for the instructions. */
  project: string | null;
};

export type TaskView = { path: string; name: string; branch: string; created: boolean; projectId: string };

type TaskRecord = {
  schema: 1;
  name: string;
  branch: string;
  home: string;
  title: string | null;
  link: string | null;
  project: string | null;
  createdAt: string;
};

type Dependencies = {
  /** Registers the folder as a Workspace project; its ID. */
  register: (taskPath: string) => Promise<string>;
  /** How many sessions (archived ones too) this machine knows in the folder. */
  sessions: (taskPath: string) => number;
  /** The helper copied into each task folder. */
  script: () => string;
  /** Brings the main folder's checkouts up to date in the background. */
  refresh: (homePath: string) => void;
  now: () => Date;
};

export const TASK_NAME = /^codey-(?:task|ado|auto)-[0-9]{1,12}$/;
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
/** What Codey writes into a task folder; a folder holding nothing else has not been worked in. */
const CODEY_FILES = new Set(['.codey', 'AGENTS.md', 'CLAUDE.md']);
const REUSE_SCAN = 20;
const REFRESH_EVERY_MS = 10 * 60_000;
const REFRESH_TIMEOUT_MS = 5 * 60_000;

function invalid(message: string): AppError {
  return new AppError(message, { code: 'INVALID_PROJECT_TASK', statusCode: 400 });
}

function optionalText(value: unknown, name: string, max: number): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > max || CONTROL.test(value)) throw invalid(`${name} is invalid`);
  return value.trim() || null;
}

/** `{ name, branch, title?, link?, project? }` as the Portal sends it. */
export function readTaskInput(value: unknown): TaskInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid('Expected a task');
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some((key) => !['name', 'branch', 'title', 'link', 'project'].includes(key))) throw invalid('The task has unsupported fields');
  if (typeof input.name !== 'string' || !TASK_NAME.test(input.name)) throw invalid('name must be codey-task-<n>, codey-ado-<n>, or codey-auto-<n>');
  if (typeof input.branch !== 'string' || input.branch.length > 200) throw invalid('branch is invalid');
  let branch: string;
  try {
    branch = validateWorktreeBranchName(input.branch);
  } catch {
    throw invalid('branch is invalid');
  }
  const link = optionalText(input.link, 'link', 500);
  if (link && !/^https:\/\/\S+$/.test(link)) throw invalid('link must be an https URL');
  return { name: input.name, branch, title: optionalText(input.title, 'title', 300), link, project: optionalText(input.project, 'project', 200) };
}

/** The main folder's repositories: its folders that are the root of their own Git checkout. */
export async function homeRepositories(homePath: string): Promise<string[]> {
  const entries = await readdir(homePath, { withFileTypes: true }).catch(() => []);
  const names = entries.filter((entry) => entry.isDirectory() && SEGMENT.test(entry.name) && entry.name !== 'tasks' && !entry.name.endsWith('-worktrees'))
    .map((entry) => entry.name);
  return names.filter((name) => existsSync(path.join(homePath, name, '.git'))).sort((a, b) => a.localeCompare(b));
}

/** The folder's AGENTS.md: where it is, what to read, how to change a repository. */
export function taskInstructions(record: TaskRecord, taskPath: string, repos: string[]): string {
  const script = path.join(taskPath, '.codey', 'task.mjs');
  const quoted = `node "${script}"`;
  const example = repos.includes('vienna') ? 'vienna' : repos[0] ?? '<仓库>';
  const about = record.title ? `\n\n${record.link ? `工单：[${record.title}](${record.link})` : `任务：${record.title}`}` : '';
  return `# ${record.name}

Codey 为一个任务建的目录${record.project ? `（项目「${record.project}」）` : ''}。会话从这里开始；这个任务要改的每个仓库，都以 worktree 的形式放在这个目录里。${about}

- 主目录：\`${record.home}\`。项目的仓库都在那里${repos.length ? `（${repos.join('、')}）` : ''}，是各自默认分支上的主 checkout，只用来读代码：不要在里面改文件、切分支或提交。
- 本任务的分支：\`${record.branch}\`。每个要改的仓库都用这个分支。

## 要改某个仓库时

先在这个目录里为它建 worktree，再在 worktree 里改、测试、提交：

    ${quoted} worktree ${example}

它先 fetch 远端默认分支，再从那里拉出本任务的分支（远端已经有这个分支就接着用），建在 \`./${example}\`；已经建过就直接告诉你路径。不要用别的方式建 worktree，也不要建在别处。

- 推送：\`git -C ${example} push -u origin ${record.branch}\`，然后按那个仓库的惯例开 PR。
- \`${quoted} status\` 列出这个任务的 worktree、分支和没提交的改动。
- 改一个仓库前，先读它自己的规则文件（仓库根目录的 AGENTS.md、CLAUDE.md、\`.github/copilot-instructions.md\`、\`.github/agents/\` 等）：在这个目录里工作时，它们不会自动加载。
- 只读代码不用建 worktree，直接读主目录里的仓库。新建任务时主 checkout 会快进到远端最新；要确认最新，先 \`git -C ${record.home}/<仓库> fetch\` 再看 \`origin/<默认分支>\`。
`;
}

/** The packaged helper, in source and compiled builds. */
function defaultScript(): string {
  for (const relative of ['../../../../shared/project-task/task.mjs', '../../../../../shared/project-task/task.mjs']) {
    const file = fileURLToPath(new URL(relative, import.meta.url));
    if (existsSync(file)) return file;
  }
  throw new Error('The Codey package is missing shared/project-task/task.mjs.');
}

async function defaultRegister(taskPath: string): Promise<string> {
  try {
    return (await createProject({ projectPath: taskPath })).project.projectId;
  } catch (error) {
    if (!(error instanceof AppError) || error.code !== 'PROJECT_ALREADY_EXISTS') throw error;
  }
  const row = projectsDb.getProjectPath(taskPath);
  if (!row) throw new AppError('任务目录没能登记为 Workspace 项目', { code: 'PROJECT_TASK_REGISTER_FAILED', statusCode: 500 });
  return row.project_id;
}

function runGit(args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, {
      cwd, timeout: REFRESH_TIMEOUT_MS, killSignal: 'SIGKILL', windowsHide: true, maxBuffer: 4 * 1024 * 1024,
      env: { ...env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
    }, (error, stdout) => (error ? reject(error) : resolve(String(stdout).trim())));
  });
}

const refreshedAt = new Map<string, number>();
const refreshing = new Set<string>();

/**
 * Fast-forwards each checkout in the main folder that is clean and on its
 * remote's default branch, so reading code there reads what is current. One
 * pass at a time per folder, each checkout at most every ten minutes; any
 * other checkout (a branch checked out by hand, local changes) is left alone.
 */
export async function refreshHomeCheckouts(homePath: string): Promise<void> {
  if (refreshing.has(homePath)) return;
  refreshing.add(homePath);
  try {
    for (const name of await homeRepositories(homePath)) {
      const checkout = path.join(homePath, name);
      if (Date.now() - (refreshedAt.get(checkout) ?? 0) < REFRESH_EVERY_MS) continue;
      refreshedAt.set(checkout, Date.now());
      try {
        const base = (await runGit(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], checkout)).replace(/^origin\//, '');
        const current = await runGit(['branch', '--show-current'], checkout);
        if (!base || current !== base) continue;
        if (await runGit(['status', '--porcelain', '--untracked-files=no'], checkout)) continue;
        const remote = await runGit(['config', '--get', 'remote.origin.url'], checkout);
        await runGit(['fetch', '--quiet', '--no-tags', 'origin', base], checkout, { ...process.env, ...(await gitCredentials(remote)) });
        await runGit(['merge', '--ff-only', '--quiet', `origin/${base}`], checkout);
      } catch {
        // Offline, no credential, diverged: the checkout stays as it was.
      }
    }
  } finally {
    refreshing.delete(homePath);
  }
}

const defaultDependencies: Dependencies = {
  register: defaultRegister,
  sessions: (taskPath) => sessionsDb.getSessionsByProjectPathIncludingArchived(taskPath).length,
  script: defaultScript,
  refresh: (homePath) => { void refreshHomeCheckouts(homePath); },
  now: () => new Date(),
};

async function isDirectory(target: string): Promise<boolean> {
  return stat(target).then((entry) => entry.isDirectory(), () => false);
}

async function writeAtomic(target: string, content: string): Promise<void> {
  const temporary = `${target}.${process.pid}.tmp`;
  await writeFile(temporary, content, 'utf8');
  await rename(temporary, target);
}

export class ProjectTaskService {
  private readonly deps: Dependencies;

  constructor(overrides: Partial<Dependencies> = {}) {
    this.deps = { ...defaultDependencies, ...overrides };
  }

  /**
   * The task's folder in the main folder `homePath`, created with its files
   * the first time and registered as a Workspace project. A folder that is
   * there already keeps its branch and instructions; its helper is updated.
   */
  async open(homePath: string, input: TaskInput): Promise<TaskView> {
    if (!(await isDirectory(homePath))) {
      throw new AppError('这台机器上还没有项目的主目录，请先在项目设置里准备', { code: 'PROJECT_HOME_MISSING', statusCode: 409 });
    }
    const taskPath = path.join(homePath, 'tasks', input.name);
    const codey = path.join(taskPath, '.codey');
    await mkdir(codey, { recursive: true });
    const recordPath = path.join(codey, 'task.json');
    let record = await readFile(recordPath, 'utf8').then((text) => JSON.parse(text) as TaskRecord, () => null);
    const created = !record;
    if (!record) {
      record = {
        schema: 1, name: input.name, branch: input.branch, home: homePath, title: input.title, link: input.link,
        project: input.project, createdAt: this.deps.now().toISOString(),
      };
      await writeAtomic(recordPath, `${JSON.stringify(record, null, 2)}\n`);
    }
    await copyFile(this.deps.script(), path.join(codey, 'task.mjs'));
    const agents = path.join(taskPath, 'AGENTS.md');
    if (!existsSync(agents)) await writeAtomic(agents, taskInstructions(record, taskPath, await homeRepositories(homePath)));
    // Claude Code reads CLAUDE.md, not AGENTS.md; Codex and Antigravity read AGENTS.md.
    const claude = path.join(taskPath, 'CLAUDE.md');
    if (!existsSync(claude)) await writeAtomic(claude, '@AGENTS.md\n');
    const projectId = await this.deps.register(taskPath);
    if (created) this.deps.refresh(homePath);
    return { path: taskPath, name: record.name, branch: record.branch, created, projectId };
  }

  /**
   * The newest folder of a task started by hand that nothing has happened in
   * yet (no session, nothing but Codey's files), to start a new session in
   * instead of taking another number; null when there is none.
   */
  async reusable(homePath: string): Promise<TaskView | null> {
    const root = path.join(homePath, 'tasks');
    const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
    const numbered = entries.filter((entry) => entry.isDirectory() && /^codey-task-[0-9]{1,12}$/.test(entry.name))
      .map((entry) => ({ name: entry.name, number: Number(entry.name.slice('codey-task-'.length)) }))
      .sort((left, right) => right.number - left.number).slice(0, REUSE_SCAN);
    for (const { name } of numbered) {
      const taskPath = path.join(root, name);
      const inside = await readdir(taskPath).catch(() => null);
      if (!inside || inside.some((entry) => !CODEY_FILES.has(entry)) || this.deps.sessions(taskPath) > 0) continue;
      const record = await readFile(path.join(taskPath, '.codey', 'task.json'), 'utf8').then((text) => JSON.parse(text) as TaskRecord, () => null);
      if (!record?.branch) continue;
      return { ...(await this.open(homePath, { name, branch: record.branch, title: null, link: null, project: null })), created: false };
    }
    return null;
  }
}

export const projectTaskService = new ProjectTaskService();

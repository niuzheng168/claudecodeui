import { execFile, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { CopilotClient, RuntimeConnection } from '@microsoft/copilot-sdk';

import { copilotHome } from '@/modules/providers/list/copilot/copilot-settings.service.js';
import { stripHostSessionLineageEnv } from '@/modules/providers/services/session-lineage.service.js';
import { AppError, readObjectRecord, stripServerInternalEnv } from '@/shared/index.js';

/** Where the GitHub account Copilot signs in with came from. */
export type CopilotCredential = {
  method: 'environment' | 'copilot_login' | 'codey_login' | 'gh_cli';
  /** Handed to the runtime only for a login it cannot find itself; never logged. */
  token?: string;
  login: string | null;
};

// Accepting every tool, or judging them, is Codey's permission mode to choose,
// not something the node's shell may switch on for every session.
const OVERRIDING_ENV_KEYS = ['COPILOT_ALLOW_ALL', 'COPILOT_ASSISTED_APPROVAL', 'COPILOT_AGENT_SESSION_ID', 'COPILOT_SESSION_CWD'];

const CREDENTIAL_TTL_MS = 5 * 60_000;
const SHARED_CLIENT_IDLE_MS = 2 * 60_000;
const STOP_TIMEOUT_MS = 5_000;

type SharedClient = { client: Promise<CopilotClient>; users: number; timer?: ReturnType<typeof setTimeout> };

const run = promisify(execFile);

/**
 * The runtime executable of this platform's SDK package, or null when the
 * optional package was not installed. The auth facet reports it as installed.
 */
export function findCopilotRuntime(): { path: string; version: string } | null {
  const require = createRequire(import.meta.url);
  const platforms = process.platform === 'linux'
    ? [`linux-${process.arch}`, `linuxmusl-${process.arch}`]
    : [`${process.platform}-${process.arch}`];
  for (const platform of platforms) {
    try {
      const manifest = require.resolve(`@microsoft/copilot-sdk-${platform}/package.json`);
      const executable = path.join(path.dirname(manifest), 'prebuilds', platform,
        process.platform === 'win32' ? 'copilot-runtime.exe' : 'copilot-runtime');
      if (existsSync(executable)) {
        return { path: executable, version: String(require(manifest).version) };
      }
    } catch {
      // Not this platform's package.
    }
  }
  return null;
}

/** The child process behind a client. The SDK keeps it private and reports its death only to later calls. */
function runtimeProcess(client: CopilotClient): ChildProcess | null {
  return (client as unknown as { cliProcess: ChildProcess | null }).cliProcess;
}

const ownRuntimePids = new Set<number>();

/** Tells a session one of our own runtimes holds from one a terminal or editor has open. */
export function isOwnCopilotRuntime(pid: number): boolean {
  return ownRuntimePids.has(pid);
}

/** The session runtime ends its turn when the process dies under it. */
export function onCopilotRuntimeExit(client: CopilotClient, listener: () => void): void {
  const child = runtimeProcess(client);
  if (!child || child.exitCode !== null || child.signalCode !== null) listener();
  else child.once('exit', listener);
}

/** Starts one runtime process. Each session has its own, so its environment can name the session. */
export async function openCopilotClient(options: {
  credential?: CopilotCredential | null;
  workingDirectory?: string;
  env?: Record<string, string | undefined>;
} = {}): Promise<CopilotClient> {
  const env: NodeJS.ProcessEnv = { ...stripServerInternalEnv(stripHostSessionLineageEnv(process.env)), ...options.env };
  for (const key of OVERRIDING_ENV_KEYS) delete env[key];
  const client = new CopilotClient({
    mode: 'coding-agent',
    clientInfo: { applicationName: 'codey' },
    ...(options.credential?.token ? { github: { token: options.credential.token } } : {}),
    // The SDK loads the runtime into this process by default, where a crash
    // in it would take the node down with every other session.
    runtime: RuntimeConnection.forSpawnedStdio({
      baseDirectory: copilotHome(),
      workingDirectory: options.workingDirectory ?? os.homedir(),
      env,
    }),
  });
  await client.start();
  const pid = runtimeProcess(client)?.pid;
  if (pid) {
    ownRuntimePids.add(pid);
    onCopilotRuntimeExit(client, () => ownRuntimePids.delete(pid));
  }
  return client;
}

/** Ends a runtime process: politely first, so it writes its transcript out, then for good. */
export async function closeCopilotClient(client: CopilotClient): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stopped = await Promise.race([
    client.stop().then(() => true, () => false),
    new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), STOP_TIMEOUT_MS); }),
  ]);
  clearTimeout(timer);
  if (!stopped) await client.forceStop().catch(() => {});
}

/**
 * The GitHub login Codey's node was set up with, which serves the other
 * harnesses' models: a token file, or an account bound in GitHub CLI. It lets
 * Copilot run without signing in once more; no request goes through that gateway.
 */
export async function readCodeyGitHubLogin(env: NodeJS.ProcessEnv = process.env): Promise<{ token: string; login: string | null } | null> {
  const explicit = env.COPILOT_API_GITHUB_TOKEN?.trim();
  if (explicit) return { token: explicit, login: null };
  // A GitHub Enterprise server or another OAuth app is the gateway's own setup.
  if (env.COPILOT_API_ENTERPRISE_URL?.trim() || env.COPILOT_API_OAUTH_APP?.trim()) return null;
  const home = env.COPILOT_API_HOME?.trim() || path.join(os.homedir(), '.local', 'share', 'copilot-api');
  const token = (await readFile(path.join(home, 'github_token'), 'utf8').catch(() => '')).trim();
  if (token) return { token, login: null };
  try {
    const binding = readObjectRecord(JSON.parse(await readFile(path.join(home, 'github-cli.json'), 'utf8')));
    const executable = String(binding?.executable ?? '');
    const configDir = String(binding?.configDir ?? '');
    const login = String(binding?.login ?? '');
    if (binding?.source !== 'gh' || binding.host !== 'github.com' || !path.isAbsolute(executable)
      || !path.isAbsolute(configDir) || !/^[A-Za-z0-9_-]{1,64}$/.test(login)) return null;
    const { stdout } = await run(executable, ['auth', 'token', '--hostname', 'github.com', '--user', login], {
      env: { ...process.env, GH_TOKEN: undefined, GITHUB_TOKEN: undefined, GH_CONFIG_DIR: configDir, GH_PROMPT_DISABLED: '1' },
      windowsHide: true, timeout: 15_000, maxBuffer: 8192,
    });
    return stdout.trim() ? { token: stdout.trim(), login } : null;
  } catch {
    return null;
  }
}

/**
 * One runtime process shared by everything that is not a turn: the model
 * list, sign-in state, forks, and work on sessions no turn has open. It
 * starts on demand and stops once nothing has used it for a while.
 */
export function createCopilotDirectory(dependencies: {
  openClient?: typeof openCopilotClient;
  readNodeLogin?: typeof readCodeyGitHubLogin;
  idleMs?: number;
} = {}) {
  const openClient = dependencies.openClient ?? openCopilotClient;
  const readNodeLogin = dependencies.readNodeLogin ?? readCodeyGitHubLogin;
  let opened: SharedClient | null = null;
  let resolved: { credential: Promise<CopilotCredential | null>; expiresAt: number } | null = null;

  const discard = (entry: SharedClient): void => {
    if (opened === entry) opened = null;
    clearTimeout(entry.timer);
    void entry.client.then(closeCopilotClient, () => {});
  };

  /**
   * An account chosen for Copilot itself wins: `COPILOT_GITHUB_TOKEN`, then
   * `copilot login`. After those comes the account the node was set up with,
   * and last whichever one GitHub CLI happens to have active.
   */
  async function resolveCredential(): Promise<CopilotCredential | null> {
    const client = await openClient();
    let found: CopilotCredential | null = null;
    try {
      const status = await client.getAuthStatus();
      if (status.isAuthenticated) {
        found = {
          method: status.authType === 'env' ? 'environment' : status.authType === 'gh-cli' ? 'gh_cli' : 'copilot_login',
          login: status.login ?? null,
        };
      }
    } finally {
      void closeCopilotClient(client);
    }
    if (found && found.method !== 'gh_cli') return found;
    const node = await readNodeLogin();
    return node ? { method: 'codey_login', token: node.token, login: node.login } : found;
  }

  function credential(): Promise<CopilotCredential | null> {
    if (!resolved || resolved.expiresAt < Date.now()) {
      const entry = { credential: resolveCredential(), expiresAt: Date.now() + CREDENTIAL_TTL_MS };
      resolved = entry;
      // Not being signed in, or failing to find out, is asked again next time.
      const forget = () => { if (resolved === entry) resolved = null; };
      entry.credential.then((found) => { if (!found) forget(); }, forget);
    }
    return resolved.credential;
  }

  async function use<T>(operation: (client: CopilotClient) => Promise<T>): Promise<T> {
    if (!opened) {
      const entry: SharedClient = {
        client: credential().then((found) => openClient({ credential: found })),
        users: 0,
      };
      opened = entry;
      entry.client.then((client) => onCopilotRuntimeExit(client, () => { if (opened === entry) opened = null; }),
        () => { if (opened === entry) opened = null; });
    }
    const entry = opened;
    clearTimeout(entry.timer);
    entry.users += 1;
    try {
      return await operation(await entry.client);
    } finally {
      entry.users -= 1;
      if (entry.users === 0 && opened === entry) {
        entry.timer = setTimeout(() => discard(entry), dependencies.idleMs ?? SHARED_CLIENT_IDLE_MS);
        entry.timer.unref();
      }
    }
  }

  return {
    use,
    credential,
    /** Forgets the account and the process signed in with it, after a failed sign-in or a new login. */
    reset(): void {
      resolved = null;
      if (opened) discard(opened);
    },
  };
}

/** Models, auth, forks, titles and session maintenance share this process. */
export const copilotDirectory = createCopilotDirectory();

/** What to do when no GitHub account is signed in. The auth facet shows it, and nothing else works until it is done. */
export function copilotLoginHint(env: NodeJS.ProcessEnv = process.env): string {
  return env.CODEY_MANAGED === 'true'
    ? 'Sign in to GitHub with codey copilot login.'
    : 'Sign in to GitHub with copilot login or gh auth login.';
}

/** The account the model list and every session are opened with, or an error that says how to sign in. */
export async function requireCopilotCredential(): Promise<CopilotCredential> {
  const credential = await copilotDirectory.credential();
  if (!credential) {
    throw new AppError(`GitHub Copilot is not signed in. ${copilotLoginHint()}`, { code: 'COPILOT_NOT_SIGNED_IN', statusCode: 401 });
  }
  return credential;
}

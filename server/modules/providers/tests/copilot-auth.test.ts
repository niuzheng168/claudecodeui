import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import test from 'node:test';

import type { CopilotClient } from '@microsoft/copilot-sdk';

import { CopilotProviderAuth } from '@/modules/providers/list/copilot/copilot-auth.provider.js';
import {
  createCopilotDirectory, isOwnCopilotRuntime, openCopilotClient, readCodeyGitHubLogin,
} from '@/modules/providers/list/copilot/copilot-client.service.js';
import type { CopilotCredential } from '@/modules/providers/list/copilot/copilot-client.service.js';
import type { AnyRecord } from '@/shared/index.js';

import { withFakeCopilot } from './fixtures/fake-copilot-runtime.js';

/** A directory whose runtime reports `auth` and whose node has the login `node`. */
function directory(auth: AnyRecord | Error, node: { token: string; login: string | null } | null = null, idleMs?: number) {
  const opened: Array<{ credential: CopilotCredential | null | undefined; child: EventEmitter & { exitCode: number | null; signalCode: string | null }; stopped: boolean }> = [];
  let nodeReads = 0;
  const value = createCopilotDirectory({
    ...(idleMs === undefined ? {} : { idleMs }),
    readNodeLogin: async () => { nodeReads += 1; return node; },
    openClient: async (options = {}) => {
      const entry = { credential: options.credential, child: Object.assign(new EventEmitter(), { exitCode: null, signalCode: null }), stopped: false };
      opened.push(entry);
      return {
        cliProcess: entry.child, getAuthStatus: async () => { if (auth instanceof Error) throw auth; return auth; },
        stop: async () => { entry.stopped = true; return []; }, forceStop: async () => {},
      } as unknown as CopilotClient;
    },
  });
  return { value, opened, nodeReads: () => nodeReads };
}

const NODE = { token: 'node-token', login: 'node-user' };

test('an account chosen for Copilot wins over the node\'s, and the node\'s over GitHub CLI\'s', async () => {
  const env = directory({ isAuthenticated: true, authType: 'env', login: 'env-user' }, NODE);
  assert.deepEqual(await env.value.credential(), { method: 'environment', login: 'env-user' });
  const login = directory({ isAuthenticated: true, authType: 'user', login: 'cli-user' }, NODE);
  assert.deepEqual(await login.value.credential(), { method: 'copilot_login', login: 'cli-user' });
  assert.deepEqual([env.nodeReads(), login.nodeReads()], [0, 0], 'the node\'s token is not even read');

  const gh = { isAuthenticated: true, authType: 'gh-cli', login: 'gh-user' };
  assert.deepEqual(await directory(gh, NODE).value.credential(), { method: 'codey_login', token: 'node-token', login: 'node-user' });
  assert.deepEqual(await directory(gh).value.credential(), { method: 'gh_cli', login: 'gh-user' });
  assert.deepEqual(await directory({ isAuthenticated: false }, NODE).value.credential(), { method: 'codey_login', token: 'node-token', login: 'node-user' });
  assert.equal(await directory({ isAuthenticated: false }).value.credential(), null);
});

test('the account is looked up once, and again after nobody was signed in, a failure or a reset', async () => {
  const signedIn = directory({ isAuthenticated: true, authType: 'user', login: 'me' });
  await Promise.all([signedIn.value.credential(), signedIn.value.credential()]);
  assert.equal(signedIn.opened.length, 1);
  assert.equal(signedIn.opened[0].stopped, true, 'the process that was asked does not stay');
  signedIn.value.reset();
  await signedIn.value.credential();
  assert.equal(signedIn.opened.length, 2);
  for (const again of [directory({ isAuthenticated: false }), directory(new Error('broken'))]) {
    for (let time = 0; time < 2; time += 1) await again.value.credential().catch(() => {});
    assert.equal(again.opened.length, 2);
  }
});

test('one process serves everything that is not a turn, until it dies or nothing needs it', async () => {
  const shared = directory({ isAuthenticated: false }, NODE, 1);
  const clients = await Promise.all([shared.value.use(async (client) => client), shared.value.use(async (client) => client)]);
  assert.equal(clients[0], clients[1]);
  assert.equal(shared.opened.length, 2, 'one to find the account, one signed in with it');
  assert.deepEqual(shared.opened[1].credential, { method: 'codey_login', token: 'node-token', login: 'node-user' });
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  assert.equal(shared.opened[1].stopped, true);

  const busy = directory({ isAuthenticated: false }, NODE);
  await assert.rejects(busy.value.use(async () => { throw new Error('refused'); }), /refused/);
  await busy.value.use(async () => {});
  assert.equal(busy.opened.length, 2, 'an operation that fails does not cost the process');
  busy.opened[1].child.exitCode = 1;
  busy.opened[1].child.emit('exit', 1);
  await busy.value.use(async () => {});
  assert.equal(busy.opened.length, 3);
  busy.value.reset();
  await tick();
  assert.equal(busy.opened[2].stopped, true);
});

test('the node\'s own GitHub login is a token it was given, its token file, or an account bound in GitHub CLI', { skip: process.platform === 'win32' }, async () => {
  await withFakeCopilot(async ({ root }) => {
    const home = path.join(root, 'copilot-api');
    const env = { COPILOT_API_HOME: home };
    assert.equal(await readCodeyGitHubLogin(env), null);

    await mkdir(home, { recursive: true });
    const gh = path.join(root, 'gh');
    await writeFile(gh, '#!/bin/sh\n[ -z "$GH_TOKEN" ] && echo "token-of-$6-from-$GH_CONFIG_DIR"\n');
    await chmod(gh, 0o700);
    const binding = { source: 'gh', host: 'github.com', executable: gh, configDir: '/config', login: 'octocat' };
    const bind = (fields: AnyRecord) => writeFile(path.join(home, 'github-cli.json'), JSON.stringify({ ...binding, ...fields }));
    await bind({});
    assert.deepEqual(await readCodeyGitHubLogin(env), { token: 'token-of-octocat-from-/config', login: 'octocat' });
    for (const fields of [{ login: 'a; rm -rf' }, { executable: 'gh' }, { host: 'ghe.example.com' }, { source: 'file' }, { executable: path.join(root, 'missing') }]) {
      await bind(fields);
      assert.equal(await readCodeyGitHubLogin(env), null, JSON.stringify(fields));
    }

    await writeFile(path.join(home, 'github_token'), ' file-token \n');
    assert.deepEqual(await readCodeyGitHubLogin(env), { token: 'file-token', login: null });
    assert.deepEqual(await readCodeyGitHubLogin({ ...env, COPILOT_API_GITHUB_TOKEN: ' given ' }), { token: 'given', login: null });
    // A GitHub Enterprise server's token is no use to Copilot.
    assert.equal(await readCodeyGitHubLogin({ ...env, COPILOT_API_ENTERPRISE_URL: 'https://ghe.example.com' }), null);
  });
});

test('a runtime is started in the right place, with the login it cannot find itself and nothing it must not be told', async () => {
  await withFakeCopilot(async ({ home, workspace }) => {
    process.env.COPILOT_ALLOW_ALL = 'true';
    process.env.COPILOT_AGENT_SESSION_ID = 'the-session-this-node-runs-in';
    const client = await openCopilotClient({
      credential: { method: 'codey_login', token: 'node-token', login: null }, workingDirectory: workspace, env: { CODEY_SESSION_ID: 'app-session' },
    }) as unknown as AnyRecord;
    assert.equal(client.options.gitHubToken, 'node-token');
    assert.equal(client.options.baseDirectory, home);
    assert.equal(client.options.workingDirectory, workspace);
    assert.equal(client.connectionConfig.kind, 'spawned-stdio', 'a crash in it must not take the node down');
    assert.equal(client.resolvedEnv.CODEY_SESSION_ID, 'app-session');
    for (const key of ['COPILOT_ALLOW_ALL', 'COPILOT_AGENT_SESSION_ID', 'DATABASE_PATH']) assert.equal(key in client.resolvedEnv, false, key);
    assert.equal(isOwnCopilotRuntime(client.cliProcess.pid), true);
    await client.stop();
    assert.equal(isOwnCopilotRuntime(client.cliProcess.pid), false, 'its process ID may go to another program');
  });
});

test('the settings page shows the runtime and the account, or what to do about either', async () => {
  const runtime = { path: '/sdk/copilot-runtime', version: '2.0.16' };
  const status = (credential: () => Promise<CopilotCredential | null>, found: typeof runtime | null = runtime) => new CopilotProviderAuth({
    directory: { credential } as never, findRuntime: () => found,
  }).getStatus();
  const base = { provider: 'copilot', installed: true, installedVersion: '2.0.16', authenticated: false, email: null, method: null };
  assert.deepEqual(await status(async () => ({ method: 'codey_login', token: 'node-token', login: 'octocat' })), { ...base, authenticated: true, email: 'octocat', method: 'codey_login' });
  const signedOut = await status(async () => null);
  assert.deepEqual({ ...signedOut, error: undefined }, { ...base, error: undefined });
  assert.match(signedOut.error!, /^Sign in to GitHub/);
  assert.equal((await status(async () => { throw new Error('runtime would not start'); })).error, 'runtime would not start');
  const missing = await status(async () => { throw new Error('not to be asked'); }, null);
  assert.deepEqual([missing.installed, missing.authenticated], [false, false]);
  assert.match(missing.error!, /not installed/);
});

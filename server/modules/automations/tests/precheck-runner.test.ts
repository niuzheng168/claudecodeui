import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import type { ChildProcess } from 'node:child_process';

import {
  BoundedTailBuffer,
  redactPrecheckSecrets,
  runAutomationPrecheck,
} from '@/modules/automations/index.js';

async function withTempWorkspace(
  t: test.TestContext,
): Promise<{ dir: string; validatePath: (target: string) => Promise<{ valid: boolean; resolvedPath?: string; error?: string }> }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'codey-precheck-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const validatePath = async (target: string) => {
    const resolved = path.resolve(target);
    if (resolved === dir || resolved.startsWith(`${dir}${path.sep}`)) {
      return { valid: true, resolvedPath: resolved };
    }
    return { valid: false, error: 'Outside test workspace' };
  };
  return { dir, validatePath };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

async function waitForFile(filePath: string, timeoutMs = 2_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const content = (await readFile(filePath, 'utf8')).trim();
      if (content) return content;
    } catch {
      // Wait for child shell to write pid file.
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

test('precheck passes on exit 0, fails cleanly on non-zero exit, and strips server-internal env vars', async (t) => {
  const { dir, validatePath } = await withTempWorkspace(t);

  const ok = await runAutomationPrecheck(
    {
      runId: 'arun-0123456789abcdef',
      automationId: 'auto-0123456789abcdef',
      triggerSource: 'scheduled',
      cwd: dir,
      command: 'printf "id=%s run=%s src=%s ci=%s jwt=%s portal=%s" "$CODEY_AUTOMATION_ID" "$CODEY_AUTOMATION_RUN_ID" "$CODEY_TRIGGER_SOURCE" "$CI" "${JWT_SECRET:-unset}" "${CODEY_PORTAL_SSO_SECRET:-unset}"',
    },
    {
      validatePath,
      baseEnv: {
        ...process.env,
        JWT_SECRET: 'top-secret-jwt-value',
        CODEY_PORTAL_SSO_SECRET: 'top-secret-portal-sso',
      },
    },
  );

  assert.equal(ok.passed, true);
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.timedOut, false);
  assert.equal(ok.error, null);
  assert.equal(ok.resolvedCwd, dir);
  assert.ok(ok.durationMs >= 0);
  assert.equal(
    ok.stdout,
    'id=auto-0123456789abcdef run=arun-0123456789abcdef src=scheduled ci=true jwt=unset portal=unset',
  );
  assert.equal(ok.output, ok.stdout);

  const skipped = await runAutomationPrecheck(
    { cwd: dir, command: 'echo "nothing to do" && echo "err line" >&2 && exit 7' },
    { validatePath },
  );
  assert.equal(skipped.passed, false);
  assert.equal(skipped.exitCode, 7);
  assert.equal(skipped.timedOut, false);
  assert.equal(skipped.error, null);
  assert.match(skipped.stdout, /nothing to do/);
  assert.match(skipped.stderr, /err line/);
  assert.match(skipped.output, /nothing to do/);
  assert.match(skipped.output, /err line/);
});

test('BoundedTailBuffer and precheck keep a valid UTF-8 32KB tail without mojibake', async (t) => {
  const sink = new BoundedTailBuffer(16);
  // Each Chinese character is 3 bytes in UTF-8 (10 chars = 30 bytes > 16 bytes).
  sink.push(Buffer.from('一二三四五六七八九十', 'utf8'));
  assert.equal(sink.truncated, true);
  const decoded = sink.toUtf8String();
  assert.ok(!decoded.includes('\uFFFD'), 'truncated head must not contain UTF-8 replacement characters');
  assert.ok(Buffer.byteLength(decoded, 'utf8') <= 16);
  assert.ok(decoded.endsWith('九十'));

  const { dir, validatePath } = await withTempWorkspace(t);
  const result = await runAutomationPrecheck(
    {
      cwd: dir,
      command: `${JSON.stringify(process.execPath)} -e "process.stdout.write('中'.repeat(16000) + 'TAIL_END_MARKER')"`,
    },
    { validatePath },
  );

  assert.equal(result.passed, true);
  assert.equal(result.stdoutTruncated, true);
  assert.equal(result.truncated, true);
  assert.ok(Buffer.byteLength(result.stdout, 'utf8') <= 32 * 1024);
  assert.ok(!result.stdout.includes('\uFFFD'));
  assert.ok(result.stdout.endsWith('TAIL_END_MARKER'));
});

test('precheck redacts known credentials, tokens, PEM keys, auth headers, and URL passwords', async (t) => {
  const sample = [
    'gh=' + 'ghp' + '_1234567890abcdef1234567890abcdef1234',
    'pat=' + 'github_pat' + '_1234567890abcdef1234567890abcdef12345678',
    'openai=' + 'sk' + '-proj-abcdefghijklmnopqrstuvwxyz123456',
    'slack=' + 'xoxb' + '-1234567890-abcdefghij',
    'aws=' + 'AKIA' + 'IOSFODNN7EXAMPLE',
    'azure=AccountKey=abcdefghijklmnopqrstuvwxyz0123456789+/==',
    'webhook=' + 'whsec' + '_abcdefghijklmnopqrstuvwxyz123456',
    'codey=' + 'cdy' + '_abcdefghijklmnopqrstuvwxyz123456',
    'Authorization: Bearer supersecretjwtvalue123456',
    'url=https://alice:s3cr3tpass@example.com/org/repo.git',
    ['-----BEGIN ', 'RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAtest\n-----END ', 'RSA PRIVATE KEY-----'].join(''),
  ].join('\n');

  const redacted = redactPrecheckSecrets(sample);
  for (const leak of [
    'ghp' + '_1234567890',
    'github_pat' + '_1234',
    'sk' + '-proj-abc',
    'xoxb' + '-123456',
    'AKIA' + 'IOSFODNN7EXAMPLE',
    'abcdefghijklmnopqrstuvwxyz0123456789',
    'whsec' + '_abcdef',
    'cdy' + '_abcdef',
    'supersecretjwtvalue',
    's3cr3tpass',
    'MIIEpAIBAAKCAQEAtest',
  ]) {
    assert.ok(!redacted.includes(leak), `expected secret fragment to be redacted: ${leak}`);
  }
  assert.match(redacted, /\[REDACTED:github_token\]/);
  assert.match(redacted, /\[REDACTED:api_key\]/);
  assert.match(redacted, /\[REDACTED:codey_secret\]/);
  assert.match(redacted, /\[REDACTED:private_key\]/);
  assert.match(redacted, /\[REDACTED:url_credentials\]/);

  const { dir, validatePath } = await withTempWorkspace(t);
  const res = await runAutomationPrecheck(
    { cwd: dir, command: `echo "token=${'sk'}-1234567890abcdefghij1234567890ab ${'whsec'}_1234567890abcdefghij"` },
    { validatePath },
  );
  assert.equal(res.passed, true);
  assert.ok(!res.stdout.includes('sk-1234567890'));
  assert.ok(!res.stdout.includes('whsec_1234567890'));
  assert.match(res.stdout, /\[REDACTED:api_key\]/);
  assert.match(res.stdout, /\[REDACTED:codey_secret\]/);
});

test('precheck rejects paths outside workspace or missing directories, and supports home + repoSubdir', async (t) => {
  const { dir, validatePath } = await withTempWorkspace(t);
  const repoDir = path.join(dir, 'vienna');
  await mkdir(repoDir);

  await assert.rejects(
    runAutomationPrecheck({ cwd: '/etc', command: 'echo nope' }, { validatePath }),
    { code: 'AUTOMATION_PRECHECK_INVALID_PATH', statusCode: 400 },
  );

  await assert.rejects(
    runAutomationPrecheck({ cwd: path.join(dir, 'does-not-exist'), command: 'echo nope' }, { validatePath }),
    { code: 'AUTOMATION_PRECHECK_NO_DIRECTORY', statusCode: 404 },
  );

  await assert.rejects(
    runAutomationPrecheck(
      { home: 'voice-agent', repoSubdir: '../escape', command: 'echo nope' },
      { validatePath, resolveHome: async () => dir },
    ),
    { code: 'AUTOMATION_PRECHECK_INVALID', statusCode: 400 },
  );

  const ok = await runAutomationPrecheck(
    { home: 'voice-agent', repoSubdir: 'vienna', command: 'pwd' },
    { validatePath, resolveHome: async () => dir },
  );
  assert.equal(ok.passed, true);
  assert.equal(ok.resolvedCwd, repoDir);
});

test('precheck timeout kills the entire POSIX process tree (including background sleep children and SIGTERM-trapping children)', { skip: process.platform === 'win32' }, async (t) => {
  const { dir, validatePath } = await withTempWorkspace(t);
  const pidFile = path.join(dir, 'bg.pid');

  const runPromise = runAutomationPrecheck(
    {
      cwd: dir,
      command: `sleep 60 & echo $! > ${JSON.stringify(pidFile)}; wait`,
      timeoutSeconds: 5,
    },
    {
      validatePath,
      timeoutMsOverride: 250,
      killGraceMs: 150,
    },
  );

  const childPidText = await waitForFile(pidFile);
  const childPid = Number.parseInt(childPidText, 10);
  assert.ok(Number.isInteger(childPid) && childPid > 0, `expected valid background pid, got ${childPidText}`);

  const result = await runPromise;
  assert.equal(result.passed, false);
  assert.equal(result.timedOut, true);
  assert.equal(result.exitCode, null);
  assert.match(result.error ?? '', /timed out/i);

  // Give the OS a brief moment to reap the terminated background child.
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(isPidAlive(childPid), false, `background child PID ${childPid} must not survive timeout`);

  // Also test a process that ignores SIGTERM to confirm SIGKILL escalation settles quickly.
  const trapPidFile = path.join(dir, 'trap.pid');
  const trapPromise = runAutomationPrecheck(
    {
      cwd: dir,
      command: `trap '' TERM; echo $$ > ${JSON.stringify(trapPidFile)}; while true; do sleep 1; done`,
      timeoutSeconds: 5,
    },
    {
      validatePath,
      timeoutMsOverride: 250,
      killGraceMs: 150,
    },
  );
  const trapPid = Number.parseInt(await waitForFile(trapPidFile), 10);
  const trapResult = await trapPromise;
  assert.equal(trapResult.timedOut, true);
  assert.equal(trapResult.passed, false);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(isPidAlive(trapPid), false, `SIGTERM-ignoring child PID ${trapPid} must be killed with SIGKILL`);
});

test('precheck Windows timeout invokes taskkill /t /f only when the child has not exited', async (t) => {
  const { dir, validatePath } = await withTempWorkspace(t);
  const taskkills: number[] = [];

  const createFakeChild = (pid: number, exited: boolean) => {
    const emitter = new EventEmitter() as ChildProcess & { stdout: PassThrough; stderr: PassThrough };
    Object.defineProperty(emitter, 'pid', { value: pid });
    Object.defineProperty(emitter, 'exitCode', { value: exited ? 0 : null, writable: true });
    Object.defineProperty(emitter, 'signalCode', { value: null, writable: true });
    emitter.stdout = new PassThrough();
    emitter.stderr = new PassThrough();
    emitter.kill = () => true;
    return emitter;
  };

  const result = await runAutomationPrecheck(
    { cwd: dir, command: 'echo win', timeoutSeconds: 5 },
    {
      validatePath,
      platform: 'win32',
      timeoutMsOverride: 50,
      spawnCommand: () => createFakeChild(4242, false),
      execTaskkill: (pid, cb) => {
        taskkills.push(pid);
        cb(null);
      },
    },
  );
  assert.equal(result.timedOut, true);
  assert.equal(result.passed, false);
  assert.deepEqual(taskkills, [4242]);

  // PID reuse guard: if child already exited before timeout fires, do not run taskkill.
  const reusedResult = await runAutomationPrecheck(
    { cwd: dir, command: 'echo win', timeoutSeconds: 5 },
    {
      validatePath,
      platform: 'win32',
      timeoutMsOverride: 50,
      spawnCommand: () => createFakeChild(9999, true),
      execTaskkill: (pid, cb) => {
        taskkills.push(pid);
        cb(null);
      },
    },
  );
  assert.equal(reusedResult.timedOut, true);
  assert.deepEqual(taskkills, [4242], 'must not call taskkill when child.exitCode is non-null');
});

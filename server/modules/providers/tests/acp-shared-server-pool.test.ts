import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  createSuffixVariantCodec,
  DEFAULT_ACP_CAPABILITIES,
  type AcpCwdScope,
  type AcpDialect,
} from '@/modules/providers/acp/dialects/acp-dialect.js';
import { AcpSharedServerPool } from '@/modules/providers/acp/pool/acp-shared-server-pool.js';

import type { FakeAcpScenario } from './fixtures/fake-acp-agent.js';

const FIXTURE_PATH = fileURLToPath(new URL('./fixtures/fake-acp-agent.ts', import.meta.url));
const TSX_LOADER = import.meta.resolve('tsx/esm');

let tempRoot = '';
let binDir = '';
let wrapperPath = '';
let projA = '';
let projB = '';
let logSeq = 0;

function isPidAlive(pid: number | undefined): boolean {
  if (!pid) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidExit(pid: number | undefined, timeoutMs = 4000): Promise<boolean> {
  if (!pid) {
    return true;
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !isPidAlive(pid);
}

async function readLogEntries(logFile: string): Promise<Array<Record<string, unknown>>> {
  const raw = await readFile(logFile, 'utf8').catch(() => '');
  return raw
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function makeFakeDialect(opts: {
  id?: 'acp-test' | 'gemini';
  cwdScope?: AcpCwdScope;
  idleTtlMs?: number;
  configPaths?: string[];
  scenario: FakeAcpScenario;
  logFile: string;
}): AcpDialect {
  return {
    id: opts.id ?? 'acp-test',
    displayName: 'Fake ACP Test',
    source: 'custom',
    command: wrapperPath,
    buildArgs: () => ['acp'],
    env: {
      FAKE_ACP_SCENARIO: JSON.stringify(opts.scenario),
      FAKE_ACP_LOG: opts.logFile,
    },
    poolPolicy: {
      cwdScope: opts.cwdScope ?? 'shared-multi-cwd',
      idleTtlMs: opts.idleTtlMs ?? 60_000,
      getConfigFingerprintPaths: opts.configPaths ? () => opts.configPaths! : undefined,
    },
    capabilities: DEFAULT_ACP_CAPABILITIES,
    historyMode: 'codey-jsonl',
  };
}

before(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'acp-pool-test-'));
  binDir = path.join(tempRoot, 'bin');
  projA = path.join(tempRoot, 'proj-a');
  projB = path.join(tempRoot, 'proj-b');
  await Promise.all([mkdir(binDir), mkdir(projA), mkdir(projB)]);

  wrapperPath = path.join(binDir, 'fake-acp-cli');
  await writeFile(
    wrapperPath,
    `#!/bin/sh\nunset TSX_TSCONFIG_PATH\nexec "${process.execPath}" --import "${TSX_LOADER}" "${FIXTURE_PATH}" "$@"\n`,
    'utf8',
  );
  await chmod(wrapperPath, 0o755);
});

after(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

test('createSuffixVariantCodec collapses, splits, and restores flat model variants', () => {
  const codec = createSuffixVariantCodec({ separators: [':', '#'] });
  const raw = [
    { modelId: 'claude-sonnet-5:high', name: 'Claude Sonnet 5 (High)' },
    { modelId: 'claude-sonnet-5:low', name: 'Claude Sonnet 5 (Low)' },
    { modelId: 'claude-sonnet-5:medium', name: 'Claude Sonnet 5 (Medium)' },
    { modelId: 'gpt-4o', name: 'GPT-4o' },
    { modelId: 'o3#low', name: 'o3' },
    { modelId: 'o3', name: 'o3' },
  ];

  const collapsed = codec.collapseOptions(raw);
  assert.equal(collapsed.length, 3);
  assert.equal(collapsed[0].value, 'claude-sonnet-5');
  assert.equal(collapsed[0].label, 'Claude Sonnet 5');
  assert.deepEqual(
    collapsed[0].effort?.values.map((v) => v.value),
    ['low', 'medium', 'high'],
  );
  assert.equal(collapsed[1].value, 'gpt-4o');
  assert.equal(collapsed[1].effort, undefined);
  assert.equal(collapsed[2].value, 'o3');
  assert.deepEqual(collapsed[2].effort?.values.map((v) => v.value), ['low']);

  assert.deepEqual(codec.splitWireModel('claude-sonnet-5:high', raw), {
    model: 'claude-sonnet-5',
    effort: 'high',
  });
  assert.equal(codec.toWireModelId('claude-sonnet-5', 'low', raw), 'claude-sonnet-5:low');
  assert.equal(codec.toWireModelId('o3', undefined, raw), 'o3');
});

test('coalesces concurrent cold open() calls into a single process and reuses across workspaces for shared-multi-cwd', async () => {
  const logFile = path.join(tempRoot, `log-${++logSeq}.jsonl`);
  const pool = new AcpSharedServerPool({ installExitHook: false, killGraceMs: 250 });
  const dialect = makeFakeDialect({
    cwdScope: 'shared-multi-cwd',
    scenario: { initializeDelayMs: 60 },
    logFile,
  });

  try {
    // 3 concurrent cold opens across two workspaces -> MUST spawn exactly 1 process.
    const [lease1, lease2, lease3] = await Promise.all([
      pool.open({ dialect, cwd: projA, homeDir: tempRoot }),
      pool.open({ dialect, cwd: projB, homeDir: tempRoot }),
      pool.open({ dialect, cwd: projA, homeDir: tempRoot }),
    ]);

    assert.equal(lease1.pid, lease2.pid);
    assert.equal(lease2.pid, lease3.pid);
    assert.equal(pool.activeServerCount, 1);

    const entries = await readLogEntries(logFile);
    const starts = entries.filter((e) => e.type === 'started');
    const inits = entries.filter((e) => e.type === 'request' && e.method === 'initialize');
    assert.equal(starts.length, 1);
    assert.equal(inits.length, 1);
    assert.equal(starts[0].ownerPid, String(process.pid));
    assert.equal(starts[0].dialect, 'acp-test');

    lease1.release();
    lease2.release();
    lease3.release();
  } finally {
    await pool.closeAll();
  }
});

test('isolates servers per directory for per-cwd and tears down immediately for per-turn', async () => {
  const logFile = path.join(tempRoot, `log-${++logSeq}.jsonl`);
  const pool = new AcpSharedServerPool({ installExitHook: false, killGraceMs: 250 });

  const perCwdDialect = makeFakeDialect({
    id: 'gemini',
    cwdScope: 'per-cwd',
    scenario: {},
    logFile,
  });
  const perTurnDialect = makeFakeDialect({
    id: 'acp-test',
    cwdScope: 'per-turn',
    scenario: {},
    logFile,
  });

  try {
    const a1 = await pool.open({ dialect: perCwdDialect, cwd: projA, homeDir: tempRoot });
    const a2 = await pool.open({ dialect: perCwdDialect, cwd: projA, homeDir: tempRoot });
    const b1 = await pool.open({ dialect: perCwdDialect, cwd: projB, homeDir: tempRoot });
    assert.equal(a1.pid, a2.pid, 'same cwd must share pooled server');
    assert.notEqual(a1.pid, b1.pid, 'different cwd must get distinct servers');
    a1.release();
    a2.release();
    b1.release();

    const turnLease = await pool.open({ dialect: perTurnDialect, cwd: projA, homeDir: tempRoot });
    const turnPid = turnLease.pid;
    assert.ok(isPidAlive(turnPid));
    turnLease.release();
    assert.equal(await waitForPidExit(turnPid), true, 'per-turn server must exit immediately on release');
  } finally {
    await pool.closeAll();
  }
});

test('reaps idle pooled servers after idleTtlMs', async () => {
  const logFile = path.join(tempRoot, `log-${++logSeq}.jsonl`);
  const pool = new AcpSharedServerPool({ installExitHook: false, killGraceMs: 250 });
  const dialect = makeFakeDialect({
    cwdScope: 'shared-multi-cwd',
    idleTtlMs: 120,
    scenario: {},
    logFile,
  });

  try {
    const lease = await pool.open({ dialect, cwd: projA, homeDir: tempRoot });
    const pid = lease.pid;
    assert.ok(isPidAlive(pid));
    lease.release();

    assert.equal(await waitForPidExit(pid, 3000), true, 'idle server should be reaped after TTL');
    assert.equal(pool.activeServerCount, 0);
  } finally {
    await pool.closeAll();
  }
});

test('config mtime change produces a new launchFingerprint and cleanly drains the old server', async () => {
  const logFile = path.join(tempRoot, `log-${++logSeq}.jsonl`);
  const cfgPath = path.join(tempRoot, `cfg-${logSeq}.json`);
  await writeFile(cfgPath, '{"version":1}', 'utf8');

  const pool = new AcpSharedServerPool({ installExitHook: false, killGraceMs: 250 });
  const dialect = makeFakeDialect({
    cwdScope: 'shared-multi-cwd',
    idleTtlMs: 60_000,
    configPaths: [cfgPath],
    scenario: {},
    logFile,
  });

  try {
    const oldLease = await pool.open({ dialect, cwd: projA, homeDir: tempRoot });
    const oldPid = oldLease.pid;

    // Modify config file (new size + bumped mtime) -> new fingerprint + new poolKey.
    await writeFile(cfgPath, '{"version":2,"extra":true}', 'utf8');
    const future = new Date(Date.now() + 5000);
    await utimes(cfgPath, future, future);

    // Mark old server draining while its active lease continues running.
    await pool.retireMatching((s) => s.poolKey === oldLease.poolKey, 'drain');
    assert.ok(isPidAlive(oldPid), 'draining server must stay alive until sibling lease finishes');

    // New open immediately starts a fresh server with the new fingerprint without being blocked.
    const newLease = await pool.open({ dialect, cwd: projA, homeDir: tempRoot });
    assert.notEqual(newLease.pid, oldPid);
    assert.notEqual(newLease.poolKey, oldLease.poolKey);

    // Once oldLease finishes and releases, the draining old server stops automatically.
    oldLease.release();
    assert.equal(await waitForPidExit(oldPid), true, 'draining server must exit after last lease releases');
    assert.ok(isPidAlive(newLease.pid), 'new server must remain alive');
    newLease.release();
  } finally {
    await pool.closeAll();
  }
});

test('Retirement Guard blocks same-key open() until confirmed OS exit and escalates SIGKILL on SIGTERM-ignoring server', async () => {
  const logFile = path.join(tempRoot, `log-${++logSeq}.jsonl`);
  const pool = new AcpSharedServerPool({ installExitHook: false, killGraceMs: 600 });
  const delayedDialect = makeFakeDialect({
    cwdScope: 'shared-multi-cwd',
    scenario: { sigtermExitDelayMs: 250 },
    logFile,
  });

  try {
    const lease1 = await pool.open({ dialect: delayedDialect, cwd: projA, homeDir: tempRoot });
    const pid1 = lease1.pid!;
    const key1 = lease1.poolKey;
    lease1.release();

    // Start guarded retirement (child takes 250ms to exit after SIGTERM).
    const retirePromise = pool.retireMatching((s) => s.poolKey === key1, 'guard');

    // Concurrently request the EXACT same poolKey -> must wait until pid1 has truly exited!
    const openStart = Date.now();
    const lease2 = await pool.open({ dialect: delayedDialect, cwd: projA, homeDir: tempRoot });
    const openElapsed = Date.now() - openStart;

    await retirePromise;
    assert.equal(isPidAlive(pid1), false, 'old OS process must already be exited before respawn');
    assert.notEqual(lease2.pid, pid1);
    assert.ok(openElapsed >= 180, `expected open() to await OS exit (elapsed=${openElapsed}ms)`);
    lease2.release();
  } finally {
    await pool.closeAll();
  }

  // Now verify SIGTERM -> SIGKILL escalation when child traps and ignores SIGTERM.
  const logFile2 = path.join(tempRoot, `log-${++logSeq}.jsonl`);
  const pool2 = new AcpSharedServerPool({ installExitHook: false, killGraceMs: 150 });
  const stubbornDialect = makeFakeDialect({
    cwdScope: 'shared-multi-cwd',
    scenario: { ignoreSigterm: true },
    logFile: logFile2,
  });

  try {
    const lease = await pool2.open({ dialect: stubbornDialect, cwd: projA, homeDir: tempRoot });
    const pid = lease.pid!;
    lease.release();
    await pool2.closeAll();
    assert.equal(isPidAlive(pid), false, 'stubborn SIGTERM-ignoring process must be killed by SIGKILL');
  } finally {
    await pool2.closeAll();
  }
});

test('in-flight open() invalidated by retireMatching() discards stale server and retries cleanly', async () => {
  const logFile = path.join(tempRoot, `log-${++logSeq}.jsonl`);
  const pool = new AcpSharedServerPool({ installExitHook: false, killGraceMs: 250 });
  const dialect = makeFakeDialect({
    cwdScope: 'shared-multi-cwd',
    scenario: { initializeDelayMs: 120 },
    logFile,
  });

  try {
    const openPromise = pool.open({ dialect, cwd: projA, homeDir: tempRoot });
    // Trigger retirement while the initial handshake is still in flight.
    await new Promise((resolve) => setTimeout(resolve, 40));
    await pool.retireMatching((s) => s.dialectId === 'acp-test', 'guard');

    const lease = await openPromise;
    assert.ok(isPidAlive(lease.pid));

    const entries = await readLogEntries(logFile);
    const starts = entries.filter((e) => e.type === 'started');
    assert.ok(starts.length >= 2, 'expected stale start to be discarded and fresh server spawned');
    lease.release();
  } finally {
    await pool.closeAll();
  }
});

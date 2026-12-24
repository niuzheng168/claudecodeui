import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import { closeConnection, initializeDatabase, prAutoDrivesDb, sessionsDb, userDb } from '@/modules/database/index.js';
import {
  closePrAutoDriveMonitor,
  pollSinglePrAutoDrive,
  prAutoDriveService,
  toDriveProgress,
} from '@/modules/providers/services/pr-auto-drive.service.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { parseDeployReport, parsePrWorkerStatus, readWorkerReply } from '@/modules/providers/services/pr-drive-worker.service.js';
import { parsePullRequestTargetUrl } from '@/modules/providers/services/pr-inspector.service.js';
import type { PrInspectionSnapshot } from '@/modules/providers/services/pr-inspector.service.js';
import { codeyBundledSkillFile } from '@/modules/providers/shared/skills/codey-bundled-skills.js';
import { chatRunRegistry, connectedClients } from '@/modules/websocket/index.js';
import type { NormalizedMessage } from '@/shared/index.js';

const PARENT_ID = 'pr-worker-parent';

async function withIsolatedDatabase(runTest: (userId: number, directory: string) => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'pr-auto-drive-worker-'));

  closeConnection();
  closePrAutoDriveMonitor();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await writeFile(process.env.DATABASE_PATH, '');
  await initializeDatabase();

  try {
    const user = userDb.createUser('driver', 'hash');
    await runTest(Number(user.id), tempDirectory);
  } finally {
    chatRunRegistry.clearAll();
    connectedClients.clear();
    closePrAutoDriveMonitor();
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

/** A runtime where the listed sessions report background work, i.e. count as busy. */
function makeRuntime(busySessions: Set<string> = new Set()) {
  return {
    hasRuntime: () => true,
    hasBackgroundWork: (sessionId: string) => busySessions.has(sessionId),
    run: async () => undefined,
    abort: async () => true,
  } as never;
}

function openSnapshot(target: NonNullable<ReturnType<typeof parsePullRequestTargetUrl>>, overrides: Partial<PrInspectionSnapshot> = {}): PrInspectionSnapshot {
  return {
    target,
    title: 'Add retries',
    prState: 'open',
    isDraft: false,
    headSha: 'sha-1',
    sourceBranch: 'feat/retries',
    targetBranch: 'main',
    hasConflicts: false,
    checks: [{ name: 'unit', state: 'failed', isBlocking: true, buildId: 77 }],
    unresolvedThreads: [],
    approvalSatisfied: true,
    autoMergeEnabled: false,
    canMergeNow: false,
    ...overrides,
  };
}

function deployBlock(report: Record<string, unknown>): string {
  return `Status table…\n<codey-deploy-status>\n${JSON.stringify(report)}\n</codey-deploy-status>`;
}

test('PR fixes run in a background worker of the same harness while the owning session stays busy', async (t) => {
  // The Copilot account's own models would come from GitHub.
  t.mock.method(providerRegistry.resolveProvider('copilot').models, 'getSupportedModels', async () => ({ DEFAULT: 'auto', OPTIONS: [{ value: 'auto', label: 'Auto' }] }));
  for (const provider of ['claude', 'codex', 'antigravity', 'copilot'] as const) {
    await withIsolatedDatabase(async (userId, directory) => {
      sessionsDb.createAppSession(PARENT_ID, provider, directory, 'Retry work');
      const target = parsePullRequestTargetUrl('https://github.com/acme/service/pull/12')!;
      const turns: Array<{ sessionId: string; content: string; options?: Record<string, unknown> }> = [];
      let nowMs = Date.parse('2026-12-10T08:00:00.000Z');
      let snapshot = openSnapshot(target);

      // The user is mid-turn in the owning session: that no longer holds the drive back.
      const deps = {
        runtime: makeRuntime(new Set([PARENT_ID])),
        inspectPr: async () => snapshot,
        triggerAutoMerge: async () => ({ enabled: true, merged: false, detail: 'auto-merge on' }),
        runTurn: async (input: { sessionId: string; content: string; options?: Record<string, unknown> }) => {
          turns.push(input);
          return { started: true as const, error: null };
        },
        readReply: async () => ({ text: '<codey-pr-status state="pushed">fixed unit</codey-pr-status>', at: new Date(nowMs).toISOString() }),
        settleWhenTurnEnds: false,
        now: () => nowMs,
      };

      const started = await prAutoDriveService.startDrive({ userId, sessionId: PARENT_ID, prUrl: target.url, title: 'Add retries' }, deps);
      assert.equal(turns.length, 1, provider);
      const workerId = turns[0]!.sessionId;
      assert.notEqual(workerId, PARENT_ID);
      assert.equal(started.workerSessionId, workerId);
      assert.equal(started.status, 'driving');

      const worker = sessionsDb.getSessionById(workerId);
      assert.equal(worker?.provider, provider);
      assert.equal(worker?.parent_session_id, PARENT_ID);
      assert.equal(worker?.project_path, sessionsDb.getSessionById(PARENT_ID)?.project_path);
      assert.equal(worker?.custom_name, 'PR #12 · Add retries');
      assert.equal(turns[0]!.options?.permissionMode, 'bypassPermissions');

      const prompt = turns[0]!.content;
      assert.match(prompt, /<codey-pr-auto-drive /);
      assert.match(prompt, /background worker for the session "Retry work"/);
      assert.match(prompt, /Do not modify it/);
      assert.match(prompt, /buildId=77/);
      assert.match(prompt, /<codey-pr-status/);
      const skillFile = codeyBundledSkillFile('codey-pr-shepherd');
      assert.ok(skillFile, 'the shepherd skill ships with the server');
      assert.ok(prompt.includes(skillFile!));

      // The worker's reply is read; a new failing check wakes the same worker again.
      nowMs += 120_000;
      snapshot = openSnapshot(target, { headSha: 'sha-2', checks: [{ name: 'lint', state: 'failed', isBlocking: true, buildId: 78 }] });
      const second = await pollSinglePrAutoDrive(started.id, deps);
      assert.equal(turns.length, 2);
      assert.equal(turns[1]!.sessionId, workerId);
      assert.equal(second?.wakeups, 2);
    });
  }
});

test('a worker that needs the user pauses the drive with its reason', async () => {
  await withIsolatedDatabase(async (userId, directory) => {
    sessionsDb.createAppSession(PARENT_ID, 'codex', directory, 'Retry work');
    const target = parsePullRequestTargetUrl('https://dev.azure.com/contoso/Platform/_git/svc/pullrequest/901')!;
    let nowMs = Date.parse('2026-12-10T08:00:00.000Z');
    let turns = 0;
    const deps = {
      runtime: makeRuntime(),
      inspectPr: async () => openSnapshot(target, { checks: [], unresolvedThreads: [{ id: '5', excerpt: 'Why a new queue?' }] }),
      triggerAutoMerge: async () => ({ enabled: true, merged: false, detail: 'noop' }),
      runTurn: async () => {
        turns += 1;
        return { started: true as const, error: null };
      },
      readReply: async () => ({
        text: 'Replied on thread 5.\n<codey-pr-status state="needs_human">Reviewer asks whether to keep the old queue — your call.</codey-pr-status>',
        at: new Date(nowMs).toISOString(),
      }),
      settleWhenTurnEnds: false,
      now: () => nowMs,
    };

    const started = await prAutoDriveService.startDrive({ userId, sessionId: PARENT_ID, prUrl: target.url }, deps);
    nowMs += 90_000;
    const paused = await pollSinglePrAutoDrive(started.id, deps);
    assert.equal(paused?.status, 'error');
    assert.match(paused?.lastError ?? '', /keep the old queue/);
    nowMs += 600_000;
    await pollSinglePrAutoDrive(started.id, deps);
    assert.equal(turns, 1);
  });
});

test('深化落实 follows the rollout after the merge every two hours until it reports success', async () => {
  await withIsolatedDatabase(async (userId, directory) => {
    sessionsDb.createAppSession(PARENT_ID, 'claude', directory, 'Retry work');
    const target = parsePullRequestTargetUrl('https://dev.azure.com/contoso/Platform/_git/svc/pullrequest/950')!;
    const turns: Array<{ sessionId: string; content: string }> = [];
    let nowMs = Date.parse('2026-12-10T08:00:00.000Z');
    let reply = '';
    const deps = {
      runtime: makeRuntime(),
      inspectPr: async () => openSnapshot(target, { prState: 'merged', checks: [], mergeCommitSha: 'abc1234' }),
      triggerAutoMerge: async () => ({ enabled: true, merged: false, detail: 'noop' }),
      runTurn: async (input: { sessionId: string; content: string }) => {
        turns.push(input);
        return { started: true as const, error: null };
      },
      readReply: async () => ({ text: reply, at: new Date(nowMs).toISOString() }),
      settleWhenTurnEnds: false,
      now: () => nowMs,
    };

    // Merged already: tracking starts and the first check-in goes out at once.
    const started = await prAutoDriveService.startDrive(
      { userId, sessionId: PARENT_ID, prUrl: target.url, config: { trackDeployment: true } },
      deps,
    );
    assert.equal(started.status, 'merged');
    assert.equal(started.deploy?.status, 'tracking');
    assert.equal(started.deploy?.mergeCommitSha, 'abc1234');
    assert.equal(turns.length, 1);
    assert.match(turns[0]!.content, /<codey-deploy-verify /);
    assert.match(turns[0]!.content, /Merge commit: abc1234/);
    assert.ok(turns[0]!.content.includes(codeyBundledSkillFile('codey-deploy-verify')!));
    assert.match(turns[0]!.content, /wakes you again in 2 hours/);
    assert.match(turns[0]!.content, /follows the rollout until 2026-12-17T08:00:00\.000Z/);
    assert.equal(started.deploy?.endsAt, '2026-12-17T08:00:00.000Z');
    assert.equal(prAutoDrivesDb.listActive().length, 1);

    // The worker reports TIP verified and asks to be woken in an hour: that is two.
    reply = deployBlock({
      state: 'tracking',
      summary: 'TIP verified, Canary rolling out',
      nextCheckMinutes: 60,
      stages: [
        { name: 'TIP', state: 'succeeded', e2e: 'passed', detail: '24/24', url: 'https://dev.azure.com/contoso/_build/results?buildId=1' },
        { name: 'Canary', state: 'rolling out', e2e: 'pending', url: 'javascript:alert(1)' },
        { name: 'Prod', state: 'pending' },
      ],
      map: 'Build: svc-official (id 10). Rings: TIP, Canary (eastus2euap), Prod waves via release 20.',
    });
    nowMs += 5 * 60_000;
    const reported = await pollSinglePrAutoDrive(started.id, deps);
    assert.equal(reported?.deploy?.status, 'tracking');
    assert.equal(reported?.deploy?.report?.stages.length, 3);
    assert.equal(reported?.deploy?.report?.stages[1]?.state, 'in_progress');
    assert.equal(reported?.deploy?.report?.stages[1]?.url, undefined);
    assert.equal((reported?.deploy?.report as Record<string, unknown> | undefined)?.map, undefined, 'the map stays on the server');
    assert.equal(reported?.deploy?.nextCheckAt, new Date(nowMs + 120 * 60_000).toISOString());
    assert.equal(turns.length, 1);

    // Not due yet.
    nowMs += 90 * 60_000;
    await pollSinglePrAutoDrive(started.id, deps);
    assert.equal(turns.length, 1);

    // Due: the next check-in carries the last report and the map.
    nowMs += 31 * 60_000;
    await pollSinglePrAutoDrive(started.id, deps);
    assert.equal(turns.length, 2);
    assert.equal(turns[1]!.sessionId, turns[0]!.sessionId);
    assert.match(turns[1]!.content, /Your last report/);
    assert.match(turns[1]!.content, /svc-official/);

    reply = deployBlock({
      state: 'succeeded',
      summary: 'All rings run the change; E2E passed everywhere',
      stages: [
        { name: 'TIP', state: 'succeeded', e2e: 'passed' },
        { name: 'Canary', state: 'succeeded', e2e: 'passed' },
        { name: 'Prod', state: 'succeeded', e2e: 'passed' },
      ],
    });
    nowMs += 10 * 60_000;
    const done = await pollSinglePrAutoDrive(started.id, deps);
    assert.equal(done?.deploy?.status, 'succeeded');
    assert.equal(done?.deploy?.nextCheckAt, null);
    assert.equal(done?.deploy?.checks, 2);
    assert.equal(prAutoDrivesDb.listActive().length, 0);

    // The next PR of the repository starts from the map this one learned.
    const next = parsePullRequestTargetUrl('https://dev.azure.com/contoso/Platform/_git/svc/pullrequest/951')!;
    await prAutoDriveService.startDrive(
      { userId, sessionId: PARENT_ID, prUrl: next.url, config: { trackDeployment: true } },
      { ...deps, inspectPr: async () => openSnapshot(next, { prState: 'merged', checks: [], mergeCommitSha: 'def5678' }) },
    );
    assert.equal(turns.length, 3);
    assert.match(turns[2]!.content, /Deployment map an earlier check wrote/);
    assert.match(turns[2]!.content, /svc-official/);
  });
});

test('深化落实 follows a rollout for a week: a last check at its end, then it stops however many checks it took', async () => {
  await withIsolatedDatabase(async (userId, directory) => {
    sessionsDb.createAppSession(PARENT_ID, 'codex', directory, 'Retry work');
    const target = parsePullRequestTargetUrl('https://dev.azure.com/contoso/Platform/_git/svc/pullrequest/960')!;
    const prompts: string[] = [];
    const startMs = Date.parse('2026-12-10T08:00:00.000Z');
    const endsAt = '2026-12-17T08:00:00.000Z';
    let nowMs = startMs;
    let reply = '';
    const deps = {
      runtime: makeRuntime(),
      inspectPr: async () => openSnapshot(target, { prState: 'merged', checks: [], mergeCommitSha: 'abc1234' }),
      triggerAutoMerge: async () => ({ enabled: true, merged: false, detail: 'noop' }),
      runTurn: async (input: { content: string }) => {
        prompts.push(input.content);
        return { started: true as const, error: null };
      },
      readReply: async () => ({ text: reply, at: new Date(nowMs).toISOString() }),
      settleWhenTurnEnds: false,
      now: () => nowMs,
    };
    const tracking = (nextCheckMinutes?: number) => deployBlock({
      state: 'tracking',
      summary: 'Prod wave 2 of 5',
      ...(nextCheckMinutes ? { nextCheckMinutes } : {}),
      stages: [{ name: 'TIP', state: 'succeeded', e2e: 'passed' }, { name: 'Prod', state: 'in_progress' }],
    });

    const started = await prAutoDriveService.startDrive(
      { userId, sessionId: PARENT_ID, prUrl: target.url, config: { trackDeployment: true } },
      deps,
    );
    // Far more check-ins than the old cap of 60, all inside the week, keep it going.
    reply = tracking();
    for (let check = 1; check <= 70; check += 1) {
      nowMs += 5 * 60_000;
      const state = await pollSinglePrAutoDrive(started.id, deps);
      assert.equal(state?.deploy?.status, 'tracking', `check ${check}`);
      nowMs = Date.parse(state!.deploy!.nextCheckAt!);
      await pollSinglePrAutoDrive(started.id, deps);
    }
    assert.equal(prompts.length, 71);

    // Late in the week a long wait is cut to its end, where the last check runs.
    nowMs = startMs + (6 * 24 + 20) * 3_600_000;
    reply = tracking(720);
    await pollSinglePrAutoDrive(started.id, deps);
    const late = await pollSinglePrAutoDrive(started.id, deps);
    assert.equal(late?.deploy?.nextCheckAt, endsAt);
    nowMs = Date.parse(endsAt) + 30_000;
    await pollSinglePrAutoDrive(started.id, deps);
    assert.equal(prompts.length, 72);
    nowMs += 5 * 60_000;
    const over = await pollSinglePrAutoDrive(started.id, deps);
    assert.equal(over?.deploy?.status, 'error');
    assert.equal(over?.deploy?.nextCheckAt, null);
    assert.equal(over?.deploy?.report?.summary, 'Prod wave 2 of 5', 'the last report stays');
    assert.match(over?.lastError ?? '', /for 7 days/);
    assert.equal(prAutoDrivesDb.listActive().length, 0);

    // Starting it again follows the rollout for another week.
    const again = await prAutoDriveService.startDrive(
      { userId, sessionId: PARENT_ID, prUrl: target.url, config: { trackDeployment: true } },
      deps,
    );
    assert.equal(again.deploy?.status, 'tracking');
    assert.equal(again.deploy?.endsAt, new Date(nowMs + 7 * 86_400_000).toISOString());
  });
});

test('deployment checks without a report retry, then give up; stopping keeps the PR merged', async () => {
  await withIsolatedDatabase(async (userId, directory) => {
    sessionsDb.createAppSession(PARENT_ID, 'antigravity', directory, 'Retry work');
    const target = parsePullRequestTargetUrl('https://github.com/acme/service/pull/40')!;
    let nowMs = Date.parse('2026-12-10T08:00:00.000Z');
    let turns = 0;
    const prompts: string[] = [];
    const deps = {
      runtime: makeRuntime(),
      inspectPr: async () => openSnapshot(target, { prState: 'merged', checks: [], mergeCommitSha: 'f00' }),
      triggerAutoMerge: async () => ({ enabled: true, merged: false, detail: 'noop' }),
      runTurn: async (input: { content: string }) => {
        turns += 1;
        prompts.push(input.content);
        return { started: true as const, error: null };
      },
      readReply: async () => ({ text: 'I looked around but forgot the block.', at: new Date(nowMs).toISOString() }),
      settleWhenTurnEnds: false,
      now: () => nowMs,
    };

    const started = await prAutoDriveService.startDrive(
      { userId, sessionId: PARENT_ID, prUrl: target.url, config: { trackDeployment: true } },
      deps,
    );
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      nowMs += 60_000;
      const state = await pollSinglePrAutoDrive(started.id, deps);
      if (attempt < 3) {
        assert.equal(state?.deploy?.status, 'tracking');
        assert.equal(state?.deploy?.nextCheckAt, new Date(nowMs + 2 * 60_000).toISOString());
        nowMs += 2 * 60_000;
        await pollSinglePrAutoDrive(started.id, deps);
        assert.match(prompts.at(-1) ?? '', /ended without the `<codey-deploy-status>` block/);
      } else {
        assert.equal(state?.deploy?.status, 'error');
        assert.match(state?.lastError ?? '', /without a status report/);
      }
    }
    assert.equal(turns, 3);

    // Restarting 深化落实 tracks again; stopping it leaves the PR merged.
    const restarted = await prAutoDriveService.startDrive(
      { userId, sessionId: PARENT_ID, prUrl: target.url, config: { trackDeployment: true } },
      deps,
    );
    assert.equal(restarted.deploy?.status, 'tracking');
    assert.equal(restarted.workerSessionId, started.workerSessionId, 'the worker conversation carries on');
    const [stopped] = await prAutoDriveService.stopDrive(PARENT_ID, target.url, deps);
    assert.equal(stopped?.status, 'merged');
    assert.equal(stopped?.deploy?.status, 'stopped');
    assert.equal(prAutoDrivesDb.listActive().length, 0);
  });
});

/** A promise a test settles itself, to act while a pass waits for it. */
function gate<T>() {
  let open!: (value: T) => void;
  const passed = new Promise<T>((resolve) => { open = resolve; });
  return { open, passed };
}

test('a stop that comes in while the PR is being read stands: no merge, no worker turn, no status written back', async () => {
  const clean = { checks: [{ name: 'unit', state: 'passed' as const, isBlocking: true }], canMergeNow: true };
  for (const [name, found, status] of [
    ['failing checks', {}, 'stopped'],
    ['ready to merge', clean, 'stopped'],
    ['merged meanwhile', { prState: 'merged' as const, checks: [], mergeCommitSha: 'f00' }, 'merged'],
  ] as const) {
    await withIsolatedDatabase(async (userId, directory) => {
      sessionsDb.createAppSession(PARENT_ID, 'claude', directory, 'Retry work');
      const target = parsePullRequestTargetUrl('https://github.com/acme/service/pull/50')!;
      let turns = 0;
      let merges = 0;
      let reading = gate<PrInspectionSnapshot>();
      const deps = {
        runtime: makeRuntime(),
        inspectPr: () => reading.passed,
        triggerAutoMerge: async () => { merges += 1; return { enabled: true, merged: true, detail: 'merged' }; },
        runTurn: async () => { turns += 1; return { started: true as const, error: null }; },
        settleWhenTurnEnds: false,
        now: () => Date.parse('2026-12-10T08:00:00.000Z'),
      };
      reading.open(openSnapshot(target, { checks: [{ name: 'unit', state: 'pending', isBlocking: true }] }));
      const started = await prAutoDriveService.startDrive(
        { userId, sessionId: PARENT_ID, prUrl: target.url, config: { trackDeployment: true, requestReview: false } }, deps,
      );
      assert.equal(started.status, 'watching', name);

      reading = gate<PrInspectionSnapshot>();
      const pass = pollSinglePrAutoDrive(started.id, deps);
      const [stopped] = await prAutoDriveService.stopDrive(PARENT_ID, target.url, deps);
      assert.equal(stopped?.status, 'stopped', name);
      reading.open(openSnapshot(target, { headSha: 'sha-2', ...found, checks: [...(found.checks ?? openSnapshot(target).checks)] }));
      await pass;
      const row = prAutoDrivesDb.getById(started.id);
      assert.equal(row?.status, status, name);
      assert.equal(row?.deploy_status, null, `${name}: its rollout is not followed`);
      assert.deepEqual([turns, merges], [0, 0], name);
      assert.equal(prAutoDrivesDb.listActive().length, 0, name);
    });
  }
});

test('a rollout can be stopped at any point: while its check is read, waiting for the user, or stuck', async () => {
  await withIsolatedDatabase(async (userId, directory) => {
    sessionsDb.createAppSession(PARENT_ID, 'claude', directory, 'Retry work');
    const target = parsePullRequestTargetUrl('https://github.com/acme/service/pull/51')!;
    let nowMs = Date.parse('2026-12-10T08:00:00.000Z');
    let reply: () => Promise<{ text: string; at: string }> = async () => ({ text: '', at: '' });
    const deps = {
      runtime: makeRuntime(),
      inspectPr: async () => openSnapshot(target, { prState: 'merged', checks: [], mergeCommitSha: 'f00' }),
      runTurn: async () => ({ started: true as const, error: null }),
      readReply: () => reply(),
      settleWhenTurnEnds: false,
      now: () => nowMs,
    };
    const start = () => prAutoDriveService.startDrive(
      { userId, sessionId: PARENT_ID, prUrl: target.url, config: { trackDeployment: true } }, deps,
    );
    const { id } = await start();
    const reading = gate<{ text: string; at: string }>();
    reply = () => reading.passed;
    nowMs += 60_000;
    const pass = pollSinglePrAutoDrive(id, deps);
    await prAutoDriveService.stopDrive(PARENT_ID, target.url, deps);
    reading.open({ text: deployBlock({ state: 'tracking', summary: 'TIP done', stages: [{ name: 'TIP', state: 'succeeded' }] }), at: new Date(nowMs).toISOString() });
    await pass;
    assert.equal(prAutoDrivesDb.getById(id)?.deploy_status, 'stopped');
    assert.match(prAutoDrivesDb.getById(id)?.deploy_report_json ?? '', /TIP done/, 'what the check found is kept');
    assert.equal(prAutoDrivesDb.listActive().length, 0);

    for (const state of ['needs_human', 'failed'] as const) {
      await start();
      nowMs += 60_000;
      reply = async () => ({ text: deployBlock({ state, summary: 'Prod waits', stages: [] }), at: new Date(nowMs).toISOString() });
      assert.equal((await pollSinglePrAutoDrive(id, deps))?.deploy?.status, state);
      const [stopped] = await prAutoDriveService.stopDrive(PARENT_ID, target.url, deps);
      assert.deepEqual([stopped?.status, stopped?.deploy?.status, stopped?.deploy?.nextCheckAt], ['merged', 'stopped', null], state);
    }
  });
});

test('the user can mark a rollout done whatever it is at: it is followed no more, its rings stay as last seen, and a restart takes it back', async () => {
  await withIsolatedDatabase(async (userId, directory) => {
    sessionsDb.createAppSession(PARENT_ID, 'claude', directory, 'Retry work');
    const target = parsePullRequestTargetUrl('https://github.com/acme/service/pull/53')!;
    let nowMs = Date.parse('2026-12-10T08:00:00.000Z');
    let reply: () => Promise<{ text: string; at: string }> = async () => ({ text: '', at: '' });
    const busy = new Set<string>();
    const aborted: string[] = [];
    const deps = {
      runtime: {
        hasRuntime: () => true,
        hasBackgroundWork: (sessionId: string) => busy.has(sessionId),
        run: async () => undefined,
        abort: async (_provider: string, sessionId: string) => { aborted.push(sessionId); busy.delete(sessionId); return false; },
      } as never,
      inspectPr: async () => openSnapshot(target, { prState: 'merged', checks: [], mergeCommitSha: 'f00' }),
      runTurn: async () => ({ started: true as const, error: null }),
      readReply: () => reply(),
      settleWhenTurnEnds: false,
      now: () => nowMs,
    };
    const start = () => prAutoDriveService.startDrive(
      { userId, sessionId: PARENT_ID, prUrl: target.url, config: { trackDeployment: true } }, deps,
    );
    const stages = [{ name: 'Canary', state: 'succeeded', e2e: 'passed' }, { name: 'South India', state: 'failed', detail: 'helm hook' }];
    const report = (state: string) => async () => ({ text: deployBlock({ state, summary: 'All but South India', stages }), at: new Date(nowMs).toISOString() });

    // Waiting for the user: marked done as it is.
    const { id, workerSessionId } = await start();
    nowMs += 60_000;
    reply = report('needs_human');
    assert.equal((await pollSinglePrAutoDrive(id, deps))?.deploy?.status, 'needs_human');
    const done = await prAutoDriveService.markRolloutDone(PARENT_ID, `${target.url}/files`, deps);
    assert.deepEqual([done.status, done.deploy?.status, done.deploy?.markedDoneAt, done.lastError], ['merged', 'succeeded', new Date(nowMs).toISOString(), null]);
    assert.deepEqual(done.deploy?.report?.stages.map((stage) => stage.state), ['succeeded', 'failed'], 'no ring is called done that was not');
    assert.equal(toDriveProgress(done).deploy?.markedDoneAt, new Date(nowMs).toISOString());
    assert.equal(prAutoDrivesDb.listActive().length, 0);
    // Again keeps the first time.
    nowMs += 60_000;
    assert.equal((await prAutoDriveService.markRolloutDone(PARENT_ID, target.url, deps)).deploy?.markedDoneAt, done.deploy?.markedDoneAt);

    // Starting over follows it again, and one that goes through by itself is not called marked.
    assert.equal((await start()).deploy?.status, 'tracking');
    nowMs += 60_000;
    reply = report('succeeded');
    const through = await pollSinglePrAutoDrive(id, deps);
    assert.deepEqual([through?.deploy?.status, through?.deploy?.markedDoneAt], ['succeeded', undefined]);

    // While a check runs, or its reply is read: the mark stands, and the check's background work ends.
    await start();
    busy.add(workerSessionId!);
    aborted.length = 0;
    await prAutoDriveService.markRolloutDone(PARENT_ID, target.url, deps);
    assert.deepEqual(aborted, [workerSessionId]);
    await start();
    const reading = gate<{ text: string; at: string }>();
    reply = () => reading.passed;
    nowMs += 60_000;
    const pass = pollSinglePrAutoDrive(id, deps);
    await prAutoDriveService.markRolloutDone(PARENT_ID, target.url, deps);
    reading.open(await report('failed')());
    await pass;
    assert.equal(prAutoDrivesDb.getById(id)?.deploy_status, 'succeeded');
    assert.ok(prAutoDrivesDb.getById(id)?.deploy_marked_done_at);

    await assert.rejects(prAutoDriveService.markRolloutDone(PARENT_ID, 'https://github.com/acme/service/pull/99', deps), /does not drive/);
    const open = parsePullRequestTargetUrl('https://github.com/acme/service/pull/54')!;
    await prAutoDriveService.startDrive({ userId, sessionId: PARENT_ID, prUrl: open.url }, { ...deps, inspectPr: async () => openSnapshot(open) });
    await assert.rejects(prAutoDriveService.markRolloutDone(PARENT_ID, open.url, deps), /not being followed/);
  });
});

test('stopping a drive ends the background work its worker holds, but not what the user started there', async () => {
  await withIsolatedDatabase(async (userId, directory) => {
    sessionsDb.createAppSession(PARENT_ID, 'claude', directory, 'Retry work');
    const target = parsePullRequestTargetUrl('https://github.com/acme/service/pull/52')!;
    const nowMs = Date.parse('2026-12-10T08:00:00.000Z');
    const busy = new Set<string>();
    const aborted: string[][] = [];
    const deps = {
      runtime: {
        hasRuntime: () => true,
        hasBackgroundWork: (sessionId: string) => busy.has(sessionId),
        run: async () => undefined,
        abort: async (provider: string, sessionId: string) => { aborted.push([provider, sessionId]); busy.delete(sessionId); return false; },
      } as never,
      inspectPr: async () => openSnapshot(target),
      runTurn: async () => ({ started: true as const, error: null }),
      readReply: async () => ({ text: '<codey-pr-status state="pushed">fixed</codey-pr-status>', at: new Date(nowMs).toISOString() }),
      settleWhenTurnEnds: false,
      now: () => nowMs,
    };
    const started = await prAutoDriveService.startDrive({ userId, sessionId: PARENT_ID, prUrl: target.url }, deps);
    const workerId = started.workerSessionId!;
    // The turn ended with a test run still going in the background: the drive waits for it, for days if need be.
    busy.add(workerId);
    assert.equal((await pollSinglePrAutoDrive(started.id, deps))?.status, 'driving');
    const [stopped] = await prAutoDriveService.stopDrive(PARENT_ID, target.url, deps);
    assert.equal(stopped?.status, 'stopped');
    assert.deepEqual(aborted.splice(0), [['claude', workerId]]);
    assert.equal(busy.size, 0);

    // No turn of the drive is under way there: the user is at work in that session.
    busy.add(workerId);
    await prAutoDriveService.stopDrive(PARENT_ID, target.url, deps);
    assert.deepEqual(aborted, []);
  });
});

test('parseDeployReport reads the last block, normalizes states and drops unsafe links', () => {
  const at = '2026-12-10T09:00:00.000Z';
  assert.equal(parseDeployReport('no block here', at), null);
  assert.equal(parseDeployReport('<codey-deploy-status>{not json}</codey-deploy-status>', at), null);

  const text = [
    '<codey-deploy-status>{"state":"tracking","stages":[{"name":"Old","state":"pending"}]}</codey-deploy-status>',
    'later…',
    '<codey-deploy-status>',
    '```json',
    '{"state":"needs_human","summary":"Prod waits for approval by the release owner","nextCheckMinutes":"soon",',
    ' "stages":[{"name":"TIP","state":"done","e2e":"pass"},{"name":"Prod","state":"waiting approval","url":"ftp://x"},{"state":"failed"}]}',
    '```',
    '</codey-deploy-status>',
  ].join('\n');
  const report = parseDeployReport(text, at);
  assert.deepEqual(report, {
    state: 'needs_human',
    summary: 'Prod waits for approval by the release owner',
    stages: [
      { name: 'TIP', state: 'succeeded', e2e: 'passed' },
      { name: 'Prod', state: 'blocked' },
    ],
    reportedAt: at,
  });
});

test('parsePrWorkerStatus takes the last status line', () => {
  assert.equal(parsePrWorkerStatus('nothing'), null);
  assert.deepEqual(
    parsePrWorkerStatus('<codey-pr-status state="waiting">ci</codey-pr-status> then <codey-pr-status state=pushed> fixed lint </codey-pr-status>'),
    { state: 'pushed', summary: 'fixed lint' },
  );
  assert.equal(parsePrWorkerStatus('<codey-pr-status state="merged">x</codey-pr-status>'), null);
});

test('readWorkerReply joins the assistant text after the last prompt', async () => {
  const message = (role: 'user' | 'assistant', content: string, timestamp: string) => ({
    id: `${role}-${timestamp}`, kind: 'text', role, content, timestamp, provider: 'codex', sessionId: 'w',
  }) as unknown as NormalizedMessage;
  const reply = await readWorkerReply('w', async () => ({
    messages: [
      message('user', 'check 1', '2026-12-10T08:00:00.000Z'),
      message('assistant', 'old report', '2026-12-10T08:01:00.000Z'),
      message('user', 'check 2', '2026-12-10T09:00:00.000Z'),
      message('assistant', 'part one', '2026-12-10T09:01:00.000Z'),
      message('assistant', 'part two', '2026-12-10T09:02:00.000Z'),
    ],
  }));
  assert.deepEqual(reply, { text: 'part one\n\npart two', at: '2026-12-10T09:02:00.000Z' });
});

test('existing pr_auto_drives tables gain the worker and deployment columns', async () => {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'pr-auto-drive-migrate-'));
  const file = path.join(tempDirectory, 'auth.db');
  const legacy = new Database(file);
  legacy.exec(`CREATE TABLE pr_auto_drives (
    id TEXT PRIMARY KEY NOT NULL, user_id INTEGER NOT NULL, session_id TEXT NOT NULL, pr_url TEXT NOT NULL,
    platform TEXT NOT NULL, pr_number INTEGER NOT NULL, repository TEXT, title TEXT,
    status TEXT NOT NULL DEFAULT 'watching', config_json TEXT NOT NULL DEFAULT '{}', wakeups INTEGER NOT NULL DEFAULT 0,
    max_wakeups INTEGER NOT NULL DEFAULT 10, last_head_sha TEXT, last_fingerprint TEXT, last_checked_at DATETIME,
    last_wakeup_at DATETIME, last_summary_json TEXT, last_error TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(session_id, pr_url))`);
  legacy.close();

  closeConnection();
  process.env.DATABASE_PATH = file;
  try {
    await initializeDatabase();
    closeConnection();
    const db = new Database(file, { readonly: true });
    const columns = (db.prepare('PRAGMA table_info(pr_auto_drives)').all() as Array<{ name: string }>).map((c) => c.name);
    db.close();
    for (const column of ['worker_session_id', 'worker_turn', 'merge_commit_sha', 'deploy_status', 'deploy_report_json', 'deploy_next_check_at', 'deploy_marked_done_at']) {
      assert.ok(columns.includes(column), column);
    }
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

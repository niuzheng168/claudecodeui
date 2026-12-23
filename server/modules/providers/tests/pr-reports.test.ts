import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express from 'express';

import {
  appConfigDb,
  closeConnection,
  getConnection,
  initializeDatabase,
  prRegistryDb,
  prReportOutboxDb,
  sessionsDb,
} from '@/modules/database/index.js';
import { createPrRegistryRoutes } from '@/modules/providers/pr-registry.routes.js';
import { prRegistryService, readReportedSessions } from '@/modules/providers/services/pr-registry.service.js';
import { buildReportEntry, PrReporter, reportEntryHash } from '@/modules/providers/services/pr-reporter.service.js';
import type { PrReport } from '@/modules/providers/services/pr-reporter.service.js';
import type { PullRequestLiveStatus, SessionPullRequest, SessionPullRequestsLookup } from '@/shared/index.js';

const OWNER = 'acct-1';
const SOURCE = 'n-0123456789abcdef01234567';
const MAIN = 'n-fedcba9876543210fedcba98';
const GITHUB_URL = 'https://github.com/acme/codey/pull/12';
const ADO_URL = 'https://dev.azure.com/fabrikam/Harbor/_git/harbor/pullrequest/2500423';

async function withIsolatedDatabase(runTest: (directory: string) => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'pr-reports-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await writeFile(process.env.DATABASE_PATH, '');
  await initializeDatabase();
  try {
    await runTest(tempDirectory);
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabasePath;
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

function status(state: PullRequestLiveStatus['state'], checkedAt: string, ciPassed = 2): PullRequestLiveStatus {
  return {
    state,
    isDraft: false,
    hasConflicts: false,
    ciPending: 0,
    ciFailed: 0,
    ciPassed,
    unresolvedComments: 0,
    approvalSatisfied: state === 'merged',
    autoMergeEnabled: false,
    checkedAt,
  };
}

function lookupOf(prs: Record<string, SessionPullRequest[]>) {
  const calls: string[][] = [];
  const lookup = async (ids: string[]): Promise<SessionPullRequestsLookup[]> => {
    calls.push(ids);
    return ids.map((sessionId) => ({
      sessionId,
      found: true,
      pullRequests: prs[sessionId] ?? [],
      drives: [],
    }));
  };
  return { calls, lookup };
}

/** A Portal that relays every report to this node's registry, as the main node. */
function relayingPortal(mainNodeId = () => MAIN) {
  const reports: PrReport[] = [];
  const send = async (report: PrReport) => {
    reports.push(report);
    prRegistryService.store(OWNER, SOURCE, report.sessions, { complete: report.complete, reset: report.reset });
    return { mainNodeId: mainNodeId() };
  };
  return { reports, send };
}

test('reportEntryHash names what an entry lists, not when its statuses were checked', () => {
  const pr = { url: GITHUB_URL, platform: 'github' as const, number: 12, status: status('open', '2026-12-15T01:00:00.000Z') };
  const entry = buildReportEntry('s1', { sessionId: 's1', found: true, pullRequests: [pr], drives: [] }, {
    project_path: '/repo',
    created_at: '2026-12-15 01:02:03',
  });
  assert.equal(entry.createdAt, '2026-12-15T01:02:03.000Z');
  assert.equal(entry.projectPath, '/repo');
  const rechecked = { ...entry, pullRequests: [{ ...pr, status: status('open', '2026-12-15T02:00:00.000Z') }] };
  assert.equal(reportEntryHash(rechecked), reportEntryHash(entry));
  const changed = { ...entry, pullRequests: [{ ...pr, status: status('open', '2026-12-15T02:00:00.000Z', 3) }] };
  assert.notEqual(reportEntryHash(changed), reportEntryHash(entry));
  assert.equal(reportEntryHash({ ...entry, pullRequests: [] }), null);
  assert.equal(buildReportEntry('gone', undefined, null).pullRequests.length, 0);

  // A list too long for one report loses its statuses, then its last PRs.
  const many = Array.from({ length: 400 }, (_, index) => ({
    url: `https://github.com/acme/codey/pull/${index + 1}`,
    platform: 'github' as const,
    number: index + 1,
    title: 'x'.repeat(200),
    status: status('open', '2026-12-15T01:00:00.000Z'),
  }));
  const trimmed = buildReportEntry('big', { sessionId: 'big', found: true, pullRequests: many, drives: [] }, null);
  assert.ok(Buffer.byteLength(JSON.stringify(trimmed)) <= 40 * 1024);
  assert.ok(trimmed.pullRequests.length > 50);
  assert.ok(trimmed.pullRequests.every((pr) => pr.status === undefined));
});

test('a node reports sessions with PRs once they are quiet, then says it is complete', async () => {
  await withIsolatedDatabase(async (directory) => {
    sessionsDb.createAppSession('with-pr', 'claude', directory, 'Has a PR');
    sessionsDb.createAppSession('no-pr', 'codex', directory, 'No PR');
    let now = Date.parse('2026-12-15T08:00:00Z');
    const prs: Record<string, SessionPullRequest[]> = {
      'with-pr': [{ url: GITHUB_URL, platform: 'github', number: 12, title: 'Fix', status: status('open', '2026-12-15T07:00:00.000Z') }],
    };
    const { calls, lookup } = lookupOf(prs);
    const portal = relayingPortal();
    const reporter = new PrReporter({ send: portal.send, lookup, now: () => now });

    // Seen for the first time: both wait for a quiet minute.
    await reporter.tick();
    assert.equal(calls.length, 0);
    assert.equal(portal.reports.length, 0);

    now += 61_000;
    await reporter.tick();
    assert.deepEqual(calls.map((ids) => [...ids].sort()), [['no-pr', 'with-pr']]);
    // Only the session with PRs goes out; the first report asks the main node to start over.
    assert.equal(portal.reports.length, 2);
    assert.deepEqual(portal.reports[0]!.sessions.map((session) => session.sessionId), ['with-pr']);
    assert.equal(portal.reports[0]!.reset, true);
    assert.deepEqual(portal.reports[1], { sessions: [], complete: true, reset: false });
    assert.equal(appConfigDb.get('pr_reports_main_node'), MAIN);

    const sources = prRegistryDb.getSources(OWNER);
    assert.equal(sources.length, 1);
    assert.equal(sources[0]!.node_id, SOURCE);
    assert.ok(sources[0]!.complete_at);

    // Nothing changed: nothing is read or sent.
    now += 61_000;
    await reporter.tick();
    assert.equal(calls.length, 1);
    assert.equal(portal.reports.length, 2);

    // A link made by hand is reported on the next tick; an unchanged list is not sent again.
    prReportOutboxDb.markDirty(['with-pr'], now, true);
    await reporter.tick();
    assert.equal(calls.length, 2);
    assert.equal(portal.reports.length, 2);

    // The session's PR list changed after activity: it is sent once it has been quiet.
    prs['with-pr'] = [...prs['with-pr']!, { url: ADO_URL, platform: 'ado', number: 2500423, source: 'linked' }];
    getConnection().prepare("UPDATE sessions SET updated_at = '2026-12-15 09:00:00' WHERE session_id = 'with-pr'").run();
    now += 61_000;
    await reporter.tick();
    assert.equal(portal.reports.length, 2, 'still busy');
    now += 61_000;
    await reporter.tick();
    assert.equal(portal.reports.length, 3);
    assert.equal(portal.reports[2]!.reset, false);
    assert.deepEqual(portal.reports[2]!.sessions[0]!.pullRequests.map((pr) => pr.number), [12, 2500423]);

    // A deleted session is sent empty, so the main node forgets it.
    getConnection().prepare("DELETE FROM sessions WHERE session_id = 'with-pr'").run();
    now += 61_000;
    await reporter.tick();
    now += 61_000;
    await reporter.tick();
    assert.equal(portal.reports.length, 4);
    assert.deepEqual(portal.reports[3]!.sessions, [{ sessionId: 'with-pr', projectPath: null, pullRequests: [], drives: [] }]);
    assert.deepEqual(prRegistryDb.getSessions(OWNER, [{ nodeId: SOURCE, sessionId: 'with-pr' }]), []);
    const left = getConnection().prepare("SELECT COUNT(*) AS n FROM pr_report_outbox WHERE session_id = 'with-pr'").get() as { n: number };
    assert.equal(left.n, 0);
  });
});

test('a new main node gets everything again, starting over', async () => {
  await withIsolatedDatabase(async (directory) => {
    sessionsDb.createAppSession('with-pr', 'claude', directory, 'Has a PR');
    let now = Date.parse('2026-12-15T08:00:00Z');
    const { lookup } = lookupOf({ 'with-pr': [{ url: GITHUB_URL, platform: 'github', number: 12 }] });
    let main = MAIN;
    const portal = relayingPortal(() => main);
    const reporter = new PrReporter({ send: portal.send, lookup, now: () => now });
    await reporter.tick();
    now += 61_000;
    await reporter.tick();
    assert.equal(portal.reports.length, 2);

    // The account's main node changed; the hourly empty report learns of it.
    main = 'n-111111111111111111111111';
    now += 30 * 60_000;
    await reporter.tick();
    assert.equal(portal.reports.length, 2);
    now += 31 * 60_000;
    await reporter.tick();
    assert.deepEqual(portal.reports[2], { sessions: [], complete: false, reset: false });
    assert.equal(appConfigDb.get('pr_reports_main_node'), '');
    // Then everything with PRs goes there again, the first report asking it to start over.
    await reporter.tick();
    const resent = portal.reports.slice(3);
    assert.equal(resent[0]!.reset, true);
    assert.deepEqual(resent[0]!.sessions.map((session) => session.sessionId), ['with-pr']);
    assert.equal(appConfigDb.get('pr_reports_main_node'), main);
    assert.equal(resent.at(-1)!.complete, true);
  });
});

test('lists reported before PRs were read differently are read again, and sent where they now differ', async () => {
  await withIsolatedDatabase(async (directory) => {
    sessionsDb.createAppSession('fixed', 'claude', directory, 'Wrong link before');
    sessionsDb.createAppSession('same', 'claude', directory, 'Unchanged');
    let now = Date.parse('2026-12-16T08:00:00Z');
    const prs: Record<string, SessionPullRequest[]> = {
      fixed: [{ url: 'https://dev.azure.com/fabrikam/%2Ftmp%2Fpr/_git/harbor/pullrequest/2500423', platform: 'ado', number: 2500423 }],
      same: [{ url: GITHUB_URL, platform: 'github', number: 12 }],
    };
    const { calls, lookup } = lookupOf(prs);
    const portal = relayingPortal();
    const reporter = new PrReporter({ send: portal.send, lookup, now: () => now });
    await reporter.tick();
    now += 61_000;
    await reporter.tick();
    assert.equal(portal.reports.length, 2);
    assert.equal(calls.length, 1);

    // Upgraded from code that read the transcripts differently.
    appConfigDb.set('pr_reports_index_version', 'v1');
    prs.fixed = [{ url: ADO_URL, platform: 'ado', number: 2500423 }];
    now += 61_000;
    await reporter.tick();
    assert.equal(calls.length, 1, 'waits for a quiet minute');
    now += 61_000;
    await reporter.tick();
    assert.deepEqual([...calls[1]!].sort(), ['fixed', 'same']);
    assert.equal(portal.reports.length, 3);
    assert.deepEqual(portal.reports[2]!.sessions.map((session) => session.sessionId), ['fixed']);
    const [registered] = prRegistryDb.getSessions(OWNER, [{ nodeId: SOURCE, sessionId: 'fixed' }]);
    assert.deepEqual(JSON.parse(registered!.payload_json).pullRequests.map((pr: SessionPullRequest) => pr.url), [ADO_URL]);

    now += 61_000;
    await reporter.tick();
    assert.equal(calls.length, 2);
  });
});

test('the reporter waits when the Portal has no main node or cannot reach it', async () => {
  await withIsolatedDatabase(async (directory) => {
    sessionsDb.createAppSession('with-pr', 'claude', directory, 'Has a PR');
    let now = Date.parse('2026-12-15T08:00:00Z');
    const { lookup } = lookupOf({ 'with-pr': [{ url: GITHUB_URL, platform: 'github', number: 12 }] });
    const sent: PrReport[] = [];
    let failure: { status?: number } | null = Object.assign(new Error('no main node'), { status: 409 });
    const reporter = new PrReporter({
      send: async (report) => {
        sent.push(report);
        if (failure) throw failure;
        return { mainNodeId: MAIN };
      },
      lookup,
      now: () => now,
    });
    await reporter.tick();
    now += 61_000;
    await reporter.tick();
    assert.equal(sent.length, 1);
    now += 10 * 60_000;
    await reporter.tick();
    assert.equal(sent.length, 1, 'paused for a quarter of an hour');
    now += 6 * 60_000;
    failure = Object.assign(new Error('main node offline'), { status: 503 });
    await reporter.tick();
    assert.equal(sent.length, 2);
    now += 10_000;
    await reporter.tick();
    assert.equal(sent.length, 2, 'backs off');
    now += 10_000;
    failure = null;
    await reporter.tick();
    assert.equal(sent.length, 4);
    assert.equal(sent.at(-1)!.complete, true);
  });
});

test('the registry answers with the freshest status it knows or can check, for a bounded number of PRs', async () => {
  await withIsolatedDatabase(async () => {
    prRegistryService.store(OWNER, SOURCE, [
      {
        sessionId: 's1',
        projectPath: '/repo',
        pullRequests: [
          { url: GITHUB_URL, platform: 'github', number: 12, title: 'From the transcript', status: status('open', '2026-12-15T07:00:00.000Z') },
          { url: ADO_URL, platform: 'ado', number: 2500423, source: 'linked', status: status('merged', '2026-12-15T06:00:00.000Z') },
        ],
        drives: [{ prUrl: GITHUB_URL, status: 'watching', workerSessionId: 'worker-1' }],
      },
      { sessionId: 's2', projectPath: '/repo', pullRequests: [], drives: [] },
    ], { complete: true, reset: false });

    const inspected: string[] = [];
    const result = await prRegistryService.query(OWNER, [
      { nodeId: SOURCE, sessionId: 's1' },
      { nodeId: SOURCE, sessionId: 's2' },
      { nodeId: MAIN, sessionId: 's1' },
    ], {
      includeStatus: true,
      inspectStatus: async (prUrl) => {
        inspected.push(prUrl);
        return { status: status('open', '2026-12-15T08:00:00.000Z', 5), title: 'Fix the thing' };
      },
    });
    // The merged PR's status is final; only the open one is asked about.
    assert.deepEqual(inspected, [GITHUB_URL]);
    assert.equal(result.sessions.length, 1);
    const [session] = result.sessions;
    assert.equal(session!.nodeId, SOURCE);
    assert.equal(session!.pullRequests[0]!.title, 'Fix the thing');
    assert.equal(session!.pullRequests[0]!.status?.ciPassed, 5);
    assert.equal(session!.pullRequests[1]!.status?.state, 'merged');
    assert.equal(session!.pullRequests[1]!.source, 'linked');
    assert.deepEqual(session!.drives, [{ prUrl: GITHUB_URL, status: 'watching', workerSessionId: 'worker-1' }]);
    assert.equal(result.sources.length, 1);
    assert.ok(result.sources[0]!.completeAt);

    // Another owner sees nothing of it.
    assert.deepEqual((await prRegistryService.query('acct-2', [{ nodeId: SOURCE, sessionId: 's1' }])).sessions, []);

    // A source that starts over drops what it reported before and is not complete until it says so.
    prRegistryService.store(OWNER, SOURCE, [], { complete: false, reset: true });
    const after = await prRegistryService.query(OWNER, [{ nodeId: SOURCE, sessionId: 's1' }]);
    assert.deepEqual(after.sessions, []);
    assert.equal(after.sources[0]!.completeAt, null);
  });
});

test('the registry lists PRs of a time window, checks open ones first, and answers before slow checks end', async () => {
  await withIsolatedDatabase(async () => {
    const pr = (number: number, createdAt: string | undefined, state?: PullRequestLiveStatus['state']): SessionPullRequest => ({
      url: `https://github.com/acme/codey/pull/${number}`,
      platform: 'github',
      number,
      ...(createdAt ? { createdAt } : {}),
      ...(state ? { status: status(state, '2026-12-16T00:00:00.000Z') } : {}),
    });
    const progress = {
      wakeups: 2,
      maxWakeups: 10,
      detail: 'Waiting on 1 CI check(s)…',
      reviewRequest: { state: 'sent', at: '2026-12-16T01:00:00.000Z', chatTopic: 'Reviews', messageUrl: 'javascript:alert(1)' },
      deploy: {
        status: 'tracking',
        summary: 'Canary next',
        stages: [{ name: 'TIP', state: 'succeeded', e2e: 'passed', url: 'https://ci.example/1' }, { name: 'Bad', state: 'exploded' }],
        endsAt: '2026-12-22T00:00:00Z',
        nextCheckAt: '2026-12-16T02:00:00.000Z',
        checks: 3,
      },
    };
    prRegistryService.store(OWNER, SOURCE, readReportedSessions([
      {
        sessionId: 's1',
        projectPath: '/repo',
        pullRequests: [
          pr(1, '2026-12-01T00:00:00.000Z', 'open'),
          pr(2, '2026-12-14T00:00:00.000Z', 'merged'),
          pr(3, '2026-12-15T00:00:00.000Z', 'open'),
          pr(4, undefined, 'open'),
          // Linked in another session later: the PR's first date counts.
          { ...pr(1, '2026-12-15T12:00:00.000Z'), source: 'linked' },
        ],
        drives: [{ prUrl: pr(3, undefined).url, status: 'watching', workerSessionId: 'worker-1', progress }],
      },
    ]), { complete: true, reset: false });

    const inspected: string[] = [];
    let release: () => void = () => {};
    const slow = new Promise<void>((resolve) => { release = resolve; });
    const result = await prRegistryService.query(OWNER, [{ nodeId: SOURCE, sessionId: 's1' }], {
      includeStatus: true,
      forceRefresh: true,
      createdAfter: Date.parse('2026-12-10T00:00:00.000Z'),
      statusWaitMs: 50,
      inspectStatus: async (prUrl) => {
        inspected.push(prUrl);
        if (prUrl.endsWith('/2')) await slow;
        return { status: status('open', '2026-12-16T03:00:00.000Z', 7) };
      },
    });
    release();
    // PR 1 was first created before the window, PR 4 has no date; the open PR 3 is asked about first.
    assert.deepEqual(result.sessions[0]!.pullRequests.map((entry) => entry.number), [2, 3]);
    assert.deepEqual(inspected.map((url) => url.split('/').pop()), ['3', '2']);
    // The merged PR's check did not finish in time: it keeps what was reported.
    assert.equal(result.sessions[0]!.pullRequests[0]!.status?.state, 'merged');
    assert.equal(result.sessions[0]!.pullRequests[1]!.status?.ciPassed, 7);

    // Drive progress is kept, without links that are not http(s) or stages it does not know.
    const [drive] = result.sessions[0]!.drives;
    assert.equal(drive!.progress?.wakeups, 2);
    assert.equal(drive!.progress?.reviewRequest?.messageUrl, undefined);
    assert.deepEqual(drive!.progress?.deploy?.stages, [{ name: 'TIP', state: 'succeeded', e2e: 'passed', url: 'https://ci.example/1' }]);
    assert.equal(drive!.progress?.deploy?.endsAt, '2026-12-22T00:00:00.000Z');

    // No window: every PR, undated ones too.
    const all = await prRegistryService.query(OWNER, [{ nodeId: SOURCE, sessionId: 's1' }]);
    assert.equal(all.sessions[0]!.pullRequests.length, 5);
  });
});

test('a report too long for one entry loses its stage notes, then its drives\' progress, before any PR', () => {
  const drives = Array.from({ length: 40 }, (_, index) => ({
    prUrl: `https://github.com/acme/codey/pull/${index + 1}`,
    status: 'watching' as const,
    workerSessionId: null,
    progress: {
      wakeups: 1,
      maxWakeups: 10,
      deploy: {
        status: 'tracking' as const,
        stages: Array.from({ length: 4 }, (__, stage) => ({ name: `Ring ${stage}`, state: 'pending' as const, detail: 'x'.repeat(280) })),
        nextCheckAt: null,
        checks: 1,
      },
    },
  }));
  const pullRequests = [{ url: GITHUB_URL, platform: 'github' as const, number: 12 }];
  const entry = buildReportEntry('s1', { sessionId: 's1', found: true, pullRequests, drives }, null);
  assert.ok(Buffer.byteLength(JSON.stringify(entry)) <= 40 * 1024);
  assert.equal(entry.pullRequests.length, 1);
  assert.equal(entry.drives[0]!.progress?.deploy?.stages[0]!.detail, undefined);
  assert.equal(entry.drives[0]!.progress?.deploy?.stages.length, 4);
});

async function withRoutes(owner: string | null, runTest: (baseUrl: string) => Promise<void>): Promise<void> {
  const app = express();
  app.use(express.json());
  app.use('/api/codey/pull-requests', createPrRegistryRoutes(prRegistryService, () => owner !== null));
  app.use((error: { statusCode?: number; message?: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(error.statusCode ?? 500).json({ error: { message: error.message } });
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    await runTest(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/codey/pull-requests`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('registry routes take reports and queries from the owner only, and check what they get', async () => {
  await withIsolatedDatabase(async () => {
    await withRoutes(null, async (base) => {
      assert.equal((await fetch(`${base}/info`)).status, 403);
    });
    await withRoutes(OWNER, async (base) => {
      const put = (body: unknown) => fetch(`${base}/sessions`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal((await put({ sourceNodeId: '../x', sessions: [] })).status, 400);
      assert.equal((await put({ sourceNodeId: SOURCE, sessions: [{ sessionId: '' }] })).status, 400);
      const stored = await put({
        sourceNodeId: SOURCE,
        complete: true,
        sessions: [{
          sessionId: 's1',
          projectPath: '/repo',
          pullRequests: [
            { url: GITHUB_URL, platform: 'github', number: 12, extra: 'dropped' },
            { url: 'javascript:alert(1)', platform: 'github', number: 1 },
          ],
          drives: [{ prUrl: GITHUB_URL, status: 'bogus' }],
        }],
      });
      assert.equal(stored.status, 200);
      const queried = await fetch(`${base}/query`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessions: [{ nodeId: SOURCE, sessionId: 's1' }, { nodeId: 7, sessionId: 's1' }] }),
      });
      const body = await queried.json() as { sessions: Array<{ pullRequests: unknown[]; drives: unknown[] }> };
      assert.equal(body.sessions.length, 1);
      assert.deepEqual(body.sessions[0]!.pullRequests, [{ url: GITHUB_URL, platform: 'github', number: 12 }]);
      assert.deepEqual(body.sessions[0]!.drives, []);
    });
  });
});

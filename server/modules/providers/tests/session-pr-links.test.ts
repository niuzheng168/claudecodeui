import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  closeConnection,
  initializeDatabase,
  sessionPrIndexDb,
  sessionPrLinksDb,
  sessionsDb,
  userDb,
} from '@/modules/database/index.js';
import {
  enrichPullRequestsWithStatus,
  mergeLinkedPullRequests,
  sessionPullRequestsService,
} from '@/modules/providers/services/session-pull-requests.service.js';
import type { PullRequestLiveStatus } from '@/shared/index.js';

const SESSION_ID = 'pr-links-session';
const ADO_URL = 'https://dev.azure.com/fabrikam/Harbor/_git/harbor/pullrequest/2500423';
const GITHUB_URL = 'https://github.com/acme/codey/pull/12';

async function withIsolatedDatabase(runTest: (userId: number, directory: string) => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'pr-links-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await writeFile(process.env.DATABASE_PATH, '');
  await initializeDatabase();
  try {
    const user = userDb.createUser('linker', 'hash');
    sessionsDb.createAppSession(SESSION_ID, 'claude', tempDirectory, 'Links session');
    await runTest(Number(user.id), tempDirectory);
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabasePath;
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

function status(state: PullRequestLiveStatus['state'], checkedAt: string): PullRequestLiveStatus {
  return {
    state,
    isDraft: false,
    hasConflicts: false,
    ciPending: 0,
    ciFailed: 0,
    ciPassed: 2,
    unresolvedComments: 0,
    approvalSatisfied: state === 'merged',
    autoMergeEnabled: false,
    checkedAt,
  };
}

test('mergeLinkedPullRequests appends hand-made links the transcript did not show', () => {
  const merged = mergeLinkedPullRequests(
    [{ url: GITHUB_URL, platform: 'github', number: 12, createdAt: '2026-12-15T01:00:00.000Z' }],
    [
      { session_id: SESSION_ID, pr_url: ADO_URL, platform: 'ado', pr_number: 2500423, repository: 'Harbor/harbor', title: 'MCP tools', user_id: 1, created_at: '2026-12-15 02:00:00' },
      { session_id: SESSION_ID, pr_url: GITHUB_URL.toUpperCase().replace('HTTPS', 'https'), platform: 'github', pr_number: 12, repository: null, title: null, user_id: 1, created_at: '2026-12-15 03:00:00' },
    ],
  );
  assert.deepEqual(merged, [
    { url: GITHUB_URL, platform: 'github', number: 12, createdAt: '2026-12-15T01:00:00.000Z' },
    {
      url: ADO_URL,
      platform: 'ado',
      number: 2500423,
      title: 'MCP tools',
      repository: 'Harbor/harbor',
      createdAt: '2026-12-15T02:00:00Z',
      source: 'linked',
    },
  ]);
});

test('linkPullRequests links valid PR URLs with their titles and reports the rest', async () => {
  await withIsolatedDatabase(async (userId) => {
    const inspected: string[] = [];
    const result = await sessionPullRequestsService.linkPullRequests(
      SESSION_ID,
      [
        'https://fabrikam.visualstudio.com/Harbor/_git/harbor/pullrequest/2500423?_a=files',
        `${GITHUB_URL}/files`,
        'not a link',
        GITHUB_URL,
      ],
      userId,
      {
        inspectStatus: async (url) => {
          inspected.push(url);
          if (url.includes('github')) throw new Error('gh is not signed in');
          return { title: 'feat(agents): support MCP tools' };
        },
      },
    );
    assert.deepEqual(result, { linked: [ADO_URL, GITHUB_URL], invalid: ['not a link'] });
    assert.deepEqual(inspected.sort(), [ADO_URL, GITHUB_URL]);
    const rows = sessionPrLinksDb.listForSession(SESSION_ID);
    assert.equal(rows.length, 2);
    assert.equal(rows.find((row) => row.pr_url === ADO_URL)?.title, 'feat(agents): support MCP tools');
    assert.equal(rows.find((row) => row.pr_url === ADO_URL)?.repository, 'harbor', 'project and repo share the name');

    await assert.rejects(
      sessionPullRequestsService.linkPullRequests(SESSION_ID, ['nothing here'], userId),
      /Not a GitHub or Azure DevOps pull request link/,
    );
    await assert.rejects(
      sessionPullRequestsService.linkPullRequests('missing-session', [GITHUB_URL], userId),
      /was not found/,
    );

    assert.equal(sessionPullRequestsService.unlinkPullRequest(SESSION_ID, `${GITHUB_URL}/`), true);
    assert.equal(sessionPullRequestsService.unlinkPullRequest(SESSION_ID, GITHUB_URL), false);
    assert.deepEqual(sessionPrLinksDb.listForSession(SESSION_ID).map((row) => row.pr_url), [ADO_URL]);
  });
});

test('lookupSessions lists each session\'s PRs from the index, with stored statuses and drives', async () => {
  await withIsolatedDatabase(async (userId) => {
    sessionPrLinksDb.add(SESSION_ID, [{ prUrl: ADO_URL, platform: 'ado', prNumber: 2500423, repository: 'Harbor/harbor' }], userId);
    // A merged PR's stored status is final: no live check is needed for it.
    sessionPrIndexDb.putState(ADO_URL.toLowerCase(), { title: 'MCP tools', status: status('merged', '2026-12-15T05:00:00.000Z') });

    const sessions = await sessionPullRequestsService.lookupSessions([SESSION_ID, 'missing-session', SESSION_ID], { includeStatus: true });
    assert.equal(sessions.length, 2);
    assert.deepEqual(sessions[1], { sessionId: 'missing-session', found: false, pullRequests: [], drives: [] });
    const [found] = sessions;
    assert.equal(found!.found, true);
    assert.equal(found!.pullRequests.length, 1);
    assert.equal(found!.pullRequests[0]!.source, 'linked');
    assert.equal(found!.pullRequests[0]!.title, 'MCP tools');
    assert.equal(found!.pullRequests[0]!.status?.state, 'merged');
    assert.deepEqual(found!.drives, []);
  });
});

test('enrichPullRequestsWithStatus keeps live statuses in the store and trusts stored final ones', async () => {
  const saved = new Map<string, { title?: string | null; status: PullRequestLiveStatus }>();
  const store = {
    load: (keys: string[]) => new Map(keys.flatMap((key) => {
      const state = saved.get(key);
      return state ? [[key, { title: state.title ?? null, status: state.status }] as const] : [];
    })),
    save: (key: string, state: { title?: string | null; status: PullRequestLiveStatus }) => { saved.set(key, state); },
  };
  const urls = ['https://github.com/acme/codey/pull/301', 'https://github.com/acme/codey/pull/302'];
  const inspected: string[] = [];
  const inspectStatus = async (url: string) => {
    inspected.push(url);
    return { status: status(url.endsWith('301') ? 'merged' : 'open', '2026-12-15T06:00:00.000Z'), title: `PR ${url.slice(-3)}` };
  };
  const prs = urls.map((url, index) => ({ url, platform: 'github' as const, number: 301 + index }));

  const first = await enrichPullRequestsWithStatus(prs, { includeStatus: true, states: store, inspectStatus });
  assert.deepEqual(inspected, urls);
  assert.equal(first[0]!.status?.state, 'merged');
  assert.equal(saved.get(urls[0]!)?.title, 'PR 301');

  // The live cache is per process; after a restart only the store knows.
  inspected.length = 0;
  const { clearPrInspectorCaches } = await import('@/modules/providers/services/pr-inspector.service.js');
  clearPrInspectorCaches();
  const second = await enrichPullRequestsWithStatus(prs, { includeStatus: true, states: store, inspectStatus });
  assert.deepEqual(inspected, [urls[1]], 'the merged PR is not asked about again');
  assert.equal(second[0]!.status?.state, 'merged');
  assert.equal(second[0]!.title, 'PR 301');
});

test('lookupSessions answers within its time budget and indexes slow transcripts for the next request', async () => {
  await withIsolatedDatabase(async (userId) => {
    const slowId = 'pr-links-slow-session';
    sessionsDb.createAppSession(slowId, 'claude', tmpdir(), 'Slow session');
    sessionPrLinksDb.add(slowId, [{ prUrl: GITHUB_URL, platform: 'github', prNumber: 12 }], userId);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const extract = async (sessionId: string) => {
      if (sessionId === slowId) await gate;
      return sessionId === slowId
        ? [{ url: ADO_URL, platform: 'ado' as const, number: 2500423, createdAt: '2026-12-15T01:00:00.000Z' }]
        : [];
    };

    const first = await sessionPullRequestsService.lookupSessions([SESSION_ID, slowId], { budgetMs: 50, extract });
    assert.equal(first[0]!.pending, undefined);
    assert.equal(first[1]!.pending, true);
    assert.deepEqual(first[1]!.pullRequests.map((pr) => [pr.url, pr.source]), [[GITHUB_URL, 'linked']]);

    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = await sessionPullRequestsService.lookupSessions([slowId], {
      budgetMs: 50,
      extract: async () => { throw new Error('read from the index, not again'); },
    });
    assert.equal(second[0]!.pending, undefined);
    assert.deepEqual(second[0]!.pullRequests.map((pr) => [pr.url, pr.source]), [[ADO_URL, undefined], [GITHUB_URL, 'linked']]);
  });
});

test('lookupSessions shows the platform\'s title over the one read from the transcript', async () => {
  await withIsolatedDatabase(async () => {
    const url = 'https://github.com/Azure/azure-rest-api-specs/pull/48995';
    sessionPrIndexDb.putState(url.toLowerCase(), { title: 'Add the 2026-12-01 voice API version', status: status('open', '2026-12-15T05:00:00.000Z') });
    const [found] = await sessionPullRequestsService.lookupSessions([SESSION_ID], {
      extract: async () => [{ url, platform: 'github', number: 48995, title: 'A stale title' }],
    });
    assert.equal(found!.pullRequests[0]!.title, 'Add the 2026-12-01 voice API version');
    assert.equal(found!.pullRequests[0]!.status?.state, 'open');
  });
});

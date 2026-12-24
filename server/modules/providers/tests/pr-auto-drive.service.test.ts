import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, prAutoDrivesDb, sessionsDb, userDb } from '@/modules/database/index.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import {
  buildPrDriveWakeupPrompt,
  clearPrInspectorCaches,
  computeBlockerFingerprint,
  describePullRequest,
  inspectAdoPr,
  inspectGitHubPr,
  inspectPullRequestStatus,
  parsePullRequestTargetUrl,
  triggerPrAutoMerge,
} from '@/modules/providers/services/pr-inspector.service.js';
import type { PrInspectionSnapshot } from '@/modules/providers/services/pr-inspector.service.js';
import {
  closePrAutoDriveMonitor,
  listReportedDrives,
  pollSinglePrAutoDrive,
  prAutoDriveService,
  resolveDriveTurnOptions,
  toDriveProgress,
} from '@/modules/providers/services/pr-auto-drive.service.js';
import type { PrAutoDriveState } from '@/shared/index.js';
import { chatRunRegistry, connectedClients } from '@/modules/websocket/index.js';

const SESSION_ID = 'pr-auto-drive-session';

async function withIsolatedDatabase(runTest: (userId: number) => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'pr-auto-drive-'));

  closeConnection();
  closePrAutoDriveMonitor();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await writeFile(process.env.DATABASE_PATH, '');
  await initializeDatabase();

  try {
    const user = userDb.createUser('driver', 'hash');
    sessionsDb.createAppSession(SESSION_ID, 'claude', tempDirectory, 'PR drive session');
    await runTest(Number(user.id));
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

function makeFakeRuntime(busy = false) {
  return {
    hasRuntime: () => true,
    hasBackgroundWork: () => busy,
    run: async () => undefined,
    abort: async () => true,
  } as never;
}

test('parsePullRequestTargetUrl normalizes GitHub, dev.azure.com, and visualstudio.com PR URLs', () => {
  const gh = parsePullRequestTargetUrl('https://github.com/acme/codey/pull/42/files');
  assert.deepEqual(gh, {
    platform: 'github',
    url: 'https://github.com/acme/codey/pull/42',
    host: 'github.com',
    owner: 'acme',
    repo: 'codey',
    number: 42,
    repository: 'acme/codey',
  });

  const adoVsts = parsePullRequestTargetUrl('https://contoso.visualstudio.com/Platform/_git/orchestrator/pullrequest/901');
  assert.deepEqual(adoVsts, {
    platform: 'ado',
    url: 'https://dev.azure.com/contoso/Platform/_git/orchestrator/pullrequest/901',
    organization: 'contoso',
    project: 'Platform',
    repo: 'orchestrator',
    number: 901,
    repository: 'Platform/orchestrator',
    apiBaseUrl: 'https://dev.azure.com/contoso/Platform',
  });

  assert.equal(parsePullRequestTargetUrl('https://example.com/not-a-pr'), null);
});

test('inspectGitHubPr parses checks, unresolved threads, conflicts, and review decision', async () => {
  const target = parsePullRequestTargetUrl('https://github.com/acme/app/pull/77');
  assert.ok(target && target.platform === 'github');

  const snapshot = await inspectGitHubPr(target, {
    deps: {
      runCli: async () => ({
        stdout: JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                title: 'Add PR auto-drive',
                state: 'OPEN',
                isDraft: false,
                headRefName: 'feat/pr-drive',
                baseRefName: 'main',
                headRefOid: 'abc1234',
                mergeable: 'CONFLICTING',
                mergeStateStatus: 'DIRTY',
                reviewDecision: 'REVIEW_REQUIRED',
                autoMergeRequest: null,
                commits: {
                  nodes: [
                    {
                      commit: {
                        oid: 'abc1234',
                        statusCheckRollup: {
                          contexts: {
                            nodes: [
                              { __typename: 'CheckRun', name: 'unit-tests', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://github.com/acme/app/actions/runs/1' },
                              { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS' },
                              { __typename: 'CheckRun', name: 'e2e', status: 'IN_PROGRESS', conclusion: null },
                            ],
                          },
                        },
                      },
                    },
                  ],
                },
                reviewThreads: {
                  nodes: [
                    {
                      id: 'PRRT_1',
                      isResolved: false,
                      path: 'src/index.ts',
                      line: 42,
                      comments: {
                        nodes: [
                          { id: 'c1', body: 'Please guard against empty input.', updatedAt: '2026-12-02T01:00:00Z', author: { login: 'alice', __typename: 'User' } },
                        ],
                      },
                    },
                    {
                      id: 'PRRT_2',
                      isResolved: true,
                      path: 'src/other.ts',
                      line: 10,
                      comments: {
                        nodes: [
                          { id: 'c2', body: 'Already resolved', updatedAt: '2026-12-02T01:00:00Z', author: { login: 'bob', __typename: 'User' } },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          },
        }),
        stderr: '',
      }),
    },
  });

  assert.equal(snapshot.prState, 'open');
  assert.equal(snapshot.hasConflicts, true);
  assert.equal(snapshot.approvalSatisfied, false);
  assert.equal(snapshot.checks.length, 3);
  assert.equal(snapshot.unresolvedThreads.length, 1);
  assert.equal(snapshot.unresolvedThreads[0]?.id, 'PRRT_1');

  const prompt = buildPrDriveWakeupPrompt(
    snapshot,
    { fixCi: true, addressComments: true, resolveConflicts: true, autoMerge: true },
    1,
    10,
  );
  assert.match(prompt, /Merge Conflicts/);
  assert.match(prompt, /unit-tests/);
  assert.match(prompt, /Thread #PRRT_1/);
});

test('inspectAdoPr filters informational bot threads and interprets blocking policy evaluations', async () => {
  const target = parsePullRequestTargetUrl('https://dev.azure.com/contoso/Platform/_git/orchestrator/pullrequest/30113');
  assert.ok(target && target.platform === 'ado');

  const snapshot = await inspectAdoPr(target, {
    deps: {
      runCli: async () => ({ stdout: 'fake-ado-token\n', stderr: '' }),
      fetchJson: async (url: string) => {
        if (url.includes('/threads?')) {
          return {
            value: [
              {
                id: 100,
                status: 'active',
                comments: [{ id: 1, commentType: 'text', author: { displayName: 'Azure Pipelines Test Service' }, content: 'Diff coverage check succeeded.' }],
              },
              {
                id: 101,
                status: 'fixed',
                comments: [{ id: 1, commentType: 'text', author: { displayName: 'Reviewer' }, content: 'Already fixed.' }],
              },
              {
                id: 102,
                status: 'active',
                threadContext: { filePath: '/src/handler.py', rightFileStart: { line: 88 } },
                comments: [{ id: 1, commentType: 'text', author: { displayName: 'GitHub Copilot' }, content: '<b>Bug:</b> missing timeout check' }],
              },
            ],
          };
        }
        if (url.includes('/policy/evaluations')) {
          return {
            value: [
              { status: 'rejected', configuration: { isEnabled: true, isBlocking: true, type: { displayName: 'Build' }, settings: { displayName: 'Unit gate' } }, context: { buildId: 555 } },
              { status: 'approved', configuration: { isEnabled: true, isBlocking: true, type: { displayName: 'Minimum number of reviewers' }, settings: {} } },
              { status: 'rejected', configuration: { isEnabled: true, isBlocking: false, type: { displayName: 'Build' }, settings: { displayName: 'Optional gate' } } },
            ],
          };
        }
        return {
          pullRequestId: 30113,
          title: 'Export orders',
          status: 'active',
          isDraft: false,
          mergeStatus: 'succeeded',
          autoCompleteSetBy: null,
          sourceRefName: 'refs/heads/feat/export',
          targetRefName: 'refs/heads/main',
          lastMergeSourceCommit: { commitId: 'deadbeef' },
          repository: { id: 'repo-1', project: { id: 'proj-1' } },
          reviewers: [{ displayName: 'Reviewer', vote: 10 }],
        };
      },
    },
  });

  assert.equal(snapshot.prState, 'open');
  assert.equal(snapshot.hasConflicts, false);
  assert.equal(snapshot.approvalSatisfied, true);
  assert.equal(snapshot.unresolvedThreads.length, 1);
  assert.equal(snapshot.unresolvedThreads[0]?.id, '102');
  assert.equal(snapshot.unresolvedThreads[0]?.excerpt, 'Bug: missing timeout check');

  const fp = computeBlockerFingerprint(snapshot, { fixCi: true, addressComments: true, resolveConflicts: true });
  assert.ok(fp);
  assert.match(fp, /Unit gate:555/);
  assert.match(fp, /comments:102:1/);
  assert.doesNotMatch(fp, /Optional gate/);
});

test('describePullRequest lists checks (failed first), open threads and reviewers with links, on both platforms', async () => {
  const github = await describePullRequest('https://github.com/acme/app/pull/77', {
    now: () => Date.parse('2026-12-22T08:00:00Z'),
    deps: {
      runCli: async () => ({
        stdout: JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                title: 'Ship it',
                state: 'OPEN',
                headRefName: 'feat/ship',
                baseRefName: 'main',
                headRefOid: 'abc1234',
                mergeable: 'MERGEABLE',
                mergeStateStatus: 'BLOCKED',
                reviewDecision: 'REVIEW_REQUIRED',
                commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [
                  { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS' },
                  { __typename: 'CheckRun', name: 'e2e', status: 'IN_PROGRESS', conclusion: null },
                  { __typename: 'CheckRun', name: 'unit', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://github.com/acme/app/actions/runs/1' },
                ] } } } }] },
                reviewThreads: { nodes: [{
                  id: 'PRRT_1', isResolved: false, path: 'src/index.ts', line: 42,
                  comments: { nodes: [{ id: 'c1', body: 'Guard this.', url: 'https://github.com/acme/app/pull/77#discussion_r1', author: { login: 'alice', __typename: 'User' } }] },
                }] },
                latestReviews: { nodes: [
                  { state: 'APPROVED', author: { login: 'bob' } },
                  { state: 'CHANGES_REQUESTED', author: { login: 'alice' } },
                ] },
                // Asked again after her review; a team comes back without a login.
                reviewRequests: { nodes: [{ requestedReviewer: { login: 'alice' } }, { requestedReviewer: {} }] },
              },
            },
          },
        }),
        stderr: '',
      }),
    },
  });
  assert.deepEqual(github.checks, [
    { name: 'unit', state: 'failed', isBlocking: true, url: 'https://github.com/acme/app/actions/runs/1' },
    { name: 'e2e', state: 'pending', isBlocking: true },
    { name: 'lint', state: 'passed', isBlocking: true },
  ]);
  assert.deepEqual(github.threads, [
    { id: 'PRRT_1', excerpt: 'Guard this.', filePath: 'src/index.ts', line: 42, author: 'alice', url: 'https://github.com/acme/app/pull/77#discussion_r1' },
  ]);
  assert.deepEqual(github.reviewers, [{ name: 'bob', vote: 'approved' }, { name: 'alice', vote: 'waiting' }]);
  assert.deepEqual([github.sourceBranch, github.targetBranch, github.canMergeNow], ['feat/ship', 'main', false]);
  assert.equal(github.status.checkedAt, '2026-12-22T08:00:00.000Z');

  const ado = await describePullRequest('https://contoso.visualstudio.com/Platform/_git/orchestrator/pullrequest/30113', {
    deps: {
      runCli: async () => ({ stdout: 'fake-ado-token\n', stderr: '' }),
      fetchJson: async (url: string) => {
        if (url.includes('/threads?')) {
          return { value: [{ id: 102, status: 'active', comments: [{ id: 1, commentType: 'text', author: { displayName: 'Reviewer' }, content: 'Why?' }] }] };
        }
        if (url.includes('/policy/evaluations')) {
          return { value: [{ status: 'rejected', configuration: { isEnabled: true, isBlocking: true, type: { displayName: 'Build' }, settings: { displayName: 'Unit gate' } }, context: { buildId: 555 } }] };
        }
        return {
          status: 'active', repository: { id: 'repo-1', project: { id: 'proj-1' } },
          reviewers: [
            { displayName: 'Lead', vote: 0, isRequired: true }, { displayName: 'Peer', vote: 5 }, { displayName: 'Critic', vote: -10 },
          ],
        };
      },
    },
  });
  assert.deepEqual(ado.checks, [
    { name: 'Unit gate', state: 'failed', isBlocking: true, url: 'https://dev.azure.com/contoso/Platform/_build/results?buildId=555' },
  ]);
  assert.equal(ado.threads[0]?.url, 'https://dev.azure.com/contoso/Platform/_git/orchestrator/pullrequest/30113?discussionId=102');
  assert.deepEqual(ado.reviewers, [
    { name: 'Lead', vote: 'waiting', required: true }, { name: 'Peer', vote: 'approved' }, { name: 'Critic', vote: 'rejected' },
  ]);
});

test('inspectAdoPr counts a code-review compliance status as waiting for approval, not CI, and names status checks', async () => {
  // A PR that sat "waiting on 1 CI check" while it only waited for reviewers.
  const target = parsePullRequestTargetUrl('https://dev.azure.com/fabrikam/Harbor/_git/harbor/pullrequest/3000106');
  assert.ok(target && target.platform === 'ado');
  const status = (evalStatus: string, settings: Record<string, unknown>) => ({
    status: evalStatus,
    configuration: { isEnabled: true, isBlocking: true, type: { displayName: 'Status' }, settings },
  });

  const snapshot = await inspectAdoPr(target, {
    deps: {
      runCli: async () => ({ stdout: 'fake-ado-token\n', stderr: '' }),
      fetchJson: async (url: string) => {
        if (url.includes('/threads?')) {
          return { value: [] };
        }
        if (url.includes('/policy/evaluations')) {
          return {
            value: [
              { status: 'approved', configuration: { isEnabled: true, isBlocking: true, type: { displayName: 'Comment requirements' }, settings: {} } },
              { status: 'rejected', configuration: { isEnabled: true, isBlocking: true, type: { displayName: 'Require a merge strategy' }, settings: {} } },
              { status: 'rejected', configuration: { isEnabled: true, isBlocking: true, type: { displayName: 'Proof Of Presence' }, settings: {} } },
              { status: 'queued', configuration: { isEnabled: true, isBlocking: true, type: { displayName: 'Required reviewers' }, settings: {} } },
              { status: 'approved', configuration: { isEnabled: true, isBlocking: true, type: { displayName: 'Build' }, settings: { displayName: 'Harbor PR gate' } }, context: { buildId: 556 } },
              status('approved', { defaultDisplayName: 'Release governance', statusGenre: 'release-bot', statusName: 'Release governance' }),
              status('approved', { defaultDisplayName: null, statusGenre: 'license', statusName: 'LicenseCheck' }),
              status('running', { defaultDisplayName: 'Code Review Compliance Policy', statusGenre: 'review-policy-service', statusName: 'Code Review Compliance Policy' }),
            ],
          };
        }
        return {
          pullRequestId: 3000106,
          title: 'order export infrastructure',
          status: 'active',
          isDraft: false,
          mergeStatus: 'succeeded',
          autoCompleteSetBy: null,
          sourceRefName: 'refs/heads/feat/export',
          targetRefName: 'refs/heads/master',
          lastMergeSourceCommit: { commitId: 'cafe0001' },
          repository: { id: 'repo-1', project: { id: 'proj-1' } },
          reviewers: [],
        };
      },
    },
  });

  assert.deepEqual(snapshot.checks.map((check) => [check.name, check.state]), [
    ['Harbor PR gate', 'passed'],
    ['Release governance', 'passed'],
    ['LicenseCheck', 'passed'],
  ]);
  assert.equal(snapshot.approvalSatisfied, false);
  assert.equal(snapshot.approvalDetail, 'reviewers_required');
  assert.equal(snapshot.canMergeNow, false);
  assert.equal(computeBlockerFingerprint(snapshot, { fixCi: true, addressComments: true, resolveConflicts: true }), null, 'nothing for an agent to fix');
});

test('prAutoDriveService sets Azure DevOps auto-complete while checks still run, but waits for green CI on GitHub', async () => {
  await withIsolatedDatabase(async (userId) => {
    const mergeCalls: string[] = [];
    let nowMs = Date.parse('2026-12-11T10:00:00.000Z');
    const snapshots = new Map<string, PrInspectionSnapshot>();
    const pending = (url: string): PrInspectionSnapshot => ({
      target: parsePullRequestTargetUrl(url)!,
      title: 'Export orders',
      prState: 'open',
      isDraft: false,
      headSha: 'sha-1',
      hasConflicts: false,
      checks: [{ name: 'Unit gate', state: 'pending', isBlocking: true }],
      unresolvedThreads: [],
      approvalSatisfied: false,
      autoMergeEnabled: false,
      canMergeNow: false,
    });
    const adoUrl = 'https://dev.azure.com/contoso/Platform/_git/orchestrator/pullrequest/77';
    const githubUrl = 'https://github.com/acme/codey/pull/77';
    snapshots.set(adoUrl, pending(adoUrl));
    snapshots.set(githubUrl, pending(githubUrl));
    const deps = {
      runtime: makeFakeRuntime(false),
      inspectPr: async (url: string) => snapshots.get(url)!,
      triggerAutoMerge: async (snap: PrInspectionSnapshot) => {
        mergeCalls.push(snap.target.url);
        return { enabled: true, merged: false, detail: 'Enabled Azure DevOps auto-complete (--squash --delete-source-branch)' };
      },
      runTurn: async () => ({ started: true as const, error: null }),
      settleWhenTurnEnds: false,
      now: () => nowMs,
    };

    const ado = await prAutoDriveService.startDrive({ userId, sessionId: SESSION_ID, prUrl: adoUrl, title: 'Export orders' }, deps);
    assert.deepEqual(mergeCalls, [adoUrl], 'auto-complete is set while the build still runs');
    assert.equal(ado.status, 'waiting_approval');
    assert.equal(ado.lastSummary?.autoMergeEnabled, true);
    assert.equal(ado.workerSessionId, null, 'no agent was needed');

    // Next look: auto-complete is on and the build still runs — nothing to do, and it says so.
    snapshots.set(adoUrl, { ...pending(adoUrl), autoMergeEnabled: true });
    nowMs += 60_000;
    const next = await pollSinglePrAutoDrive(ado.id, deps);
    assert.equal(mergeCalls.length, 1);
    assert.equal(next?.lastSummary?.detail, 'Auto-merge enabled; waiting on 1 CI check(s)…');

    const github = await prAutoDriveService.startDrive({ userId, sessionId: SESSION_ID, prUrl: githubUrl, title: 'Export orders' }, deps);
    assert.equal(mergeCalls.length, 1, 'GitHub auto-merge still waits for green CI');
    assert.equal(github.lastSummary?.detail, 'Waiting on 1 CI check(s)…');
  });
});

test('triggerPrAutoMerge uses a merge method the GitHub repository allows, and merges itself where auto-merge is off', async () => {
  const githubUrl = 'https://github.com/acme/checkout/pull/173';
  const snapshot = (overrides: Partial<PrInspectionSnapshot>): PrInspectionSnapshot => ({
    target: parsePullRequestTargetUrl(githubUrl)!,
    prState: 'open',
    isDraft: false,
    headSha: 'sha-1',
    hasConflicts: false,
    checks: [{ name: 'build', state: 'passed', isBlocking: true }],
    unresolvedThreads: [],
    approvalSatisfied: false,
    autoMergeEnabled: false,
    canMergeNow: false,
    ...overrides,
  });
  const recorder = (fail: (args: string[]) => boolean = () => false) => {
    const calls: string[][] = [];
    const runCli = async (_file: string, args: string[]) => {
      calls.push(args);
      if (fail(args)) throw new Error(`refused: ${args.join(' ')}`);
      return { stdout: '', stderr: '' };
    };
    return { calls, deps: { runCli } };
  };
  const noAutoMerge = (): PrInspectionSnapshot['githubMerge'] => ({ autoMergeAllowed: false, methods: ['squash', 'merge', 'rebase'] });

  // Auto-merge is off in the repository: nothing to enable while it still needs approval.
  const waiting = recorder();
  const result = await triggerPrAutoMerge(snapshot({ githubMerge: noAutoMerge() }), { deps: waiting.deps });
  assert.deepEqual(waiting.calls, []);
  assert.equal(result.enabled, false);
  assert.equal(result.merged, false);

  // Approved and mergeable: merged directly.
  const ready = recorder();
  const merged = await triggerPrAutoMerge(snapshot({ approvalSatisfied: true, canMergeNow: true, githubMerge: noAutoMerge() }), { deps: ready.deps });
  assert.deepEqual(ready.calls, [['pr', 'merge', githubUrl, '--squash', '--delete-branch']]);
  assert.equal(merged.merged, true);

  // Squash not allowed: the method the repository allows.
  const rebaseOnly = recorder();
  await triggerPrAutoMerge(snapshot({ githubMerge: { autoMergeAllowed: true, methods: ['rebase'] } }), { deps: rebaseOnly.deps });
  assert.deepEqual(rebaseOnly.calls, [['pr', 'merge', githubUrl, '--rebase', '--delete-branch', '--auto']]);

  // Settings unknown and squash refused: a merge commit, never `gh pr merge` without a method.
  const refused = recorder((args) => args.includes('--squash'));
  await triggerPrAutoMerge(snapshot({}), { deps: refused.deps });
  assert.deepEqual(refused.calls.map((args) => args[3]), ['--squash', '--merge']);

  // When every attempt fails, the first error is the one reported.
  const failing = recorder(() => true);
  await assert.rejects(triggerPrAutoMerge(snapshot({}), { deps: failing.deps }), /refused: pr merge \S+ --squash/);
});

test('inspectGitHubPr reads whether the repository allows auto-merge and which merge methods', async () => {
  const target = parsePullRequestTargetUrl('https://github.com/acme/checkout/pull/173');
  assert.ok(target && target.platform === 'github');
  const repository = (settings: Record<string, unknown>) => ({
    ...settings,
    pullRequest: {
      title: 'Show the order history',
      state: 'OPEN',
      isDraft: false,
      headRefOid: 'sha-1',
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'BLOCKED',
      reviewDecision: 'REVIEW_REQUIRED',
      autoMergeRequest: null,
      commits: { nodes: [] },
      reviewThreads: { nodes: [] },
    },
  });
  const inspect = (settings: Record<string, unknown>) => inspectGitHubPr(target, {
    deps: { runCli: async () => ({ stdout: JSON.stringify({ data: { repository: repository(settings) } }), stderr: '' }) },
  });

  const snapshot = await inspect({ autoMergeAllowed: false, squashMergeAllowed: false, mergeCommitAllowed: true, rebaseMergeAllowed: true });
  assert.deepEqual(snapshot.githubMerge, { autoMergeAllowed: false, methods: ['merge', 'rebase'] });
  assert.equal((await inspect({})).githubMerge, undefined);
});

test('a drive\'s progress for the project PR list: rounds, its latest word, the review request and deployment stages', async () => {
  const base = {
    id: 'd1', sessionId: SESSION_ID, prUrl: 'https://github.com/acme/codey/pull/5', platform: 'github', prNumber: 5,
    status: 'watching', config: { fixCi: true, addressComments: true, resolveConflicts: true, autoMerge: true, trackDeployment: true, requestReview: true },
    wakeups: 3, maxWakeups: 10, lastCheckedAt: '2026-12-16T05:00:00.000Z', lastWakeupAt: null,
    lastSummary: { prState: 'open', isDraft: false, hasConflicts: false, ciPending: 1, ciFailed: 0, ciPassed: 2, unresolvedComments: 0,
      approvalSatisfied: false, autoMergeEnabled: false, failingChecks: [], pendingChecks: ['e2e'], detail: 'Waiting on 1 CI check(s)…' },
    lastError: null, workerSessionId: 'worker-1', workerBusy: true,
    deploy: {
      status: 'tracking',
      report: {
        state: 'tracking', summary: 'TIP verified', reportedAt: '2026-12-16T04:00:00.000Z',
        stages: [{ name: 'TIP', state: 'succeeded', e2e: 'passed', detail: 'y'.repeat(400), url: 'https://ci.example/7' }],
      },
      mergeCommitSha: 'abc', startedAt: '2026-12-16T03:00:00.000Z', endsAt: '2026-12-23T03:00:00.000Z', nextCheckAt: '2026-12-16T06:00:00.000Z', checks: 4,
    },
    reviewRequest: { state: 'sent', at: '2026-12-16T02:00:00.000Z', chatTopic: 'Reviews', messageUrl: 'https://teams.example/m/1' },
    createdAt: '2026-12-16T01:00:00.000Z', updatedAt: '2026-12-16T05:00:00.000Z',
  } as PrAutoDriveState;
  const progress = toDriveProgress(base);
  assert.equal(progress.wakeups, 3);
  assert.equal(progress.detail, 'Waiting on 1 CI check(s)…');
  assert.equal(progress.failed, undefined);
  assert.deepEqual(progress.reviewRequest, { state: 'sent', at: '2026-12-16T02:00:00.000Z', chatTopic: 'Reviews', messageUrl: 'https://teams.example/m/1' });
  assert.equal(progress.deploy?.checks, 4);
  assert.equal(progress.deploy?.endsAt, '2026-12-23T03:00:00.000Z');
  assert.equal(progress.deploy?.stages[0]?.detail?.length, 300);
  // What changes on every look is left out, so reports do not churn.
  assert.ok(!('lastCheckedAt' in progress) && !('workerBusy' in progress));
  // An error is the drive's word, and says so.
  assert.deepEqual(
    [toDriveProgress({ ...base, lastError: 'Reached max auto-drive rounds (10).' }).detail, toDriveProgress({ ...base, lastError: 'x' }).failed],
    ['Reached max auto-drive rounds (10).', true],
  );

  await withIsolatedDatabase(async (userId) => {
    const url = 'https://github.com/acme/codey/pull/6';
    await prAutoDriveService.startDrive({ userId, sessionId: SESSION_ID, prUrl: url }, {
      runtime: makeFakeRuntime(false),
      inspectPr: async () => ({
        target: parsePullRequestTargetUrl(url)!, prState: 'open', isDraft: false, headSha: 'sha-1', hasConflicts: false,
        checks: [{ name: 'ci', state: 'pending', isBlocking: true }], unresolvedThreads: [], approvalSatisfied: false,
        autoMergeEnabled: false, canMergeNow: false,
      }),
      runTurn: async () => ({ started: true as const, error: null }),
      settleWhenTurnEnds: false,
    });
    const [reported] = listReportedDrives(SESSION_ID);
    assert.equal(reported?.prUrl, url);
    assert.equal(reported?.status, 'watching');
    assert.equal(reported?.progress?.detail, 'Waiting on 1 CI check(s)…');
  });
});

test('a GitHub drive in a repository without auto-merge waits for approval without an error', async () => {
  await withIsolatedDatabase(async (userId) => {
    const githubUrl = 'https://github.com/acme/checkout/pull/173';
    const calls: string[][] = [];
    const deps = {
      runtime: makeFakeRuntime(false),
      inspectPr: async (): Promise<PrInspectionSnapshot> => ({
        target: parsePullRequestTargetUrl(githubUrl)!,
        title: 'Show the order history',
        prState: 'open',
        isDraft: false,
        headSha: 'sha-1',
        hasConflicts: false,
        checks: [{ name: 'build', state: 'passed', isBlocking: true }],
        unresolvedThreads: [],
        approvalSatisfied: false,
        autoMergeEnabled: false,
        canMergeNow: false,
        githubMerge: { autoMergeAllowed: false, methods: ['squash', 'merge', 'rebase'] },
      }),
      inspectorDeps: {
        runCli: async (_file: string, args: string[]) => {
          calls.push(args);
          return { stdout: '', stderr: '' };
        },
      },
      runTurn: async () => ({ started: true as const, error: null }),
      settleWhenTurnEnds: false,
    };

    const drive = await prAutoDriveService.startDrive({ userId, sessionId: SESSION_ID, prUrl: githubUrl, title: 'Show the order history' }, deps);
    assert.deepEqual(calls, []);
    assert.equal(drive.status, 'waiting_approval');
    assert.equal(drive.lastError, null);
    assert.match(drive.lastSummary?.detail ?? '', /does not allow auto-merge/);
  });
});

test('prAutoDriveService wakes the worker once per blocker fingerprint, enables auto-merge when clean, and stops on merge', async () => {
  await withIsolatedDatabase(async (userId) => {
    const target = parsePullRequestTargetUrl('https://github.com/acme/codey/pull/99')!;
    const frames: Array<Record<string, unknown>> = [];
    connectedClients.add({
      readyState: 1,
      send(data: string) {
        frames.push(JSON.parse(data) as Record<string, unknown>);
      },
    });

    const launchedTurns: Array<{ content: string; sessionId: string }> = [];
    const mergeCalls: string[] = [];
    let nowMs = Date.parse('2026-12-02T10:00:00.000Z');

    let currentSnapshot: PrInspectionSnapshot = {
      target,
      title: 'Fix PR drive',
      prState: 'open',
      isDraft: false,
      headSha: 'sha-1',
      hasConflicts: false,
      checks: [{ name: 'ci', state: 'failed', isBlocking: true }],
      unresolvedThreads: [],
      approvalSatisfied: false,
      autoMergeEnabled: false,
      canMergeNow: false,
    };

    const deps = {
      runtime: makeFakeRuntime(false),
      inspectPr: async () => currentSnapshot,
      triggerAutoMerge: async (snap: PrInspectionSnapshot) => {
        mergeCalls.push(snap.target.url);
        return { enabled: true, merged: snap.canMergeNow, detail: 'Enabled GitHub auto-merge' };
      },
      runTurn: async (input: { sessionId: string; content: string }) => {
        launchedTurns.push({ sessionId: input.sessionId, content: input.content });
        return { started: true as const, error: null };
      },
      readReply: async () => ({
        text: 'Fixed the CI failure.\n<codey-pr-status state="pushed">pushed the fix</codey-pr-status>',
        at: new Date(nowMs).toISOString(),
      }),
      settleWhenTurnEnds: false,
      now: () => nowMs,
    };

    // 1. Start drive -> detects CI failure and wakes the background worker (round 1).
    const started = await prAutoDriveService.startDrive(
      { userId, sessionId: SESSION_ID, prUrl: target.url, title: 'Fix PR drive' },
      deps,
    );
    assert.equal(started.wakeups, 1);
    assert.equal(started.status, 'driving');
    assert.equal(launchedTurns.length, 1);
    assert.match(launchedTurns[0]!.content, /Failing CI Checks/);
    assert.notEqual(launchedTurns[0]!.sessionId, SESSION_ID);
    assert.equal(started.workerSessionId, launchedTurns[0]!.sessionId);

    // 2. Poll again with identical blocker state -> reads the worker's reply, must NOT wake it again.
    nowMs += 120_000;
    const unchanged = await pollSinglePrAutoDrive(started.id, deps);
    assert.equal(unchanged?.status, 'watching');
    assert.equal(unchanged?.wakeups, 1);
    assert.equal(launchedTurns.length, 1);

    // 3. New commit pushed and all checks pass, approval still pending -> enables auto-merge and enters waiting_approval.
    currentSnapshot = {
      ...currentSnapshot,
      headSha: 'sha-2',
      checks: [{ name: 'ci', state: 'passed', isBlocking: true }],
      unresolvedThreads: [],
      approvalSatisfied: false,
      autoMergeEnabled: false,
      canMergeNow: false,
    };
    nowMs += 120_000;
    const waiting = await pollSinglePrAutoDrive(started.id, deps);
    assert.equal(waiting?.status, 'waiting_approval');
    assert.equal(mergeCalls.length, 1);
    assert.equal(waiting?.lastSummary?.autoMergeEnabled, true);

    // 4. PR merges -> transitions to terminal `merged` status.
    currentSnapshot = {
      ...currentSnapshot,
      prState: 'merged',
      approvalSatisfied: true,
      autoMergeEnabled: true,
    };
    nowMs += 60_000;
    const merged = await pollSinglePrAutoDrive(started.id, deps);
    assert.equal(merged?.status, 'merged');

    assert.ok(frames.some((frame) => frame.kind === 'pr_auto_drive_changed' && frame.sessionId === SESSION_ID));
  });
});

test('prAutoDriveService.stopDrive stops an active drive cleanly', async () => {
  await withIsolatedDatabase(async (userId) => {
    const target = parsePullRequestTargetUrl('https://github.com/acme/codey/pull/100')!;
    const started = await prAutoDriveService.startDrive(
      { userId, sessionId: SESSION_ID, prUrl: target.url },
      {
        runtime: makeFakeRuntime(false),
        inspectPr: async () => ({
          target,
          prState: 'open',
          isDraft: false,
          headSha: 'sha-1',
          hasConflicts: false,
          checks: [{ name: 'ci', state: 'pending', isBlocking: true }],
          unresolvedThreads: [],
          approvalSatisfied: false,
          autoMergeEnabled: false,
          canMergeNow: false,
        }),
        triggerAutoMerge: async () => ({ enabled: false, merged: false, detail: 'noop' }),
      },
    );
    assert.equal(started.status, 'watching');

    const stopped = await prAutoDriveService.stopDrive(SESSION_ID, target.url);
    assert.equal(stopped.length, 1);
    assert.equal(stopped[0]?.status, 'stopped');
  });
});

test('inspectAdoPr treats rejectedByPolicy as policy rejection rather than merge conflict', async () => {
  const target = parsePullRequestTargetUrl('https://dev.azure.com/contoso/Platform/_git/orchestrator/pullrequest/30115')!;
  assert.equal(target.platform, 'ado');

  const snapshot = await inspectAdoPr(target, {
    deps: {
      runCli: async () => ({ stdout: 'fake-token\n', stderr: '' }),
      fetchJson: async (url: string) => {
        if (url.includes('/threads?') || url.includes('/policy/evaluations')) {
          return { value: [] };
        }
        return {
          pullRequestId: 30115,
          title: 'Policy-gated PR',
          status: 'active',
          isDraft: false,
          mergeStatus: 'rejectedByPolicy',
          repository: { id: 'r1', project: { id: 'p1' } },
          reviewers: [],
        };
      },
    },
  });

  assert.equal(snapshot.prState, 'open');
  assert.equal(snapshot.hasConflicts, false);
  assert.equal(snapshot.mergeStatusDetail, 'rejectedbypolicy');
});

test('inspectPullRequestStatus caches live status with TTL, respects forceRefresh, and falls back on errors', async () => {
  clearPrInspectorCaches();
  let calls = 0;
  let nowMs = Date.parse('2026-12-07T12:00:00.000Z');
  let failNext = false;

  const deps = {
    runCli: async () => {
      calls += 1;
      if (failNext) {
        throw new Error('gh unavailable');
      }
      return {
        stdout: JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                title: calls === 1 ? 'First title' : 'Updated title',
                state: calls >= 2 ? 'MERGED' : 'OPEN',
                isDraft: false,
                headRefOid: 'sha-1',
                mergeable: calls === 1 ? 'CONFLICTING' : 'MERGEABLE',
                mergeStateStatus: calls === 1 ? 'DIRTY' : 'CLEAN',
                reviewDecision: 'APPROVED',
                autoMergeRequest: null,
                commits: { nodes: [] },
                reviewThreads: { nodes: [] },
              },
            },
          },
        }),
        stderr: '',
      };
    },
  };

  try {
    const url = 'https://github.com/acme/codey/pull/123';
    const first = await inspectPullRequestStatus(url, { deps, now: () => nowMs });
    assert.equal(calls, 1);
    assert.equal(first?.status.state, 'open');
    assert.equal(first?.status.hasConflicts, true);
    assert.equal(first?.title, 'First title');

    // Within 60s TTL -> served from cache without calling CLI again.
    nowMs += 30_000;
    const cached = await inspectPullRequestStatus(url, { deps, now: () => nowMs });
    assert.equal(calls, 1);
    assert.equal(cached?.status.hasConflicts, true);

    // forceRefresh bypasses cache and observes MERGED state.
    const refreshed = await inspectPullRequestStatus(url, { deps, forceRefresh: true, now: () => nowMs });
    assert.equal(calls, 2);
    assert.equal(refreshed?.status.state, 'merged');
    assert.equal(refreshed?.title, 'Updated title');

    // On failure during a subsequent refresh, gracefully returns last cached status.
    failNext = true;
    const fallback = await inspectPullRequestStatus(url, { deps, forceRefresh: true, now: () => nowMs });
    assert.equal(calls, 3);
    assert.equal(fallback?.status.state, 'merged');
  } finally {
    clearPrInspectorCaches();
  }
});

test('resolveDriveTurnOptions enables bypassPermissions for all supporting providers and honors Claude root guard', async (t) => {
  // The Copilot account's own models would come from GitHub.
  t.mock.method(providerRegistry.resolveProvider('copilot').models, 'getSupportedModels', async () => ({ DEFAULT: 'auto', OPTIONS: [{ value: 'auto', label: 'Auto' }] }));
  await withIsolatedDatabase(async () => {
    for (const provider of ['antigravity', 'claude', 'codex', 'opencode', 'copilot'] as const) {
      const options = await resolveDriveTurnOptions(provider, SESSION_ID, {}, 1000);
      assert.equal(options.permissionMode, 'bypassPermissions', `${provider} should run auto-drive in bypassPermissions`);
    }

    const cursorOptions = await resolveDriveTurnOptions('cursor', SESSION_ID, {}, 1000);
    assert.equal(cursorOptions.permissionMode, 'bypassPermissions');
    assert.equal(cursorOptions.skipPermissions, true);

    const claudeRootOptions = await resolveDriveTurnOptions('claude', SESSION_ID, {}, 0);
    assert.equal(claudeRootOptions.permissionMode, 'default');

    // Copilot has no such rule.
    assert.equal((await resolveDriveTurnOptions('copilot', SESSION_ID, {}, 0)).permissionMode, 'bypassPermissions');

    const claudeRootSandboxedOptions = await resolveDriveTurnOptions('claude', SESSION_ID, { IS_SANDBOX: '1' }, 0);
    assert.equal(claudeRootSandboxedOptions.permissionMode, 'bypassPermissions');
  });
});

test('prAutoDriveService runs Antigravity drives in an Antigravity worker with bypassPermissions', async () => {
  await withIsolatedDatabase(async (userId) => {
    const antigravitySessionId = 'pr-auto-drive-antigravity-session';
    sessionsDb.createAppSession(antigravitySessionId, 'antigravity', tmpdir(), 'Antigravity PR drive session');

    const target = parsePullRequestTargetUrl('https://dev.azure.com/contoso/Platform/_git/orchestrator/pullrequest/30116')!;
    const launchedTurns: Array<{ sessionId: string; options?: Record<string, unknown> }> = [];

    const started = await prAutoDriveService.startDrive(
      { userId, sessionId: antigravitySessionId, prUrl: target.url, title: 'Fix ADO PR' },
      {
        runtime: makeFakeRuntime(false),
        inspectPr: async () => ({
          target,
          title: 'Fix ADO PR',
          prState: 'open',
          isDraft: false,
          headSha: 'sha-ag-1',
          hasConflicts: false,
          checks: [{ name: 'ci', state: 'failed', isBlocking: true }],
          unresolvedThreads: [],
          approvalSatisfied: false,
          autoMergeEnabled: false,
          canMergeNow: false,
        }),
        triggerAutoMerge: async () => ({ enabled: false, merged: false, detail: 'noop' }),
        runTurn: async (input: { sessionId: string; options?: Record<string, unknown> }) => {
          launchedTurns.push({ sessionId: input.sessionId, options: input.options });
          return { started: true as const, error: null };
        },
        settleWhenTurnEnds: false,
        now: () => Date.parse('2026-12-08T07:46:24.000Z'),
      },
    );

    assert.equal(started.wakeups, 1);
    assert.equal(launchedTurns.length, 1);
    const worker = sessionsDb.getSessionById(launchedTurns[0]!.sessionId);
    assert.equal(worker?.provider, 'antigravity');
    assert.equal(worker?.parent_session_id, antigravitySessionId);
    assert.equal(launchedTurns[0]?.options?.permissionMode, 'bypassPermissions');
  });
});



test('prAutoDriveService asks the Teams review chat whenever a commit needs approval, once per commit', async () => {
  await withIsolatedDatabase(async (userId) => {
    const url = 'https://dev.azure.com/contoso/Platform/_git/orchestrator/pullrequest/88';
    const chat = { chatId: '19:review@thread.v2', topic: 'Checkout automated PR review' };
    const posts: Array<{ url: string; title?: string | null; again?: boolean; headSha?: string | null }> = [];
    const reminders: number[] = [];
    let remindFails = false;
    let nowMs = Date.parse('2026-12-15T08:00:00.000Z');
    let snapshot: PrInspectionSnapshot = {
      target: parsePullRequestTargetUrl(url)!,
      title: 'Export orders',
      prState: 'open',
      isDraft: false,
      headSha: 'aaaaaaa1',
      hasConflicts: false,
      checks: [{ name: 'Unit gate', state: 'failed', isBlocking: true }],
      unresolvedThreads: [],
      approvalSatisfied: false,
      autoMergeEnabled: true,
      canMergeNow: false,
    };
    const deps = {
      runtime: makeFakeRuntime(false),
      inspectPr: async () => snapshot,
      triggerAutoMerge: async () => ({ enabled: true, merged: false, detail: 'Enabled Azure DevOps auto-complete' }),
      runTurn: async () => ({ started: true as const, error: null }),
      readReply: async () => ({ text: '<codey-pr-status state="pushed">fixed</codey-pr-status>', at: new Date(nowMs).toISOString() }),
      settleWhenTurnEnds: false,
      now: () => nowMs,
      reviewChatFor: () => chat,
      requestReview: async (_target: typeof chat, pr: { url: string; title?: string | null; again?: boolean; headSha?: string | null; remind?: boolean; waitedMinutes?: number }) => {
        if (pr.remind) {
          if (remindFails) throw new Error('throttled');
          reminders.push(pr.waitedMinutes ?? 0);
          return { state: 'sent' as const, messageId: null, messageUrl: null };
        }
        posts.push({ url: pr.url, title: pr.title, ...(pr.again ? { again: true, headSha: pr.headSha } : {}) });
        return { state: 'sent' as const, messageId: String(posts.length), messageUrl: `https://teams.microsoft.com/l/message/x/${posts.length}` };
      },
    };

    // CI failed: the worker fixes it first, nobody is asked yet.
    const started = await prAutoDriveService.startDrive({ userId, sessionId: SESSION_ID, prUrl: url }, deps);
    assert.equal(posts.length, 0);
    assert.equal(started.config.requestReview, true, 'on by default');

    // The fix is pushed and CI runs again: reviewers are asked once it passes.
    snapshot = { ...snapshot, headSha: 'bbbbbbb2', checks: [{ name: 'Unit gate', state: 'pending', isBlocking: true }] };
    nowMs += 120_000;
    await pollSinglePrAutoDrive(started.id, deps);
    assert.equal(posts.length, 0, 'CI still runs');
    snapshot = { ...snapshot, checks: [{ name: 'Unit gate', state: 'passed', isBlocking: true }] };
    nowMs += 60_000;
    const asked = await pollSinglePrAutoDrive(started.id, deps);
    assert.deepEqual(posts, [{ url, title: 'Export orders' }]);
    assert.equal(asked?.reviewRequest?.state, 'sent');
    assert.equal(asked?.reviewRequest?.messageUrl, 'https://teams.microsoft.com/l/message/x/1');

    // Same commit, looked at again: not asked twice, but brought up once more after half an hour without approval.
    nowMs += 60_000;
    await pollSinglePrAutoDrive(started.id, deps);
    assert.equal(posts.length, 1);
    nowMs += 30 * 60_000;
    remindFails = true;
    await pollSinglePrAutoDrive(started.id, deps);
    assert.deepEqual([posts.length, reminders.length], [1, 0], 'the chat could not be reached');
    remindFails = false;
    nowMs += 31 * 60_000;
    const reminded = await pollSinglePrAutoDrive(started.id, deps);
    assert.deepEqual(reminders, [62]);
    assert.equal(reminded?.reviewRequest?.state, 'sent');
    assert.equal(reminded?.reviewRequest?.remindedAt, new Date(nowMs).toISOString());
    nowMs += 90 * 60_000;
    await pollSinglePrAutoDrive(started.id, deps);
    assert.deepEqual([posts.length, reminders.length], [1, 1], 'once per commit');

    // Approved, then a new commit resets the votes: asked again, saying why.
    snapshot = { ...snapshot, approvalSatisfied: true };
    nowMs += 60_000;
    await pollSinglePrAutoDrive(started.id, deps);
    assert.equal(posts.length, 1, 'approved: nothing to ask');
    snapshot = { ...snapshot, headSha: 'ccccccc3', approvalSatisfied: false };
    nowMs += 60_000;
    const again = await pollSinglePrAutoDrive(started.id, deps);
    assert.deepEqual(posts[1], { url, title: 'Export orders', again: true, headSha: 'ccccccc3' });
    assert.equal(again?.reviewRequest?.again, true);

    // A new commit whose votes were kept needs nothing.
    snapshot = { ...snapshot, headSha: 'ddddddd4', approvalSatisfied: true };
    nowMs += 60_000;
    await pollSinglePrAutoDrive(started.id, deps);
    assert.equal(posts.length, 2);

    // A drive of the same PR in another session finds that commit already asked about.
    snapshot = { ...snapshot, headSha: 'ccccccc3', approvalSatisfied: false };
    const otherSession = 'pr-auto-drive-other-session';
    sessionsDb.createAppSession(otherSession, 'claude', tmpdir(), 'Other');
    const other = await prAutoDriveService.startDrive({ userId, sessionId: otherSession, prUrl: url }, deps);
    assert.equal(posts.length, 2);
    assert.equal(other.reviewRequest?.state, 'already_posted');
  });
});

test('prAutoDriveService skips the review request when it is off, unset, or the PR is not ready, and retries failures', async () => {
  await withIsolatedDatabase(async (userId) => {
    const url = 'https://github.com/acme/codey/pull/91';
    let nowMs = Date.parse('2026-12-15T08:00:00.000Z');
    let snapshot: PrInspectionSnapshot = {
      target: parsePullRequestTargetUrl(url)!,
      title: 'Draft work',
      prState: 'open',
      isDraft: true,
      headSha: 'sha-1',
      hasConflicts: false,
      checks: [{ name: 'ci', state: 'passed', isBlocking: true }],
      unresolvedThreads: [],
      approvalSatisfied: false,
      autoMergeEnabled: false,
      canMergeNow: false,
    };
    let chat: { chatId: string; topic: string } | null = null;
    let failures = 1;
    let calls = 0;
    const deps = {
      runtime: makeFakeRuntime(false),
      inspectPr: async () => snapshot,
      triggerAutoMerge: async () => ({ enabled: true, merged: false, detail: 'Enabled GitHub auto-merge' }),
      runTurn: async () => ({ started: true as const, error: null }),
      settleWhenTurnEnds: false,
      now: () => nowMs,
      reviewChatFor: () => chat,
      requestReview: async () => {
        calls += 1;
        if (failures > 0) {
          failures -= 1;
          throw new Error('The notifier exited (1). Check its Teams sign-in on this machine.');
        }
        return { state: 'sent' as const, messageId: null, messageUrl: null };
      },
    };

    // A draft is not ready, even with a chat set.
    chat = { chatId: '19:review@thread.v2', topic: 'Reviews' };
    const started = await prAutoDriveService.startDrive({ userId, sessionId: SESSION_ID, prUrl: url }, deps);
    assert.equal(calls, 0);

    // Ready, but no chat set: nothing to do.
    snapshot = { ...snapshot, isDraft: false };
    chat = null;
    nowMs += 60_000;
    await pollSinglePrAutoDrive(started.id, deps);
    assert.equal(calls, 0);

    // Turned off for this PR: nothing either.
    chat = { chatId: '19:review@thread.v2', topic: 'Reviews' };
    const off = prAutoDriveService.updateDrive(SESSION_ID, url, { requestReview: false }, deps);
    assert.equal(off.config.requestReview, false);
    nowMs += 60_000;
    await pollSinglePrAutoDrive(started.id, deps);
    assert.equal(calls, 0);

    // Back on: the PR is looked at right away; the first post fails and is kept as failed.
    nowMs += 60_000;
    prAutoDriveService.updateDrive(SESSION_ID, url, { requestReview: true }, deps);
    for (let i = 0; i < 100 && !prAutoDriveService.listForSession(SESSION_ID)[0]?.reviewRequest; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const failed = prAutoDriveService.listForSession(SESSION_ID)[0];
    assert.equal(calls, 1);
    assert.equal(failed?.reviewRequest?.state, 'failed');
    assert.match(failed?.reviewRequest?.error ?? '', /Teams sign-in/);

    // Too soon to try again; five minutes later it goes out.
    nowMs += 60_000;
    await pollSinglePrAutoDrive(started.id, deps);
    assert.equal(calls, 1);
    nowMs += 5 * 60_000;
    const sent = await pollSinglePrAutoDrive(started.id, deps);
    assert.equal(calls, 2);
    assert.equal(sent?.reviewRequest?.state, 'sent');
    assert.equal(sent?.reviewRequest?.attempts, 2);
  });
});

test('a review request sent before commits were recorded is not repeated after the upgrade', async () => {
  await withIsolatedDatabase(async (userId) => {
    const url = 'https://github.com/acme/codey/pull/92';
    const posts: string[] = [];
    let nowMs = Date.parse('2026-12-15T09:00:00.000Z');
    let snapshot: PrInspectionSnapshot = {
      target: parsePullRequestTargetUrl(url)!,
      title: 'Upgrade',
      prState: 'open',
      isDraft: true,
      headSha: 'eeeeeee5',
      hasConflicts: false,
      checks: [],
      unresolvedThreads: [],
      approvalSatisfied: false,
      autoMergeEnabled: false,
      canMergeNow: false,
    };
    const deps = {
      runtime: makeFakeRuntime(false),
      inspectPr: async () => snapshot,
      triggerAutoMerge: async () => ({ enabled: true, merged: false, detail: 'Enabled GitHub auto-merge' }),
      runTurn: async () => ({ started: true as const, error: null }),
      settleWhenTurnEnds: false,
      now: () => nowMs,
      reviewChatFor: () => ({ chatId: '19:review@thread.v2', topic: 'Reviews' }),
      requestReview: async (_chat: unknown, pr: { headSha?: string | null }) => {
        posts.push(pr.headSha ?? 'first');
        return { state: 'sent' as const, messageId: null, messageUrl: null };
      },
    };
    const started = await prAutoDriveService.startDrive({ userId, sessionId: SESSION_ID, prUrl: url }, deps);
    // What 0.4.19 stored: sent, without the commit.
    prAutoDrivesDb.updateInspection(started.id, {
      reviewRequestState: 'sent',
      reviewRequestAt: '2026-12-15T08:30:00.000Z',
      reviewRequestJson: JSON.stringify({ chatId: '19:review@thread.v2', chatTopic: 'Reviews', attempts: 1 }),
    });
    snapshot = { ...snapshot, isDraft: false };
    nowMs += 60_000;
    await pollSinglePrAutoDrive(started.id, deps);
    assert.deepEqual(posts, [], 'the commit asked about then is taken to be this one');

    snapshot = { ...snapshot, headSha: 'fffffff6' };
    nowMs += 60_000;
    await pollSinglePrAutoDrive(started.id, deps);
    assert.deepEqual(posts, ['fffffff6'], 'a later commit asks again');
  });
});

test('updateDrive turns merging and rollout tracking on for a running drive without starting it over', async () => {
  await withIsolatedDatabase(async (userId) => {
    const url = 'https://github.com/acme/app/pull/90';
    let merges = 0;
    const deps = {
      runtime: makeFakeRuntime(false),
      inspectPr: async (): Promise<PrInspectionSnapshot> => ({
        target: parsePullRequestTargetUrl(url)!,
        title: 'Ready',
        prState: 'open',
        isDraft: false,
        headSha: 'sha-1',
        hasConflicts: false,
        checks: [{ name: 'ci', state: 'passed', isBlocking: true }],
        unresolvedThreads: [],
        approvalSatisfied: true,
        autoMergeEnabled: false,
        canMergeNow: true,
      }),
      triggerAutoMerge: async () => {
        merges += 1;
        return { enabled: true, merged: false, detail: 'Enabled GitHub auto-merge' };
      },
    };
    await prAutoDriveService.startDrive({ userId, sessionId: SESSION_ID, prUrl: url, config: { autoMerge: false } }, deps);
    assert.equal(merges, 0);

    const tracked = prAutoDriveService.updateDrive(SESSION_ID, url, { trackDeployment: true }, deps);
    assert.deepEqual([tracked.config.trackDeployment, tracked.config.autoMerge, tracked.status], [true, false, 'watching']);

    prAutoDriveService.updateDrive(SESSION_ID, url, { autoMerge: true }, deps);
    for (let i = 0; i < 100 && merges === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(merges, 1);
    assert.throws(() => prAutoDriveService.updateDrive(SESSION_ID, 'https://github.com/acme/app/pull/91', { autoMerge: true }), /does not drive/);
  });
});

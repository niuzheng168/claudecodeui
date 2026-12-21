import { describe, expect, it } from 'vitest';

import {
  ACTIVITY_CLOCK_SLACK_MS,
  DEFAULT_BRANCH_PREFIX,
  SEEN_LIMIT,
  activityGroup,
  activityText,
  activityTime,
  addTotals,
  adoRows,
  adoScopes,
  adoTaskName,
  arrange,
  attentionCounts,
  autoTaskName,
  baseName,
  branchPrefix,
  buildSessionTree,
  cardState,
  claimingDirectory,
  compactTime,
  copiesOf,
  deepestChoice,
  discoverDirectoryAddition,
  durationText,
  filterTasks,
  filterUsageMachines,
  formatCompact,
  formatCosts,
  formatDateTime,
  formatEffort,
  formatExact,
  formatPercent,
  groupActivity,
  groupDetail,
  groupRepositories,
  groupSessions,
  homeDirectories,
  homeMachineSummary,
  homeRepoPath,
  intakeDirectories,
  isForeignPath,
  isHomeDirectory,
  isPathWithin,
  isRepoHome,
  isTaskPath,
  machineUsageStatus,
  memberPathForGroup,
  memoryKindGroup,
  memoryMode,
  memorySections,
  memorySource,
  mergeEvents,
  mergeListing,
  mergeProjectDirectories,
  mergeSeenRecords,
  mergeUsage,
  moveKey,
  normalizePath,
  parseRepoLines,
  pathKey,
  pinnedRows,
  placePins,
  projectCards,
  projectDirectoryBody,
  projectDirectoryScopes,
  projectFileRoots,
  projectMachineIds,
  quotaAccounts,
  readAdoTarget,
  readBranchPrefix,
  readEvents,
  readMachineUsage,
  readOverviewTab,
  readProjectHome,
  readProjectRepos,
  readQuota,
  readSeenRecord,
  readTab,
  readTotals,
  repoKey,
  repoLines,
  repoNameFromUrl,
  repoProvider,
  repoProviderLabel,
  resourcesByKind,
  runningEntries,
  seenRecordReads,
  serializeSeenRecord,
  sessionCopies,
  sessionKey,
  sessionState,
  sidebarState,
  sortTasks,
  splitSessionKey,
  taskBranch,
  taskHome,
  taskName,
  taskState,
  tasksBySession,
  toggleSelectedNode,
  usageRows,
  workDirectories,
  worktreeFromPath,
  worktreeOf,
} from '@/modules/workbench-shell/model';
import type {
  MachineProjectListing,
  NodeListedProject,
  OverviewActivityEntry,
  ProjectHomeLike,
  ProjectTaskLike,
  UsageMachineRecord,
} from '@/modules/workbench-shell/model';

describe('workbenchModel', () => {
  it('normalizes paths, computes comparison keys, baseNames, and segment-boundary containment', () => {
    expect(normalizePath('  /home/dev//repo/// ')).toBe('/home/dev/repo');
    expect(normalizePath('/')).toBe('/');
    expect(normalizePath('C:\\Users\\Dev\\Proj\\')).toBe('C:/Users/Dev/Proj');
    expect(normalizePath('C:\\')).toBe('C:/');
    expect(normalizePath('\\\\server\\share\\dir\\')).toBe('//server/share/dir');

    expect(pathKey('C:\\Users\\Dev\\Repo')).toBe('c:/users/dev/repo');
    expect(pathKey('\\\\Server\\Share\\Repo')).toBe('//server/share/repo');
    expect(pathKey('/Home/Dev/Repo')).toBe('/Home/Dev/Repo');

    expect(baseName('/home/dev/repo/')).toBe('repo');
    expect(baseName('/')).toBe('/');

    expect(isPathWithin('/home/dev/repo/sub', '/home/dev/repo')).toBe(true);
    expect(isPathWithin('/home/dev/repo', '/home/dev/repo')).toBe(true);
    expect(isPathWithin('/home/dev/repo-2', '/home/dev/repo')).toBe(false);
    expect(isPathWithin('c:\\work\\proj\\src', 'C:/Work/Proj')).toBe(true);
    expect(isPathWithin('/a', '/')).toBe(true);
    expect(isPathWithin('', '/home')).toBe(false);
  });

  it('expands directory scopes with worktrees while stripping worktrees/key fields', () => {
    const scopes = projectDirectoryScopes([
      {
        key: 'dir-1',
        nodeId: 'n1',
        path: '/repo',
        addedAt: '2026-01-01T00:00:00Z',
        worktrees: ['/repo-worktrees/feat-a', '/repo-worktrees/feat-b'],
      },
      { nodeId: 'n2', path: '/plain' },
    ]);

    expect(scopes).toEqual([
      { nodeId: 'n1', path: '/repo', addedAt: '2026-01-01T00:00:00Z' },
      { nodeId: 'n1', path: '/repo-worktrees/feat-a', addedAt: '2026-01-01T00:00:00Z' },
      { nodeId: 'n1', path: '/repo-worktrees/feat-b', addedAt: '2026-01-01T00:00:00Z' },
      { nodeId: 'n2', path: '/plain' },
    ]);
  });

  it('recognizes worktree layouts from path and prefers node repository metadata when present', () => {
    expect(worktreeFromPath('/home/dev/app/.claude/worktrees/fix-bug/sub')).toEqual({
      kind: 'claude',
      root: '/home/dev/app',
      repoName: 'app',
      label: 'fix-bug',
    });
    expect(worktreeFromPath('C:\\dev\\app\\.claude\\worktrees\\win-wt')).toEqual({
      kind: 'claude',
      root: 'C:\\dev\\app',
      repoName: 'app',
      label: 'win-wt',
    });
    expect(worktreeFromPath('/home/dev/.codex/worktrees/abcd/voice-agent')).toEqual({
      kind: 'codex',
      root: null,
      repoName: 'voice-agent',
      label: 'abcd',
    });
    expect(worktreeFromPath('/home/dev/.cursor/worktrees/voice-agent/w1')).toEqual({
      kind: 'cursor',
      root: null,
      repoName: 'voice-agent',
      label: 'w1',
    });
    expect(worktreeFromPath('/home/dev/codey-worktrees/feat-x')).toEqual({
      kind: 'cloudcli',
      root: '/home/dev/codey',
      repoName: 'codey',
      label: 'feat-x',
    });
    expect(worktreeFromPath('/home/dev/codey')).toBeNull();

    // Repository metadata says not a worktree -> null even if path looks like one
    expect(
      worktreeOf({
        fullPath: '/home/dev/codey-worktrees/feat-x',
        repository: { worktree: false, root: '/home/dev/codey' },
      }),
    ).toBeNull();

    // Repository metadata with explicit git worktree overrides layout
    expect(
      worktreeOf({
        fullPath: '/tmp/custom-wt',
        repository: { worktree: true, root: '/home/dev/main-repo', branch: 'feat/shell' },
      }),
    ).toEqual({
      kind: 'git',
      root: '/home/dev/main-repo',
      repoName: 'main-repo',
      label: 'feat/shell',
    });

    // Deleted worktree (repository: null) falls back to path layout
    expect(worktreeOf({ fullPath: '/home/dev/app/.claude/worktrees/old', repository: null })).toEqual({
      kind: 'claude',
      root: '/home/dev/app',
      repoName: 'app',
      label: 'old',
    });
  });

  it('deduplicates copied conversations across machines and resolves secondary copies', () => {
    expect(isForeignPath('\\home\\dev\\repo')).toBe(true);
    expect(isForeignPath('\\\\server\\share')).toBe(false);
    expect(isForeignPath('C:\\work\\repo')).toBe(false);

    const machines: MachineProjectListing[] = [
      {
        nodeId: 'win-pc',
        projects: [
          {
            projectId: 'p-win',
            fullPath: '\\home\\dev\\repo',
            sessions: [{ id: 's1', provider: 'claude', createdAt: '2026-01-01T00:00:00Z', lastActivity: '2026-01-02T00:00:00Z' }],
          },
        ],
      },
      {
        nodeId: 'linux-box',
        projects: [
          {
            projectId: 'p-lin',
            fullPath: '/home/dev/repo',
            sessions: [
              { id: 's1', provider: 'claude', createdAt: '2026-01-01T01:00:00Z', lastActivity: '2026-01-01T12:00:00Z' },
              { id: 's2', provider: 'codex', createdAt: '2026-01-01T02:00:00Z' },
            ],
          },
        ],
      },
    ];

    // Foreign path on win-pc is hidden even though its createdAt was earlier
    const hidden = sessionCopies(machines);
    expect(hidden.has('win-pc/s1')).toBe(true);
    expect(hidden.has('linux-box/s1')).toBe(false);
    expect(hidden.has('linux-box/s2')).toBe(false);

    const copies = copiesOf(machines, 'linux-box', { id: 's1', provider: 'claude' });
    expect(copies).toHaveLength(1);
    expect(copies[0].nodeId).toBe('win-pc');
  });

  it('merges listings keeping previously loaded older sessions and their descendants', () => {
    const previous: NodeListedProject[] = [
      {
        projectId: 'p1',
        fullPath: '/repo',
        hasMore: true,
        total: 4,
        sessions: [
          { id: 's4', lastActivity: '2026-01-04T00:00:00Z' },
          { id: 's3', lastActivity: '2026-01-03T00:00:00Z' },
          { id: 's2', lastActivity: '2026-01-02T00:00:00Z' },
          { id: 's2-child', parentSessionId: 's2', lastActivity: '2026-01-05T00:00:00Z', outsideListing: true },
        ],
      },
    ];
    const next: NodeListedProject[] = [
      {
        projectId: 'p1',
        fullPath: '/repo',
        hasMore: true,
        total: 3,
        sessions: [
          { id: 's4', lastActivity: '2026-01-04T00:00:00Z' },
          { id: 's3', lastActivity: '2026-01-03T00:00:00Z' },
        ],
      },
    ];

    const merged = mergeListing(previous, next);
    expect(merged[0].sessions?.map((s) => s.id)).toEqual(['s4', 's3', 's2', 's2-child']);
    // 3 non-outsideListing sessions === total(3), so hasMore becomes false
    expect(merged[0].hasMore).toBe(false);
  });

  it('groups main checkouts with their worktrees, sorts group sessions, and picks member path', () => {
    const projects: NodeListedProject[] = [
      {
        projectId: 'main',
        fullPath: '/home/dev/app',
        displayName: 'App',
        sessions: [{ id: 's-old', lastActivity: '2026-01-01T00:00:00Z' }],
      },
      {
        projectId: 'wt-claude',
        fullPath: '/home/dev/app/.claude/worktrees/fix-1',
        isStarred: true,
        sessions: [{ id: 's-new', lastActivity: '2026-01-03T00:00:00Z' }],
      },
      {
        projectId: 'wt-codex',
        fullPath: '/home/dev/.codex/worktrees/abc/app',
        sessions: [{ id: 's-mid', lastActivity: '2026-01-02T00:00:00Z' }],
      },
      {
        projectId: 'wt-orphan',
        fullPath: '/home/dev/.cursor/worktrees/solo/xyz',
        sessions: [],
      },
    ];

    const groups = groupRepositories(projects);
    expect(groups).toHaveLength(2);
    expect(groups[0].name).toBe('App');
    expect(groups[0].isStarred).toBe(true);
    expect(groups[0].entries).toHaveLength(3);
    expect(memberPathForGroup(groups[0])).toBe('/home/dev/app');
    expect(groupSessions(groups[0]).map((item) => item.session.id)).toEqual(['s-new', 's-mid', 's-old']);

    expect(groups[1].root).toBeNull();
    expect(memberPathForGroup(groups[1])).toBe('/home/dev/.cursor/worktrees/solo/xyz');
  });

  it('arranges items with saved drag order and moves keys cleanly', () => {
    const items = [
      { id: 'c', score: 3 },
      { id: 'a', score: 1 },
      { id: 'b', score: 2 },
      { id: 'd', score: 4 },
    ];
    const arranged = arrange(items, (x) => x.id, (l, r) => l.score - r.score, ['d', 'b']);
    expect(arranged.map((x) => x.id)).toEqual(['a', 'c', 'd', 'b']);

    expect(moveKey(['a', 'b', 'c'], 'c', 'a')).toEqual(['c', 'a', 'b']);
    expect(moveKey(['a', 'b', 'c'], 'a', 'b', true)).toEqual(['b', 'a', 'c']);
    expect(moveKey(['a', 'b', 'c'], 'a', 'b', false)).toBeNull();
    expect(moveKey(['a', 'b'], 'missing', 'a')).toBeNull();
  });

  it('builds session trees with orphan promotion, cycle breaking, filtering, and pin helpers', () => {
    expect(splitSessionKey(sessionKey('node-1', 'sub/id'))).toEqual({ nodeId: 'node-1', sessionId: 'sub/id' });

    const rows = [
      { node: { id: 'n1' }, session: { id: 'root', parentSessionId: null } },
      { node: { id: 'n1' }, session: { id: 'child', parentSessionId: 'root' } },
      { node: { id: 'n1' }, session: { id: 'grandchild', parentSessionId: 'child' } },
      { node: { id: 'n1' }, session: { id: 'orphan', parentSessionId: 'missing' } },
      // Cycle between cyc-a <-> cyc-b
      { node: { id: 'n1' }, session: { id: 'cyc-a', parentSessionId: 'cyc-b' } },
      { node: { id: 'n1' }, session: { id: 'cyc-b', parentSessionId: 'cyc-a' } },
    ];

    const fullTree = buildSessionTree(rows);
    expect(fullTree.map((node) => node.key)).toEqual(['n1/root', 'n1/orphan', 'n1/cyc-b']);
    expect(fullTree[0].children[0].key).toBe('n1/child');
    expect(fullTree[0].children[0].children[0].depth).toBe(2);
    // Both cycle members survive without infinite recursion
    expect(fullTree[2].children.map((node) => node.key)).toEqual(['n1/cyc-a']);

    // Filter matching only grandchild preserves ancestor chain
    const filtered = buildSessionTree(rows, { matches: (row) => row.session.id === 'grandchild' });
    expect(filtered).toHaveLength(1);
    expect(filtered[0].key).toBe('n1/root');
    expect(filtered[0].children[0].children[0].key).toBe('n1/grandchild');

    // Pin placement and transitive pinnedRows
    expect(placePins(['k1', 'k2', 'k3'], ['k3'], { before: 'k2' })).toEqual(['k1', 'k3', 'k2']);
    expect(placePins(['k1', 'k2', 'k3'], ['k1'], { after: 'k2' })).toEqual(['k2', 'k1', 'k3']);
    expect(placePins(['k1', 'k2'], ['k3'])).toEqual(['k3', 'k1', 'k2']);

    const pinned = pinnedRows(['n1/root'], rows);
    expect(pinned.map((row) => row.session.id)).toEqual(['root', 'child', 'grandchild']);
  });

  it('picks claimingDirectory by deepest held directory or earliest fallback', () => {
    const dirs = [
      { projectId: 'p-root', nodeId: 'n1', path: '/home/dev', addedAt: '2026-01-01T00:00:00Z' },
      { projectId: 'p-deep', nodeId: 'n1', path: '/home/dev/app', addedAt: '2026-01-02T00:00:00Z' },
      { projectId: 'p-late', nodeId: 'n1', path: '/home/dev/app/sub', addedAt: '2026-01-10T00:00:00Z' },
    ];

    // Session started on Jan 5 -> held by p-root and p-deep -> deepest (p-deep) wins
    expect(
      claimingDirectory({ nodeId: 'n1', path: '/home/dev/app/sub/x', time: '2026-01-05T00:00:00Z' }, dirs)?.projectId,
    ).toBe('p-deep');

    // Session started before any directory was added -> earliest added (p-root) wins
    expect(
      claimingDirectory({ nodeId: 'n1', path: '/home/dev/app', time: '2025-12-01T00:00:00Z' }, dirs)?.projectId,
    ).toBe('p-root');

    expect(claimingDirectory({ nodeId: 'n2', path: '/home/dev/app' }, dirs)).toBeNull();
  });

  it('merges running entries, computes sessionState, and serializes/merges seen records', () => {
    const running = runningEntries([
      { sessionId: 's1', background: true },
      { sessionId: 's1', waitingForUser: true, waitingKind: 'permission' },
      { sessionId: '' },
    ]);
    expect(running.size).toBe(1);
    expect(running.get('s1')).toMatchObject({ background: true, waitingForUser: true });

    expect(sessionState({ entry: { sessionId: 's1', waitingForUser: true }, seenAt: 1000 })).toBe('waiting');
    expect(sessionState({ entry: { sessionId: 's1', background: true }, seenAt: 1000 })).toBe('background');
    expect(sessionState({ entry: { sessionId: 's1' }, seenAt: 1000 })).toBe('running');
    expect(sessionState({ viewing: true, listed: true, lastListedAt: 9999, seenAt: 1000 })).toBe('');
    expect(sessionState({ listed: true, lastListedAt: 1001, seenAt: 1000 })).toBe('done');
    expect(sessionState({ activityAt: 1000 + ACTIVITY_CLOCK_SLACK_MS, seenAt: 1000 })).toBe('');
    expect(sessionState({ activityAt: 1000 + ACTIVITY_CLOCK_SLACK_MS + 1, seenAt: 1000 })).toBe('done');

    const fallback = readSeenRecord('invalid json', 5000);
    expect(fallback.since).toBe(5000);
    expect(fallback.at.size).toBe(0);

    const parsed = readSeenRecord(serializeSeenRecord({ since: 100, at: new Map([['n1/s1', 200]]) }), 999);
    expect(parsed.since).toBe(100);
    expect(parsed.at.get('n1/s1')).toBe(200);

    const largeMap = new Map<string, number>();
    for (let i = 0; i < SEEN_LIMIT + 20; i += 1) {
      largeMap.set(`n1/s-${i}`, i + 1);
    }
    const merged = mergeSeenRecords(
      { since: 200, at: largeMap },
      { since: 100, at: new Map([['n1/s-0', 999_999]]) },
    );
    expect(merged.since).toBe(100);
    expect(merged.at.size).toBe(SEEN_LIMIT);
    expect(merged.at.get('n1/s-0')).toBe(999_999);
  });
});

describe('overviewModel', () => {
  it('validates overview tabs with admin gating and classifies activity groups & cards', () => {
    expect(readOverviewTab('usage')).toBe('usage');
    expect(readOverviewTab('admin', { admin: false })).toBe('sessions');
    expect(readOverviewTab('admin', { admin: true })).toBe('admin');
    expect(readOverviewTab('unknown')).toBe('sessions');

    const now = Date.UTC(2026, 5, 15, 12, 0, 0);
    const waitingEntry: OverviewActivityEntry = {
      nodeId: 'n1',
      sessionId: 's-wait',
      state: 'waiting',
      waitingKind: 'permission',
      since: now - 120_000,
    };
    const failedEntry: OverviewActivityEntry = {
      nodeId: 'n1',
      sessionId: 's-fail',
      state: 'idle',
      outcome: 'failed',
      turnEndedAt: now - 60_000,
      readAt: 0,
    };
    const unreadEntry: OverviewActivityEntry = {
      nodeId: 'n1',
      sessionId: 's-unread',
      state: 'idle',
      outcome: 'completed',
      turnEndedAt: now - 30_000,
      readAt: 0,
    };
    const runningEntry: OverviewActivityEntry = {
      nodeId: 'n1',
      sessionId: 's-run',
      state: 'running',
      since: now - 3_600_000,
    };
    const bgEntry: OverviewActivityEntry = {
      nodeId: 'n1',
      sessionId: 's-bg',
      state: 'background',
      turnEndedAt: now - 120_000,
      readAt: now,
    };

    expect(activityGroup(waitingEntry)).toBe('waiting');
    expect(cardState(waitingEntry, 'waiting')).toBe('waiting');
    expect(activityGroup(failedEntry)).toBe('waiting');
    expect(cardState(failedEntry, 'waiting')).toBe('failed');
    expect(activityGroup(unreadEntry)).toBe('unread');
    expect(activityGroup(unreadEntry, { viewing: true })).toBe('idle');
    expect(sidebarState('unread')).toBe('done');
    expect(sidebarState('idle')).toBe('');

    expect(activityTime({ since: 10, lastActivity: 50, turnEndedAt: 30 })).toBe(50);
    expect(durationText(30_000)).toBe('不到 1 分钟');
    expect(durationText(12 * 60_000)).toBe('12 分钟');
    expect(durationText(3 * 3_600_000)).toBe('3 小时');
    expect(durationText(48 * 3_600_000)).toBe('2 天');

    expect(compactTime(0, now)).toBe('');
    expect(compactTime(now - 20_000, now)).toBe('刚刚');
    expect(compactTime(now - 6 * 60_000, now)).toBe('6m');
    expect(compactTime(now - 2 * 3_600_000, now)).toBe('2h');
    expect(compactTime(now - 2 * 86_400_000, now)).toBe('2d');
    expect(compactTime(now - 10 * 86_400_000, now)).toMatch(/^\d+\/\d+$/);

    expect(activityText(waitingEntry, 'waiting', now)).toBe('等了 2 分钟');
    expect(activityText(failedEntry, 'waiting', now)).toBe('1 分钟前出错');
    expect(activityText(runningEntry, 'running', now)).toBe('运行了 1 小时');
    expect(activityText(bgEntry, 'background', now)).toBe('2 分钟前回合结束，后台还在跑');

    expect(groupDetail(waitingEntry, 'waiting')).toBe('等待你确认权限');
    expect(groupDetail(failedEntry, 'waiting')).toBe('上一回合出错');
    expect(groupDetail({ ...unreadEntry, outcome: 'interrupted' }, 'unread')).toBe('上次打开后回合被中断');

    const grouped = groupActivity([waitingEntry, failedEntry, unreadEntry, runningEntry, bgEntry]);
    expect(attentionCounts(grouped)).toEqual({ waiting: 2, unread: 1 });
    expect(grouped.waiting.map((e) => e.sessionId)).toEqual(['s-wait', 's-fail']);

    const cards = projectCards(
      [runningEntry, unreadEntry, waitingEntry],
      (_nodeId, sessionId) => (sessionId === 's-wait' ? 'p-urgent' : sessionId === 's-unread' ? 'p-unread' : 'p-run'),
    );
    expect(cards.map((c) => c.projectId)).toEqual(['p-urgent', 'p-unread', 'p-run']);

    const reads = seenRecordReads(
      { since: 1, at: new Map([['n1/s1', 500], ['n2/s2', 600], ['n1/bad', 0]]) },
      new Set(['n1']),
    );
    expect(reads).toEqual([{ nodeId: 'n1', sessionId: 's1', at: 500 }]);
  });
});

describe('projectModel', () => {
  it('resolves project tabs including automations and legacy aliases, tasks, resources, and memory sections', () => {
    expect(readTab('automations')).toBe('automations');
    expect(readTab('resources')).toBe('memory');
    expect(readTab('tasks')).toBe('ado');
    expect(readTab('invalid')).toBe('sessions');

    expect(taskState({ status: 'draft' }, { state: 'waiting' })).toBe('draft');
    expect(taskState({ status: 'active' }, { state: 'waiting' })).toBe('waiting');
    expect(taskState({ status: 'active' }, { state: 'idle', outcome: 'failed' })).toBe('waiting');
    expect(taskState({ status: 'active' }, { state: 'idle', turnEndedAt: 100 })).toBe('review');
    expect(taskState({ status: 'active' }, { state: 'running' })).toBe('active');

    const t1: ProjectTaskLike = { status: 'active', updatedAt: 10, session: { nodeId: 'n1', sessionId: 's1' } };
    const t2: ProjectTaskLike = { status: 'done', updatedAt: 20, session: null };
    const rows = [
      { task: t2, state: 'done' as const },
      { task: t1, state: 'waiting' as const },
    ];
    expect(sortTasks(rows).map((r) => r.state)).toEqual(['waiting', 'done']);
    expect(filterTasks(rows, 'open')).toHaveLength(1);
    expect(filterTasks(rows, 'done')).toHaveLength(1);
    expect(filterTasks(rows, 'all')).toHaveLength(2);
    expect(tasksBySession([t1, t2]).get('n1/s1')).toBe(t1);

    expect(memoryKindGroup('fact')).toBe('environment');
    expect(memoryKindGroup('rule')).toBe('decision');
    expect(memoryKindGroup('experience')).toBe('experience');
    expect(memoryKindGroup('unknown-kind')).toBe('environment');

    expect(memoryMode({ source: 'user' })).toBe('manual');
    expect(memoryMode({ source: 'resource:doc-1' })).toBe('manual');
    expect(memoryMode({ source: 'session:n1/s1' })).toBe('auto');
    expect(memoryMode({ mode: 'auto', source: 'user' })).toBe('auto');

    expect(memorySource('user')).toEqual({ label: '你写的', session: null });
    expect(memorySource('coordinator')).toEqual({ label: '项目牛马提议', session: null });
    expect(memorySource('session:node-a/sess-42')).toEqual({
      label: '会话自动总结',
      session: { nodeId: 'node-a', sessionId: 'sess-42' },
    });

    const sections = memorySections([
      { kind: 'rule', state: 'adopted', updatedAt: 20 },
      { kind: 'fact', state: 'adopted', updatedAt: 10 },
      { kind: 'experience', state: 'adopted', archived: true, updatedAt: 30 },
      { kind: 'decision', state: 'candidate', updatedAt: 40 },
      { kind: 'environment', state: 'invalidated', updatedAt: 5 },
    ]);
    expect(sections.candidates).toHaveLength(1);
    expect(sections.adopted.map((g) => g.kind)).toEqual(['environment', 'decision']);
    expect(sections.archived).toHaveLength(1);
    expect(sections.invalidated).toHaveLength(1);

    const groupedResources = resourcesByKind([
      { kind: 'rule', title: 'B' },
      { kind: 'environment', title: 'Staging' },
      { kind: 'rule', title: 'A' },
    ]);
    expect(groupedResources.map((g) => g.kind)).toEqual(['environment', 'rule']);
    expect(groupedResources[1].entries.map((e) => e.title)).toEqual(['A', 'B']);
  });
});

describe('projectHomeModel', () => {
  it('validates project homes, canonicalizes repo URLs across providers, and parses repo lines', () => {
    expect(readProjectHome('~/voice-agent/')).toBe('voice-agent');
    expect(readProjectHome('  work\\team\\proj  ')).toBe('work/team/proj');
    expect(readProjectHome('   ')).toBeNull();
    expect(() => readProjectHome('.hidden')).toThrow();
    expect(() => readProjectHome('a/b/c/d/e')).toThrow();
    expect(() => readProjectHome(123)).toThrow();

    expect(repoProvider('https://github.com/org/repo.git')).toBe('github');
    expect(repoProvider('git@ssh.dev.azure.com:v3/MyOrg/MyProj/MyRepo')).toBe('ado');
    expect(repoProvider('https://myorg.visualstudio.com/MyProj/_git/MyRepo')).toBe('ado');
    expect(repoProvider('https://gitlab.example.com/team/app.git')).toBe('git');
    expect(repoProviderLabel('https://dev.azure.com/o/p/_git/r')).toBe('ADO');

    // Canonical identity matches across HTTPS / SSH / SCP
    expect(repoKey('https://github.com/Org/Repo.git')).toBe('github:org/repo');
    expect(repoKey('git@github.com:org/repo')).toBe('github:org/repo');
    expect(repoKey('https://dev.azure.com/MyOrg/MyProj/_git/MyRepo')).toBe('ado:myorg/myproj/myrepo');
    expect(repoKey('git@ssh.dev.azure.com:v3/MyOrg/MyProj/MyRepo')).toBe('ado:myorg/myproj/myrepo');
    expect(repoKey('https://myorg.visualstudio.com/MyProj/_git/MyRepo')).toBe('ado:myorg/myproj/myrepo');
    expect(repoNameFromUrl('https://github.com/org/my%20repo.git')).toBe('my-repo');

    const parsed = parseRepoLines(`
      # comment line
      https://github.com/org/alpha.git
      git@github.com:org/beta.git custom-beta # inline comment
    `);
    const normalized = readProjectRepos(parsed);
    expect(normalized).toEqual([
      { name: 'alpha', url: 'https://github.com/org/alpha.git' },
      { name: 'custom-beta', url: 'git@github.com:org/beta.git' },
    ]);
    expect(repoLines(normalized)).toBe('https://github.com/org/alpha.git\ngit@github.com:org/beta.git custom-beta');

    expect(() =>
      readProjectRepos([
        { url: 'https://github.com/org/alpha.git' },
        { url: 'git@github.com:org/alpha.git', name: 'alpha-copy' },
      ]),
    ).toThrow('仓库重复');
  });

  it('resolves work/intake directories, branch prefixes, task names/branches, and machine status summaries', () => {
    expect(isHomeDirectory('voice-agent', '/home/dev/voice-agent')).toBe(true);
    expect(isHomeDirectory('voice-agent', '/voice-agent')).toBe(false);
    expect(homeRepoPath('C:\\Users\\dev\\voice-agent\\', 'api')).toBe('C:\\Users\\dev\\voice-agent\\api');

    const project: ProjectHomeLike = {
      home: 'voice-agent',
      branchPrefix: 'zhn/',
      repos: [{ name: 'api', url: 'https://github.com/org/api.git' }],
      directories: [
        { nodeId: 'n1', path: '/home/dev/voice-agent', addedAt: '2026-01-01T00:00:00Z' },
        { nodeId: 'n1', path: '/home/dev/legacy/api', addedAt: '2025-12-01T00:00:00Z' },
        { nodeId: 'n2', path: '/srv/other' },
      ],
    };

    expect(homeDirectories(project).get('n1')?.path).toBe('/home/dev/voice-agent');
    expect(projectMachineIds(project, ['n3'])).toEqual(['n1', 'n2', 'n3']);
    expect(isRepoHome(project, '/home/dev/voice-agent')).toBe(true);

    const workDirs = workDirectories(project);
    expect(workDirs.map((d) => `${d.nodeId}:${d.path}`)).toEqual([
      'n1:/home/dev/voice-agent',
      'n1:/home/dev/voice-agent/api',
      'n1:/home/dev/legacy/api',
      'n2:/srv/other',
    ]);

    const intake = intakeDirectories(project);
    expect(intake.map((d) => `${d.nodeId}:${d.path}`)).toEqual(['n1:/home/dev/voice-agent/api', 'n2:/srv/other']);
    expect(intake[0].formerly?.map((d) => d.path)).toEqual(['/home/dev/legacy/api']);

    expect(readBranchPrefix('users/zhn')).toBe('users/zhn/');
    expect(readBranchPrefix('  ')).toBeNull();
    expect(() => readBranchPrefix('bad.lock/x')).toThrow();
    expect(branchPrefix(null)).toBe(DEFAULT_BRANCH_PREFIX);

    expect(taskName(42)).toBe('codey-task-0042');
    expect(autoTaskName(7)).toBe('codey-auto-0007');
    expect(adoTaskName(42013)).toBe('codey-ado-42013');
    expect(taskBranch(project, 'codey-task-0042')).toBe('zhn/task-0042');
    expect(taskBranch(project, 'codey-auto-0007')).toBe('zhn/auto-0007');
    expect(taskBranch(project, 'codey-ado-42013')).toBe('zhn/wi-42013');
    expect(() => taskBranch(project, 'invalid')).toThrow();

    expect(isTaskPath('/home/dev/voice-agent/tasks/codey-auto-0007')).toBe(true);
    expect(isTaskPath('/home/dev/voice-agent/api')).toBe(false);
    expect(taskHome(project, { nodeId: 'n1', path: '/home/dev/voice-agent/api' })?.path).toBe('/home/dev/voice-agent');
    expect(taskHome(project, { nodeId: 'n2', path: '/srv/other' })).toBeNull();

    expect(
      deepestChoice(
        [
          { nodeId: 'n1', path: '/home/dev/voice-agent' },
          { nodeId: 'n1', path: '/home/dev/voice-agent/api' },
          { nodeId: 'n1', path: '/home/dev/voice-agent/api', task: true },
        ],
        'n1',
        ['/home/dev/voice-agent/api/src'],
      ),
    ).toBe(1);

    const summaryCloning = homeMachineSummary({
      repos: [{ name: 'api', url: 'https://github.com/org/api.git' }],
      status: { exists: true, repos: [{ name: 'api', state: 'cloning', progress: '40%' }] },
      registered: true,
    });
    expect(summaryCloning).toMatchObject({ tone: 'busy', action: null });
    expect(summaryCloning.text).toContain('40%');

    const summaryMissing = homeMachineSummary({
      repos: [{ name: 'api', url: 'https://github.com/org/api.git' }],
      status: { exists: true, repos: [{ name: 'api', state: 'missing' }] },
      registered: true,
    });
    expect(summaryMissing).toMatchObject({ tone: 'pending', action: '补齐' });

    const summaryMismatch = homeMachineSummary({
      repos: [{ name: 'api', url: 'https://github.com/org/api.git' }],
      status: {
        exists: true,
        repos: [{ name: 'api', state: 'ready', remote: 'https://github.com/other/api.git' }],
      },
      registered: true,
    });
    expect(summaryMismatch.tone).toBe('error');
    expect(summaryMismatch.text).toContain('origin 不是配置的仓库');
  });
});

describe('adoModel', () => {
  it('parses dev.azure.com, legacy visualstudio.com, and scoped numeric work item IDs while rejecting unsafe inputs', () => {
    const queryId = '12345678-1234-1234-1234-1234567890ab';
    const q = readAdoTarget(`https://dev.azure.com/MyOrg/My%20Proj/_queries/query/${queryId.toUpperCase()}`);
    expect(q).toEqual({
      organization: 'myorg',
      project: 'My Proj',
      kind: 'query',
      id: queryId,
      url: `https://dev.azure.com/myorg/My%20Proj/_queries/query/${queryId}`,
    });

    const legacyItem = readAdoTarget('https://MyOrg.visualstudio.com/DefaultCollection/Voice/_workitems/edit/42013');
    expect(legacyItem).toEqual({
      organization: 'myorg',
      project: 'Voice',
      kind: 'item',
      id: '42013',
      url: 'https://dev.azure.com/myorg/Voice/_workitems/edit/42013',
    });

    const numericWithScope = readAdoTarget('98765', legacyItem.url);
    expect(numericWithScope.id).toBe('98765');
    expect(numericWithScope.organization).toBe('myorg');

    expect(() => readAdoTarget('98765')).toThrow();
    expect(() =>
      readAdoTarget(`https://dev.azure.com/MyOrg/Voice/_queries/query/${queryId}?tempQueryId=abc`),
    ).toThrow('临时查询');
    expect(() => readAdoTarget('http://dev.azure.com/MyOrg/Voice/_workitems/edit/123')).toThrow();
    expect(() => readAdoTarget('https://evil.example.com/MyOrg/Voice/_workitems/edit/123')).toThrow();
    expect(() => readAdoTarget('https://dev.azure.com/MyOrg/Voice/_workitems/edit/9999999999')).toThrow();

    expect(adoScopes([{ url: legacyItem.url }, { url: numericWithScope.url }, { url: q.url }])).toHaveLength(2);
  });

  it('flattens flat and tree ADO query results safely even with cycles', () => {
    expect(adoRows({ queryType: 'flat', items: [{ id: 1 }, { id: 2 }] })).toEqual([
      { item: { id: 1 }, depth: 0 },
      { item: { id: 2 }, depth: 0 },
    ]);

    const tree = adoRows({
      queryType: 'tree',
      items: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }],
      relations: [
        { sourceId: null, targetId: 1 },
        { sourceId: 1, targetId: 2 },
        { sourceId: 2, targetId: 3 },
        // Cycle between 4 <-> 5
        { sourceId: 4, targetId: 5 },
        { sourceId: 5, targetId: 4 },
      ],
    });
    expect(tree.map((r) => [r.item.id, r.depth])).toEqual([
      [1, 0],
      [2, 1],
      [3, 2],
      [4, 0],
      [5, 1],
    ]);
  });
});

describe('usageModel', () => {
  it('formats numbers/costs/efforts and aggregates multi-machine usage, quotas, events, and grouped rows', () => {
    expect(formatExact(12345)).toContain('12,345');
    expect(formatCompact(999)).toBe('999');
    expect(formatPercent(42.0)).toBe('42%');
    expect(formatPercent(42.34)).toBe('42.3%');
    expect(formatCosts([])).toBe('—');
    expect(formatCosts([{ currency: 'USD', amount: 1.5 }])).toContain('1.5');
    expect(formatEffort('high')).toBe('高');
    expect(formatEffort(null)).toBe('—');
    expect(formatDateTime(0)).toBe('—');
    expect(formatDateTime(Date.UTC(2026, 0, 15, 8, 30, 0))).not.toBe('—');

    const tA = readTotals({ input_tokens: 100, output_tokens: 50, total_tokens: 150, request_count: 2, costs: [{ currency: 'USD', amount: 0.25 }] });
    const tB = readTotals({ input_tokens: 200, output_tokens: 100, total_tokens: 300, request_count: 3, costs: [{ currency: 'USD', amount: 0.75 }, { currency: 'CNY', amount: 5 }] });
    const summed = addTotals(readTotals(tA), tB);
    expect(summed.total_tokens).toBe(450);
    expect(summed.costs).toEqual([
      { currency: 'USD', amount: 1 },
      { currency: 'CNY', amount: 5 },
    ]);

    const usage1 = readMachineUsage({
      usage: {
        totals: { total_tokens: 1000, request_count: 5 },
        byModel: [{ model: 'claude-sonnet', total_tokens: 1000, request_count: 5 }],
      },
      daily: { days: [{ date: '2026-01-02', totals: { total_tokens: 1000 } }] },
      sessions: {
        truncated: true,
        sessions: [
          { session_id: 's1', totals: { total_tokens: 600 } },
          { session_id: null, totals: { total_tokens: 100 } },
        ],
      },
    });
    const usage2 = readMachineUsage({
      usage: {
        totals: { total_tokens: 500, request_count: 2 },
        byModel: [{ model: 'claude-sonnet', total_tokens: 500, request_count: 2 }],
      },
      daily: { days: [{ date: '2026-01-01', totals: { total_tokens: 500 } }] },
      sessions: null,
    });

    const quota1 = readQuota({
      login: 'alice',
      copilot_plan: 'enterprise',
      quota_reset_date_utc: '2026-02-01',
      quota_snapshots: {
        premium_interactions: { percent_remaining: 120, remaining: 300, entitlement: 300 },
      },
    });
    const quota2 = readQuota({
      login: 'alice',
      quota_snapshots: {
        premium_interactions: { percent_remaining: 80, remaining: 240, entitlement: 300 },
      },
    });
    expect(quota1?.quotas[0].percentRemaining).toBe(100);
    expect(readQuota({})).toBeNull();

    const events1 = readEvents(
      { events: [{ id: 'e1', created_at_ms: 100, model: 'gpt-5', reasoning_effort: 'HIGH', total_tokens: 10 }] },
      { nodeId: 'n1', name: 'Linux' },
    );
    const events2 = readEvents(
      [{ id: 'e2', created_at_ms: 200, model: 'claude', reasoningEffort: 'bad effort!', total_tokens: 20 }],
      { nodeId: 'n2', name: 'Mac' },
    );
    expect(events1[0].reasoningEffort).toBe('high');
    expect(events2[0].reasoningEffort).toBeNull();
    expect(mergeEvents([{ events: events1 }, { events: events2 }]).map((e) => e.id)).toEqual(['n2:e2', 'n1:e1']);

    const machines: UsageMachineRecord[] = [
      { nodeId: 'n1', name: 'Linux', usage: usage1, quota: quota1, events: events1 },
      { nodeId: 'n2', name: 'Mac', usage: usage2, quota: quota2, events: events2, scopeErrors: { events: 'timeout' } },
    ];

    const merged = mergeUsage(machines);
    expect(merged.totals.total_tokens).toBe(1500);
    expect(merged.days.map((d) => d.date)).toEqual(['2026-01-01', '2026-01-02']);
    expect(merged.byModel[0].totals.total_tokens).toBe(1500);

    const accounts = quotaAccounts(machines);
    expect(accounts).toHaveLength(1);
    expect(accounts[0].consistent).toBe(false);
    expect(accounts[0].machines).toEqual(['Linux', 'Mac']);

    expect(filterUsageMachines(machines, ['n1']).map((m) => m.nodeId)).toEqual(['n1']);
    expect(filterUsageMachines(machines, ['missing']).map((m) => m.nodeId)).toEqual(['n1', 'n2']);
    expect(toggleSelectedNode(['n1', 'n2'], null, 'n1')).toEqual(['n2']);
    expect(toggleSelectedNode(['n1', 'n2'], ['n2'], 'n1')).toBeNull();
    expect(toggleSelectedNode(['n1', 'n2'], ['n2'], 'n2')).toEqual(['n2']);

    expect(machineUsageStatus(machines[0]).status).toBe('online');
    expect(machineUsageStatus(machines[1]).status).toBe('partial');
    expect(machineUsageStatus({ nodeId: 'n3', name: 'Down', error: 'unreachable' }).status).toBe('offline');
    expect(machineUsageStatus({ nodeId: 'n4', name: 'Boot', loading: true }).status).toBe('loading');

    const bySession = usageRows(machines, 'session', {
      lookup: (nodeId, sid) => (nodeId === 'n1' && sid === 's1' ? { key: 'n1/s1', title: 'Main Chat', projectId: 'p1' } : null),
      projectName: () => 'Voice',
    });
    // Expect s1 (600), unsupported n2 (500), truncated remainder (300), unknown n1 (100)
    expect(bySession.map((r) => [r.key, r.totals.total_tokens])).toEqual([
      ['n1/s1', 600],
      ['unsupported:n2', 500],
      ['rest:n1', 300],
      ['unknown:n1', 100],
    ]);

    const byProject = usageRows(machines, 'project', {
      lookup: (nodeId, sid) => (nodeId === 'n1' && sid === 's1' ? { key: 'n1/s1', title: 'Main Chat', projectId: 'p1' } : null),
      projectName: () => 'Voice',
    });
    expect(byProject.find((r) => r.key === 'project:p1')?.totals.total_tokens).toBe(600);
    expect(byProject.find((r) => r.key === 'project:rest')?.totals.total_tokens).toBe(300);
  });
});

describe('directoryRules', () => {
  it('serializes directory bodies, merges entries preserving order, and discovers worktrees with graceful fallback', async () => {
    expect(
      projectDirectoryBody([
        { nodeId: 'n1', path: '/repo', worktrees: ['/wt1'], extra: 'ignored' },
        { nodeId: 'n2', path: '/plain' },
      ]),
    ).toEqual([
      { nodeId: 'n1', path: '/repo', worktrees: ['/wt1'] },
      { nodeId: 'n2', path: '/plain' },
    ]);

    const merged = mergeProjectDirectories(
      [{ nodeId: 'n1', path: 'C:\\Work\\Repo', worktrees: ['C:\\wt-old'] }],
      [
        { nodeId: 'n1', path: 'c:/work/repo', worktrees: ['C:\\wt-new'] },
        { nodeId: 'n2', path: '/srv/app' },
      ],
    );
    expect(merged).toEqual([
      { nodeId: 'n1', path: 'C:\\Work\\Repo', worktrees: ['C:\\wt-new'] },
      { nodeId: 'n2', path: '/srv/app' },
    ]);

    const tooMany = Array.from({ length: 65 }, (_, i) => ({ nodeId: 'n1', path: `/dir-${i}` }));
    expect(() => mergeProjectDirectories([], tooMany)).toThrow('最多 64 个目录');

    const discovered = await discoverDirectoryAddition(
      { nodeId: 'n1', path: '/home/dev/repo' },
      async () => [
        '/home/dev/repo',
        '/home/dev/repo-worktrees/feat-a',
        '/home/dev/repo-worktrees/feat-a/',
        'relative/path',
        ' /leading-space',
        '/bad\u0000path',
      ],
    );
    expect(discovered.warning).toBe('');
    expect(discovered.directories).toEqual([
      { nodeId: 'n1', path: '/home/dev/repo', worktrees: ['/home/dev/repo-worktrees/feat-a'] },
    ]);

    const failed = await discoverDirectoryAddition(
      { nodeId: 'n1', path: '/home/dev/repo' },
      async () => {
        throw new Error('offline');
      },
    );
    expect(failed.directories).toEqual([{ nodeId: 'n1', path: '/home/dev/repo' }]);
    expect(failed.warning).toContain('offline');
  });
});

describe('projectFileRoots', () => {
  it('collects explicit folders, linked worktrees, nested git repositories, and current fallback deduplicated by nodeId:pathKey', () => {
    const roots = projectFileRoots({
      directories: [
        {
          nodeId: 'n1',
          path: '/home/dev/workspace',
          worktrees: ['/home/dev/external-wt'],
        },
      ],
      machines: [
        {
          nodeId: 'n1',
          name: 'Linux GPU',
          basePath: '/cloudcli/n1/',
          available: true,
          projects: [
            {
              projectId: 'proj-api',
              fullPath: '/home/dev/workspace/api',
              displayName: 'API Repo',
              repository: { worktree: false, checkout: '/home/dev/workspace/api', branch: 'main' },
            },
            {
              projectId: 'proj-wt',
              fullPath: '/home/dev/workspace/api/.claude/worktrees/feat-1',
              repository: {
                worktree: true,
                root: '/home/dev/workspace/api',
                checkout: '/home/dev/workspace/api/.claude/worktrees/feat-1',
                branch: 'feat/1',
              },
            },
          ],
        },
      ],
      current: { nodeId: 'n2', path: '/tmp/scratch' },
    });

    expect(roots.map((r) => [r.id, r.kind, r.branch, r.available])).toEqual([
      ['n1:/home/dev/workspace', 'folder', '', true],
      ['n1:/home/dev/external-wt', 'worktree', '', true],
      ['n1:/home/dev/workspace/api', 'repository', 'main', true],
      ['n1:/home/dev/workspace/api/.claude/worktrees/feat-1', 'worktree', 'feat/1', true],
      ['n2:/tmp/scratch', 'folder', '', false],
    ]);
    expect(roots[2].name).toBe('API Repo');
    expect(roots[2].machine).toBe('Linux GPU');
  });
});

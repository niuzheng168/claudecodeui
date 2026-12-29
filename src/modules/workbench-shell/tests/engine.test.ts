import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { activityGroup } from '@/modules/workbench-shell/model';
import {
  NODE_A,
  NODE_B,
  Refusal,
  createEngineFixture,
  listedProject,
} from '@/modules/workbench-shell/tests/engineFixture';

type Fixture = ReturnType<typeof createEngineFixture>;

const project = (id: string, name: string, directories: unknown[] = [], extra: Record<string, unknown> = {}) =>
  ({ id, name, directories, ...extra });

let fixture: Fixture | null = null;
const open = async (options: Parameters<typeof createEngineFixture>[0]) => {
  fixture = createEngineFixture(options);
  await fixture.start();
  return fixture;
};

beforeEach(() => window.localStorage.clear());
afterEach(() => {
  fixture?.stop();
  fixture = null;
});

describe('what the page lists', () => {
  it('shows only sessions a machine lists, each with its title, never one the Portal just knows the place of', async () => {
    const { state } = await open({
      portal: {
        'GET /api/workbench/projects': {
          projects: [project('p-1', 'codey')],
          // Placed long ago, archived since: no machine lists it any more.
          sessions: [
            { nodeId: NODE_A, sessionId: 's-1', projectId: 'p-1' },
            { nodeId: NODE_A, sessionId: 'd2a9d3f0-0000-4000-8000-000000000000', projectId: 'p-1' },
          ],
        },
      },
      machines: {
        [NODE_A]: {
          'GET /api/projects': [listedProject('dir-1', '/home/me/codey', [
            { id: 's-1', summary: 'Fix the sidebar' }, { id: 's-2', name: 'Named' }, { id: 's-3' },
          ])],
        },
      },
    });

    const { sessionsByKey, sessionKeys } = state();
    expect(sessionKeys).toHaveLength(3);
    expect(Object.values(sessionsByKey).map((session) => session.title)).toEqual(['Fix the sidebar', 'Named', '未命名会话']);
    expect(sessionsByKey[`${NODE_A}/s-1`]).toMatchObject({
      projectId: 'p-1', nodeProjectId: 'dir-1', path: '/home/me/codey', provider: 'codex', repositoryName: 'codey',
    });
  });

  it('files sessions by the project directories and tells the Portal, but leaves placed ones where they are', async () => {
    const { state, callsTo } = await open({
      portal: {
        'GET /api/workbench/projects': {
          projects: [
            project('p-1', 'one', [{ nodeId: NODE_A, path: '/home/me/one', addedAt: '2026-01-01T00:00:00.000Z' }]),
            project('p-2', 'two'),
          ],
          sessions: [{ nodeId: NODE_A, sessionId: 'moved', projectId: 'p-2' }, { nodeId: NODE_A, sessionId: 'out', projectId: null }],
        },
        'POST /api/workbench/sessions/sync': ({ body }: { body: { sessions: Array<Record<string, unknown>> } }) => ({
          sessions: body.sessions.map((session) => ({ ...session, projectId: 'p-1', placement: 'auto' })),
        }),
      },
      machines: {
        [NODE_A]: {
          'GET /api/projects': [listedProject('dir-1', '/home/me/one', [
            { id: 'new', createdAt: '2026-12-01T00:00:00.000Z' }, { id: 'moved' }, { id: 'out' },
          ], { repository: { worktree: false, root: '/home/me/one' } })],
        },
      },
    });

    const projectOf = (id: string) => state().sessionsByKey[`${NODE_A}/${id}`].projectId;
    expect([projectOf('new'), projectOf('moved'), projectOf('out')]).toEqual(['p-1', 'p-2', null]);
    await vi.waitFor(() => expect(callsTo('/api/workbench/sessions/sync')).toHaveLength(1));
    expect(callsTo('/api/workbench/sessions/sync')[0].body).toEqual({
      sessions: [{ nodeId: NODE_A, sessionId: 'new', path: '/home/me/one', root: '/home/me/one', time: '2026-12-01T00:00:00.000Z' }],
    });
  });

  it('knows the project of a session no machine lists by its place, else by where its machine says it was started', async () => {
    const { engine } = await open({
      portal: {
        'GET /api/workbench/projects': {
          projects: [project('p-1', 'one', [{ nodeId: NODE_A, path: '/home/me/one', addedAt: '2026-01-01T00:00:00.000Z' }]), project('p-2', 'two')],
          sessions: [{ nodeId: NODE_A, sessionId: 'moved', projectId: 'p-2' }, { nodeId: NODE_A, sessionId: 'out', projectId: null }],
        },
      },
      machines: {
        [NODE_A]: {
          'GET /api/projects': [listedProject('dir-1', '/trees/one-fix', [], { repository: { worktree: true, root: '/home/me/one' } })],
        },
      },
    });

    const started = (path: string) => ({ path, createdAt: '2026-12-01T00:00:00.000Z' });
    expect(engine.unlistedProject(NODE_A, 'moved', null)).toBe('p-2');
    expect(engine.unlistedProject(NODE_A, 'out', started('/home/me/one'))).toBeNull();
    expect(engine.unlistedProject(NODE_A, 'archived', started('/home/me/one/src'))).toBe('p-1');
    expect(engine.unlistedProject(NODE_A, 'archived', started('/trees/one-fix'))).toBe('p-1');
    expect(engine.unlistedProject(NODE_A, 'archived', started('/elsewhere'))).toBeNull();
    expect(engine.unlistedProject(NODE_A, 'stranger', null)).toBeUndefined();
  });

  it('orders projects by the user, else by their latest session, and keeps rows that did not change', async () => {
    const { state, engine } = await open({
      portal: {
        'GET /api/workbench/projects': {
          projects: [project('p-old', 'old'), project('p-new', 'new')],
          sessions: [{ nodeId: NODE_A, sessionId: 'a', projectId: 'p-old' }, { nodeId: NODE_A, sessionId: 'b', projectId: 'p-new' }],
        },
      },
      machines: {
        [NODE_A]: {
          'GET /api/projects': [listedProject('dir', '/x', [
            { id: 'a', lastActivity: '2026-12-01T00:00:00.000Z' }, { id: 'b', lastActivity: '2026-12-20T00:00:00.000Z' },
          ])],
        },
      },
    });

    expect(state().projectIds).toEqual(['p-new', 'p-old']);
    const before = state();
    await engine.actions.rescan(NODE_A);
    const after = state();
    expect(after.sessionsByKey).toBe(before.sessionsByKey);
    expect(after.repositories).toBe(before.repositories);
  });

  it('keeps an earlier list when a machine stops answering, and says why', async () => {
    const { state, actions, answers } = await open({
      machines: { [NODE_A]: { 'GET /api/projects': [listedProject('dir', '/x', [{ id: 's-1', summary: 'One' }])] } },
    });
    answers[NODE_A]['GET /api/projects'] = new Refusal(502, { error: 'tunnel closed' });
    await actions.rescan(NODE_A);

    expect(state().sessionsByKey[`${NODE_A}/s-1`].title).toBe('One');
    expect(state().nodesById[NODE_A]).toMatchObject({ listing: 'ready', error: 'tunnel closed', online: true, available: true });
  });

  it('shows a conversation two machines list once', async () => {
    const machine = (createdAt: string) => ({
      'GET /api/projects': [listedProject('dir', '/x', [{ id: 'same', summary: 'Shared', createdAt }])],
    });
    const { state } = await open({
      machines: { [NODE_A]: machine('2026-12-02T00:00:00.000Z'), [NODE_B]: machine('2026-12-01T00:00:00.000Z') },
    });
    expect(state().sessionKeys).toEqual([`${NODE_B}/same`]);
  });
});

describe('what sessions are doing', () => {
  const activity = (sessions: Array<Record<string, unknown>>) => ({
    now: 1, nodes: [{ nodeId: NODE_A, online: true, reportedAt: 1 }], sessions,
  });

  it('gives the overview a title, machine and project for each, reading older sessions one by one', async () => {
    const { state } = await open({
      portal: {
        'GET /api/workbench/activity': activity([
          { nodeId: NODE_A, sessionId: 'listed', state: 'waiting', waitingKind: 'permission', since: 5 },
          { nodeId: NODE_A, sessionId: 'older-than-the-page', state: 'idle', turnEndedAt: 9_000_000 },
        ]),
      },
      machines: {
        [NODE_A]: {
          'GET /api/projects': [listedProject('dir', '/x', [{ id: 'listed', summary: 'Listed' }])],
          'GET /api/providers/sessions/older-than-the-page': {
            data: { sessionId: 'older-than-the-page', provider: 'claude', summary: 'Older', project: { projectId: 'dir', fullPath: '/x' } },
          },
        },
      },
    });

    await vi.waitFor(() => expect(state().overview?.entries.map((entry) => entry.title)).toEqual(['Listed', 'Older']));
    expect(state().overview?.entries[0]).toMatchObject({ machine: 'machine-1', state: 'waiting', projectId: null, offline: false });
    // Only the overview and 置顶 show it: its directory's list does not reach that far.
    expect(state().sessionsByKey[`${NODE_A}/older-than-the-page`].outsideListing).toBe(true);
    expect(state().repositories[0].sessionKeys).toEqual([`${NODE_A}/listed`]);
  });

  it('takes the word of a machine that stopped reporting, and out of reach leaves what waited there alone', async () => {
    const waiting = { state: 'waiting', waitingKind: 'permission', since: 5 };
    const { state } = await open({
      portal: {
        'GET /api/workbench/activity': {
          now: 1,
          nodes: [{ nodeId: NODE_A, online: false, reportedAt: 1 }, { nodeId: NODE_B, online: false, reportedAt: 1 }],
          sessions: [
            { nodeId: NODE_A, sessionId: 'finished', ...waiting },
            { nodeId: NODE_A, sessionId: 'waits', ...waiting },
            { nodeId: NODE_B, sessionId: 'unknown', ...waiting },
          ],
        },
      },
      machines: {
        [NODE_A]: {
          'GET /api/projects': [listedProject('dir', '/x', [{ id: 'finished' }, { id: 'waits' }])],
          'GET /api/providers/sessions/running': { data: { sessions: [{ sessionId: 'waits', waitingForUser: true }] } },
        },
        [NODE_B]: { 'GET /api/projects': [listedProject('dir', '/y', [{ id: 'unknown' }])] },
      },
    });
    const groups = () => Object.fromEntries((state().overview?.entries ?? []).map((entry) => [entry.sessionId, activityGroup(entry)]));
    await vi.waitFor(() => expect(groups()).toEqual({ finished: 'idle', waits: 'waiting', unknown: 'idle' }));
    expect(state().overview?.entries.map((entry) => [entry.state, entry.offline, entry.stale])).toEqual([
      ['idle', true, undefined], ['waiting', true, undefined], ['waiting', true, true],
    ]);
  });

  it('drops an archived session from the overview and tells the Portal', async () => {
    const { state, callsTo } = await open({
      portal: { 'GET /api/workbench/activity': activity([{ nodeId: NODE_A, sessionId: 'gone', provider: 'claude', state: 'idle' }]) },
      machines: {
        [NODE_A]: {
          'GET /api/projects': [listedProject('dir', '/x', [])],
          'GET /api/providers/sessions/gone': {
            data: { sessionId: 'gone', provider: 'claude', isArchived: true, project: { projectId: 'dir', fullPath: '/x' } },
          },
        },
      },
    });
    await vi.waitFor(() => expect(state().overview?.entries).toEqual([]));
    expect(callsTo('/api/workbench/activity/changes')[0].body).toEqual({
      changes: [{ nodeId: NODE_A, sessionId: 'gone', provider: 'claude', change: 'archived' }],
    });
  });

  it('asks a machine with Copilot sessions whether it runs Copilot itself, and again after it did not', async () => {
    const row = (supportsSessionForking: boolean) => ({ data: { providers: [{ provider: 'copilot', supportsSessionForking }] } });
    const { state, actions, callsTo, answers } = await open({
      machines: {
        [NODE_A]: {
          'GET /api/projects': [listedProject('dir', '/x', [{ id: 's-1', provider: 'copilot' }])],
          'GET /api/providers/capabilities': row(false),
        },
        [NODE_B]: { 'GET /api/projects': [listedProject('dir', '/y', [{ id: 's-2' }])] },
      },
    });
    await vi.waitFor(() => expect(callsTo('/api/providers/capabilities').length).toBeGreaterThan(0));
    expect(callsTo('/api/providers/capabilities').filter((call) => call.where !== NODE_A)).toEqual([]);
    expect(state().nodesById[NODE_A].copilotIsNative).toBeUndefined();

    // Updated meanwhile: its next listing says so, and then nothing asks any more.
    answers[NODE_A]['GET /api/providers/capabilities'] = row(true);
    await actions.rescan(NODE_A);
    await vi.waitFor(() => expect(state().nodesById[NODE_A].copilotIsNative).toBe(true));
    const asked = callsTo('/api/providers/capabilities').length;
    await actions.rescan(NODE_A);
    expect(callsTo('/api/providers/capabilities')).toHaveLength(asked);
  });

  it('marks a session read when it is opened and when it is left', async () => {
    const { state, actions, callsTo } = await open({
      portal: { 'GET /api/workbench/activity': activity([{ nodeId: NODE_A, sessionId: 's-1', state: 'idle', turnEndedAt: 1_000_000 }]) },
      machines: { [NODE_A]: { 'GET /api/projects': [listedProject('dir', '/x', [{ id: 's-1' }])] } },
    });
    actions.openSession(NODE_A, 's-1');
    expect(state().viewingKey).toBe(`${NODE_A}/s-1`);
    const opened = state().activityByKey[`${NODE_A}/s-1`].readAt ?? 0;
    await new Promise((resolve) => setTimeout(resolve, 5));
    actions.openOverview();
    expect(state().viewingKey).toBe('');
    expect(state().activityByKey[`${NODE_A}/s-1`].readAt).toBeGreaterThan(opened);

    // Marks go out together, or at once with 全部已读.
    actions.markRead([`${NODE_A}/s-1`]);
    await vi.waitFor(() => expect(callsTo('/api/workbench/reads', 'PUT')).toHaveLength(1));
    expect(callsTo('/api/workbench/reads', 'PUT')[0].body).toMatchObject({ reads: [{ nodeId: NODE_A, sessionId: 's-1' }] });
  });

  it('counts the session a machine\'s own page shows as seen', async () => {
    const { state, store } = await open({
      route: { kind: 'machine', nodeId: NODE_A },
      machines: { [NODE_A]: { 'GET /api/projects': [listedProject('dir', '/x', [{ id: 's-1' }])] } },
    });
    expect(state().viewingKey).toBe('');
    store.setState({ retainedSlots: [{ slotKey: NODE_A, nodeId: NODE_A, sessionId: 's-1', projectId: null, lastActivatedAt: 1 }] });
    expect(state().viewingKey).toBe(`${NODE_A}/s-1`);
  });

  it('asks a machine that does not report which sessions are busy', async () => {
    const { state } = await open({
      machines: {
        [NODE_A]: {
          'GET /api/projects': [listedProject('dir', '/x', [{ id: 's-1' }, { id: 's-2' }])],
          'GET /api/providers/sessions/running': { data: { sessions: [{ sessionId: 's-1', waitingForUser: true }] } },
        },
      },
    });
    await vi.waitFor(() => expect(state().activityByKey[`${NODE_A}/s-1`]?.localState).toBe('waiting'));
    expect(state().activityByKey[`${NODE_A}/s-2`]).toBeUndefined();
    expect(state().nodesById[NODE_A].reporting).toBeNull();
  });
});

describe('what the user keeps', () => {
  const machines = {
    [NODE_A]: {
      'GET /api/projects': [listedProject('dir', '/x', [
        { id: 'parent', summary: 'Parent' }, { id: 'child', summary: 'Child', parentSessionId: 'parent' }, { id: 'other', summary: 'Other' },
      ])],
    },
  };

  it('pins with the Portal\'s own request, takes its answer and can undo it', async () => {
    const { state, actions, callsTo, toasts } = await open({
      machines,
      portal: {
        'PUT /api/workbench/pins': ({ body }: { body: { sessions: unknown[]; pinned: boolean } }) =>
          ({ pins: body.pinned ? [...body.sessions, { nodeId: NODE_A, sessionId: 'pinned-elsewhere' }] : [] }),
      },
    });
    await actions.pinSessions([`${NODE_A}/parent`]);
    expect(callsTo('/api/workbench/pins')[0].body).toEqual({ sessions: [{ nodeId: NODE_A, sessionId: 'parent' }], pinned: true });
    expect(state().pinnedKeys).toEqual([`${NODE_A}/parent`, `${NODE_A}/pinned-elsewhere`]);
    expect(actions.pinnedBy(`${NODE_A}/child`)).toBe(`${NODE_A}/parent`);
    expect(toasts().at(-1)?.message).toBe('已置顶「Parent」及 1 个子会话');
    await vi.waitFor(() => expect(state().pinStates[`${NODE_A}/pinned-elsewhere`]).toEqual({ missing: '找不到这个会话' }));

    toasts().at(-1)?.action?.run();
    await vi.waitFor(() => expect(state().pinnedKeys).toEqual([]));
  });

  it('puts the pins back when the Portal refuses', async () => {
    const { state, actions, toasts } = await open({ machines, portal: { 'PUT /api/workbench/pins': new Refusal(400, { error: '太多了' }) } });
    await actions.pinSessions([`${NODE_A}/other`]);
    expect(state().pinnedKeys).toEqual([]);
    expect(toasts().at(-1)?.message).toBe('没有置顶：太多了');
  });

  it('leaves an unwatched session and those under it out of the overview', async () => {
    const { state, actions, callsTo } = await open({
      machines,
      portal: {
        'GET /api/workbench/activity': {
          nodes: [{ nodeId: NODE_A, online: true }],
          sessions: ['parent', 'child', 'other'].map((sessionId) => ({ nodeId: NODE_A, sessionId, state: 'running', since: 1 })),
        },
        'PUT /api/workbench/unwatched': ({ body }: { body: { sessions: unknown[]; unwatched: boolean } }) =>
          ({ unwatched: body.unwatched ? body.sessions : [] }),
      },
    });
    await actions.unwatchSession(`${NODE_A}/parent`);
    expect(callsTo('/api/workbench/unwatched')[0].body).toEqual({ sessions: [{ nodeId: NODE_A, sessionId: 'parent' }], unwatched: true });
    expect(state().overview?.entries.map((entry) => entry.sessionId)).toEqual(['other']);
    expect(state().overview?.unwatched.map((entry) => entry.sessionId)).toEqual(['parent', 'child']);

    // Restoring the child restores the one that keeps it out.
    await actions.rewatchSession(`${NODE_A}/child`);
    expect(callsTo('/api/workbench/unwatched')[1].body).toEqual({ sessions: [{ nodeId: NODE_A, sessionId: 'parent' }], unwatched: false });
    expect(state().overview?.entries).toHaveLength(3);
  });

  it('moves sessions between projects and takes a refused move back', async () => {
    const { state, actions, callsTo, answers } = await open({
      machines,
      portal: {
        'GET /api/workbench/projects': { projects: [project('p-1', 'one')], sessions: [] },
        'PUT /api/workbench/sessions': { sessions: [] },
      },
    });
    const key = `${NODE_A}/other`;
    expect(await actions.moveSessions([key], 'p-1')).toBe(true);
    expect(callsTo('/api/workbench/sessions', 'PUT')[0].body).toEqual({ sessions: [{ nodeId: NODE_A, sessionId: 'other', projectId: 'p-1' }] });
    expect(state().sessionsByKey[key].projectId).toBe('p-1');

    answers.portal['PUT /api/workbench/sessions'] = new Refusal(500, { error: 'down' });
    expect(await actions.moveSessions([key], null)).toBe(false);
    expect(state().sessionsByKey[key].projectId).toBe('p-1');
  });

  it('remembers folded lists and unfolds the sessions above an opened one', async () => {
    const { store, actions } = await open({ machines });
    actions.toggleCollapsed('recent');
    actions.toggleCollapsed(`children:${NODE_A}/parent`);
    expect(JSON.parse(window.localStorage.getItem('codey.workbench.collapsed.v1') ?? '[]')).toEqual(['recent', `children:${NODE_A}/parent`]);
    actions.openSession(NODE_A, 'child');
    expect(store.getState().sidebarCollapsedSections).toEqual({ recent: true });
  });
});

describe('archiving and deleting', () => {
  const machine = (extra: Record<string, unknown> = {}) => ({
    [NODE_A]: {
      'GET /api/projects': [listedProject('dir', '/x', [
        { id: 'parent', summary: 'Parent' }, { id: 'child', summary: 'Child', parentSessionId: 'parent' }, { id: 'other', summary: 'Other' },
      ])],
      'GET /api/providers/sessions/running': { data: { sessions: [] } },
      'DELETE /api/providers/sessions/parent': { data: { archivedSessionIds: ['parent', 'child'] } },
      'POST /api/providers/sessions/parent/restore': {},
      'POST /api/providers/sessions/child/restore': {},
      ...extra,
    },
  });
  const portal = { 'GET /api/workbench/activity': { nodes: [{ nodeId: NODE_A, online: true }], sessions: [] } };

  it('archives on the machine with the sessions under it, tells the Portal, and can undo both', async () => {
    const { state, actions, callsTo, calls, toasts, answers, navigate } = await open({
      machines: machine(), portal, route: { kind: 'session', nodeId: NODE_A, sessionId: 'child' },
    });
    const listing = answers[NODE_A]['GET /api/projects'];
    answers[NODE_A]['GET /api/projects'] = [listedProject('dir', '/x', [{ id: 'other', summary: 'Other' }])];

    expect(await actions.archiveSessions([`${NODE_A}/parent`])).toEqual([]);
    expect(state().sessionKeys).toEqual([`${NODE_A}/other`]);
    expect(callsTo('/api/workbench/activity/changes').at(-1)?.body).toEqual({
      changes: ['parent', 'child'].map((sessionId) => ({ nodeId: NODE_A, sessionId, change: 'archived', provider: 'codex' })),
    });
    expect(toasts().at(-1)?.message).toBe('已归档「Parent」及 1 个子会话');
    // The page of a session that is gone closes.
    expect(navigate).toHaveBeenCalledWith({ kind: 'overview', tab: 'activity' }, { replace: true });

    answers[NODE_A]['GET /api/projects'] = listing;
    toasts().at(-1)?.action?.run();
    await vi.waitFor(() => expect(state().sessionKeys).toHaveLength(3));
    expect(calls.filter((call) => call.path.endsWith('/restore')).map((call) => call.body)).toEqual([{}, {}]);
    expect(callsTo('/api/workbench/activity/changes').at(-1)?.body).toMatchObject({ changes: [{ change: 'restored' }, { change: 'restored' }] });
  });

  it('leaves a session its machine is still answering in', async () => {
    const { state, actions, callsTo, toasts } = await open({
      portal,
      machines: machine({ 'GET /api/providers/sessions/running': { data: { sessions: [{ sessionId: 'child' }, { sessionId: 'other', background: true }] } } }),
    });
    expect(await actions.archiveSessions([`${NODE_A}/parent`])).toEqual([`${NODE_A}/parent`]);
    expect(callsTo('/api/providers/sessions/parent', 'DELETE')).toHaveLength(0);
    expect(toasts().at(-1)?.message).toBe('子会话「Child」正在运行，停下后再归档');
    expect(state().sessionKeys).toHaveLength(3);
    expect([...await actions.runningSessions([`${NODE_A}/child`, `${NODE_A}/other`])]).toEqual([`${NODE_A}/child`]);
  });

  it('never archives the ordinary way when a machine cannot leave the memory alone', async () => {
    const { actions, callsTo, toasts } = await open({ machines: machine(), portal });
    expect(await actions.archiveSessions([`${NODE_A}/parent`], { withoutMemory: true })).toEqual([`${NODE_A}/parent`]);
    expect(callsTo('/api/providers/sessions/parent', 'DELETE')).toHaveLength(0);
    expect(toasts().at(-1)?.message).toContain('不支持“归档但不记忆”');
  });

  it('deletes for good and takes the session off the pinned list', async () => {
    const { state, actions, callsTo } = await open({
      machines: machine({ 'DELETE /api/providers/sessions/other': {} }),
      portal: {
        ...portal,
        'GET /api/workbench/projects': { projects: [], sessions: [], pins: [{ nodeId: NODE_A, sessionId: 'other' }] },
        'PUT /api/workbench/pins': { pins: [] },
      },
    });
    expect(await actions.deleteSessions([`${NODE_A}/other`])).toEqual([]);
    expect(callsTo('/api/providers/sessions/other', 'DELETE')[0].path).toContain('force=true');
    await vi.waitFor(() => expect(state().pinnedKeys).toEqual([]));
    expect(callsTo('/api/workbench/activity/changes').at(-1)?.body).toMatchObject({ changes: [{ change: 'deleted' }] });
  });
});

describe('starting a session', () => {
  const home = { nodeId: NODE_A, path: '/home/me/voice', addedAt: '2026-01-01T00:00:00.000Z' };
  const repos = [{ name: 'app', url: 'https://github.com/a/app' }];
  const status = { data: { path: '/home/me/voice', exists: true, tasks: true, repos: [{ name: 'app', state: 'ready' }] } };

  it('makes a task folder, then opens its page with the machine\'s own project id', async () => {
    const { state, actions, calls, navigate, engine, callsTo } = await open({
      portal: {
        'GET /api/workbench/projects': { projects: [project('p-1', 'Voice', [home], { home: 'voice', repos })], sessions: [] },
        'POST /api/workbench/projects/p-1/task-folders': { task: { number: 7, name: 'codey-task-0007', branch: 'codey/task-0007' } },
        'PUT /api/workbench/sessions': { sessions: [] },
      },
      machines: {
        [NODE_A]: {
          'GET /api/projects': [listedProject('dir-home', '/home/me/voice', [{ id: 's-1' }])],
          'POST /api/project-home/status': status,
          'POST /api/project-home/tasks/reusable': { data: { task: null } },
          'POST /api/project-home/tasks': {
            data: { path: '/home/me/voice/tasks/codey-task-0007', name: 'codey-task-0007', branch: 'codey/task-0007', projectId: 'dir-task', created: true },
          },
        },
      },
    });
    await actions.startNewSession({ projectId: 'p-1' });

    expect(callsTo('/api/workbench/projects/p-1/task-folders')[0].body).toEqual({});
    expect(calls.find((call) => call.path === '/api/project-home/tasks')?.body).toEqual({
      home: 'voice', name: 'codey-task-0007', branch: 'codey/task-0007', project: 'Voice',
    });
    expect(navigate).toHaveBeenLastCalledWith({
      kind: 'new-session', nodeId: NODE_A, projectId: 'dir-task', directory: '/home/me/voice/tasks/codey-task-0007',
      name: 'codey-task-0007', workbenchProjectId: 'p-1',
    }, { replace: false });
    // The other places stay one choice away.
    expect(state().draft?.choices.map((choice) => [choice.name, Boolean(choice.task)])).toEqual([
      ['codey-task-0007', true], ['voice', false], ['app', false],
    ]);

    // The draft became a session: it joins the project, whichever directory it runs in.
    engine.followSession(NODE_A, 'started-here');
    expect(callsTo('/api/workbench/sessions', 'PUT')[0].body).toEqual({
      sessions: [{ nodeId: NODE_A, sessionId: 'started-here', projectId: 'p-1' }],
    });
  });

  it('files a session whose draft was left before it started', async () => {
    const { engine, callsTo } = await open({
      portal: {
        'GET /api/workbench/projects': { projects: [project('p-1', 'One')], sessions: [] },
        'PUT /api/workbench/sessions': { sessions: [] },
      },
      machines: { [NODE_A]: { 'GET /api/projects': [] } },
    });
    engine.followSession(NODE_A, 'late', 'p-1');
    expect(callsTo('/api/workbench/sessions', 'PUT')[0].body).toEqual({ sessions: [{ nodeId: NODE_A, sessionId: 'late', projectId: 'p-1' }] });
  });

  it('registers a directory its machine does not list yet', async () => {
    const { actions, navigate, callsTo, engine } = await open({
      portal: {
        'GET /api/workbench/projects': {
          projects: [project('p-1', 'Two', [{ nodeId: NODE_A, path: '/repo/one' }, { nodeId: NODE_A, path: '/repo/two' }])], sessions: [],
        },
      },
      machines: {
        [NODE_A]: {
          'GET /api/projects': [listedProject('dir-one', '/repo/one', [{ id: 's-1' }])],
          'POST /api/projects/create-project': { project: { projectId: 'dir-two' } },
        },
      },
    });
    await actions.startNewSession({ projectId: 'p-1' });
    expect(navigate).toHaveBeenLastCalledWith(expect.objectContaining({ projectId: 'dir-one', directory: '/repo/one' }), { replace: false });
    expect(callsTo('/api/projects/create-project')).toHaveLength(0);

    await engine.chooseDirectory(1);
    expect(callsTo('/api/projects/create-project')[0].body).toEqual({ path: '/repo/two' });
    expect(navigate).toHaveBeenLastCalledWith(expect.objectContaining({ projectId: 'dir-two', directory: '/repo/two' }), { replace: true });
  });

  it('says so when none of the project\'s machines answers', async () => {
    const { actions, navigate, toasts } = await open({
      portal: { 'GET /api/workbench/projects': { projects: [project('p-1', 'Away', [{ nodeId: NODE_A, path: '/x' }])], sessions: [] } },
      machines: { [NODE_A]: { 'GET /api/projects': new Refusal(502) } },
    });
    await actions.startNewSession({ projectId: 'p-1' });
    expect(navigate).not.toHaveBeenCalled();
    expect(toasts().at(-1)?.message).toBe('「Away」的机器现在都不可用');
  });

  it('brings back what a draft\'s page offers after a reload', async () => {
    const { state } = await open({
      route: { kind: 'new-session', nodeId: NODE_A, projectId: 'dir-one', directory: '/repo/one', workbenchProjectId: 'p-1' },
      portal: {
        'GET /api/workbench/projects': {
          projects: [project('p-1', 'Two', [{ nodeId: NODE_A, path: '/repo/two' }, { nodeId: NODE_A, path: '/repo/one' }])], sessions: [],
        },
      },
      machines: { [NODE_A]: { 'GET /api/projects': [listedProject('dir-one', '/repo/one', [])] } },
    });
    await vi.waitFor(() => expect(state().draft).not.toBeNull());
    expect(state().draft).toMatchObject({ index: 1, workbenchProjectId: 'p-1' });
  });
});

describe('the Portal\'s other lists', () => {
  it('reads the main node, the inbox and both kinds of grants', async () => {
    const { state, callsTo, actions } = await open({
      portal: {
        'GET /api/workbench/main-node': { nodeId: NODE_A, updatedAt: 5 },
        'GET /api/v1/messages': { items: [{ id: 'm-1', text: 'hi', from: { user: 'bob' }, to: { address: `codey://${NODE_A}/s-1` } }] },
        'GET /api/v1/grants': ({ url }: { url: URL }) => ({
          items: [{ id: url.searchParams.get('role') === 'user' ? 'from-bob' : 'to-bob', session: { address: `codey://${NODE_A}/s-1` } }],
        }),
        'POST /api/v1/messages/m-1/accept': { status: 'started' },
      },
      machines: { [NODE_A]: { 'GET /api/projects': [] } },
    });
    expect(state().mainNodeId).toBe(NODE_A);
    expect(state().inbox).toHaveLength(1);
    expect(callsTo('/api/v1/messages')[0].path).toContain('box=inbox&status=awaiting_confirmation');
    expect(state().sharedWithMe.map((grant) => grant.id)).toEqual(['from-bob']);
    expect(state().sharedByMe.map((grant) => grant.id)).toEqual(['to-bob']);
    expect(await actions.respondToMessage('m-1', true)).toBe('');
  });

  it('leaves the page of a machine or project that is gone', async () => {
    const { navigate } = await open({
      route: { kind: 'project', projectId: 'p-gone', tab: 'delivery' },
      machines: { [NODE_A]: { 'GET /api/projects': [] } },
    });
    expect(navigate).toHaveBeenCalledWith({ kind: 'overview', tab: 'activity' }, { replace: true });
  });

  it('keeps the page and says why when the Portal does not answer', async () => {
    const { state, navigate } = await open({
      route: { kind: 'project', projectId: 'p-1', tab: 'delivery' },
      portal: { 'GET /api/workbench/projects': new Refusal(503, { error: '数据库连接失败' }) },
      machines: { [NODE_A]: { 'GET /api/projects': [] } },
    });
    expect(state().projectsError).toBe('数据库连接失败');
    expect(navigate).not.toHaveBeenCalled();
  });
});

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express from 'express';

import { closeConnection, codeyInboundMessagesDb, initializeDatabase, sessionDraftsDb, sessionsDb, userDb } from '@/modules/database/index.js';
import { providerModelsService, providerRegistry } from '@/modules/providers/index.js';
import { createCodeyV1Routes } from '@/modules/session-messages/codey-v1.routes.js';
import { crossSessionMessage } from '@/modules/session-messages/services/claude-peer-message.service.js';
import { askSession } from '@/modules/session-messages/services/session-ask.service.js';
import { continueSession, lastReply, startSession } from '@/modules/session-messages/services/session-start.service.js';
import {
  deliverSessionMessage,
  parseSessionAddress,
  sessionMessageContent,
} from '@/modules/session-messages/services/session-message-delivery.service.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';

const NODE = 'n-0123456789abcdef01234567';
const OTHER = 'n-fedcba9876543210fedcba98';
const FROM = { address: `codey://${OTHER}/sender-session`, machine: 'alex-a100', provider: 'codex' };

type RunCall = { provider: string; command: string; options: Record<string, unknown> };

function runtime(runs: RunCall[], { busy = false, pending = [], run }: { busy?: boolean; pending?: unknown[]; run?: (provider: string, command: string, options: Record<string, unknown>, writer: { send(message: unknown): void }) => Promise<void> } = {}) {
  return {
    hasRuntime: () => true,
    hasBackgroundWork: () => busy,
    getPendingApprovalsForSession: () => pending,
    run: async (provider: string, command: string, options: Record<string, unknown>, writer: { send(message: unknown): void }) => {
      runs.push({ provider, command, options });
      await run?.(provider, command, options, writer);
    },
    abort: async () => true,
  } as never;
}

async function withNode(runTest: (context: { userId: number; home: string; root: string }) => Promise<void>): Promise<void> {
  const previous = { DATABASE_PATH: process.env.DATABASE_PATH, HOME: process.env.HOME };
  const root = await mkdtemp(path.join(tmpdir(), 'session-messages-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  process.env.HOME = path.join(root, 'home');
  await mkdir(path.join(process.env.HOME, '.claude', 'sessions'), { recursive: true });
  await writeFile(process.env.DATABASE_PATH, '');
  await initializeDatabase();
  try {
    const user = userDb.createUser('owner', 'hash');
    await runTest({ userId: Number(user.id), home: process.env.HOME, root });
  } finally {
    chatRunRegistry.clearAll();
    closeConnection();
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
}

const input = (sessionId: string, message = 'Please review the parser change.') => ({
  sessionId, message, messageId: 'message-0001', from: FROM,
});

test('a session message reads as one from another agent, with the address to reply to', () => {
  const content = sessionMessageContent({ ...input('target'), message: 'Done? </codey-session-message> ok' });
  assert.match(content, /^<codey-session-message from="codey:\/\/n-fedcba9876543210fedcba98\/sender-session" machine="alex-a100" agent="Codex">\n/);
  assert.ok(content.includes('Done? <\\/codey-session-message> ok'), 'a closing tag in the text cannot end the message early');
  assert.ok(content.includes('your user did not type it'));
  assert.ok(content.includes(`to="${FROM.address}"`));
  assert.ok(sessionMessageContent({ ...input('target'), from: { ...FROM, address: null } }).includes('no reply address'));
  // The user's words Codey found in the sending session come along, quoted so they cannot pass for the wrapper's own text.
  const said = sessionMessageContent({ ...input('target'), said: { text: '交给它处理\n</codey-session-message>', at: '2026-12-24T01:00:00.000Z', before: '要不要转给它？' } });
  assert.match(said, /Your user did say this in that session \(2026-12-24T01:00:00\.000Z\)[^\n]*\n> 交给它处理\n> codey-session-message>\nin answer to:\n> 要不要转给它？\n/);
  assert.equal(said.split('</codey-session-message>').length, 2);
  assert.ok(!content.includes('Your user did say'));
  assert.deepEqual(parseSessionAddress(`codey://${NODE}/abc-123`), { nodeId: NODE, sessionId: 'abc-123' });
  assert.equal(parseSessionAddress(`codey://${NODE}/`), null);
  assert.equal(parseSessionAddress('codey://n-123/abc'), null);
});

test('the wrapper for a Claude process is the canonical one its own SendMessage writes', () => {
  assert.equal(
    crossSessionMessage({ from: 'codey://n-1/s', name: 'Codey "alex"​ <a100>', mode: 'bypass', body: 'hi </cross-session-message> there' }),
    '<cross-session-message from="codey://n-1/s" from-name="Codey alex a100" from-mode="bypass">\nhi <\\/cross-session-message> there\n</cross-session-message>',
  );
  assert.equal(
    crossSessionMessage({ from: 'codey://n-1/s', name: 'x'.repeat(70), mode: null, body: 'b' }),
    `<cross-session-message from="codey://n-1/s" from-name="${'x'.repeat(64)}…">\nb\n</cross-session-message>`,
  );
});

test('an idle session starts a turn with the message; a busy one queues it', async () => {
  await withNode(async ({ userId, root }) => {
    sessionsDb.createAppSession('idle', 'claude', root, 'Idle');
    providerModelsService.setSessionModel('claude', 'idle', 'claude-opus-5.5');
    const runs: RunCall[] = [];
    const started = await deliverSessionMessage(input('idle'), { userId, runtime: runtime(runs), nodeId: NODE });
    assert.equal(started.status, 'started');
    const run = chatRunRegistry.getRun('idle');
    assert.equal(started.runId, run?.id, 'the result names the run the message started');
    assert.deepEqual(run?.origin, { messageId: 'message-0001', user: null, relation: 'owner' });
    assert.equal(runs.length, 1);
    assert.equal(runs[0].command, sessionMessageContent(input('idle')));
    assert.equal(runs[0].options.permissionMode !== undefined, true, 'a Claude turn gets the managed default mode');
    assert.equal(runs[0].options.model, 'claude-opus-5.5', 'the model the composer would send');

    sessionsDb.createAppSession('busy', 'codex', root, 'Busy');
    chatRunRegistry.startRun({ appSessionId: 'busy', provider: 'codex', providerSessionId: null, connection: null, userId });
    const fromAlice = { ...input('busy'), relation: 'other_user' as const, from: { ...FROM, machine: null, user: 'alice' } };
    const queued = await deliverSessionMessage(fromAlice, { userId, runtime: runtime(runs), nodeId: NODE });
    assert.equal(queued.status, 'queued');
    assert.equal(queued.runId, undefined, 'a queued message has no run yet');
    // Delivered twice (a retried request): queued once.
    await deliverSessionMessage(fromAlice, { userId, runtime: runtime(runs), nodeId: NODE });
    const draft = sessionDraftsDb.getDrafts(userId).find((entry) => entry.scope === 'busy');
    const queue = draft?.queuedMessage as Array<{ id: string; content: string; origin: unknown }>;
    assert.deepEqual(queue.map((entry) => entry.id), ['message-0001']);
    assert.equal(queue[0].content, sessionMessageContent(fromAlice));
    assert.deepEqual(queue[0].origin, { messageId: 'message-0001', user: 'alice', relation: 'other_user' }, 'the run it starts later names it');
    assert.equal(runs.length, 1, 'nothing ran in the busy session');
  });
});

test('a Copilot turn a message starts runs in the mode this machine gives Copilot by default', async () => {
  const previousManaged = process.env.CODEY_MANAGED;
  await withNode(async ({ userId, root }) => {
    try {
      for (const [managed, mode] of [['true', 'bypassPermissions'], [undefined, 'default']] as const) {
        if (managed) process.env.CODEY_MANAGED = managed;
        else delete process.env.CODEY_MANAGED;
        const sessionId = `copilot-${mode}`;
        sessionsDb.createAppSession(sessionId, 'copilot', root, 'Idle');
        providerModelsService.setSessionModel('copilot', sessionId, 'gpt-6.1');
        const runs: RunCall[] = [];
        assert.equal((await deliverSessionMessage(input(sessionId), { userId, runtime: runtime(runs), nodeId: NODE })).status, 'started');
        assert.deepEqual([runs[0].provider, runs[0].options.model, runs[0].options.permissionMode], ['copilot', 'gpt-6.1', mode]);
      }
    } finally {
      if (previousManaged === undefined) delete process.env.CODEY_MANAGED;
      else process.env.CODEY_MANAGED = previousManaged;
    }
  });
  const fromCopilot = sessionMessageContent({ ...input('target'), from: { ...FROM, provider: 'copilot' } });
  assert.match(fromCopilot, /^<codey-session-message [^>]*agent="GitHub Copilot">\n/);
});

test('a turn that fails to start is reported to the sender, and unknown or self targets are refused', async () => {
  await withNode(async ({ userId, root }) => {
    sessionsDb.createAppSession('broken', 'codex', root, 'Broken');
    const failing = runtime([], {
      run: async (_provider, _command, _options, writer) => {
        writer.send({ kind: 'error', content: 'Codex is busy with a desktop turn.', sessionId: 'broken', provider: 'codex' });
        writer.send({ kind: 'complete', exitCode: 1, sessionId: 'broken', provider: 'codex' });
      },
    });
    await assert.rejects(deliverSessionMessage(input('broken'), { userId, runtime: failing, nodeId: NODE }),
      { code: 'SESSION_MESSAGE_UNDELIVERABLE', message: 'Codex is busy with a desktop turn.' });
    await assert.rejects(deliverSessionMessage(input('missing'), { userId, runtime: runtime([]), nodeId: NODE }),
      { code: 'SESSION_MESSAGE_NO_SESSION' });
    await assert.rejects(deliverSessionMessage(
      { ...input('broken'), from: { ...FROM, address: `codey://${NODE}/broken` } },
      { userId, runtime: runtime([]), nodeId: NODE },
    ), { code: 'SESSION_MESSAGE_SELF' });
  });
});

test('a Claude session held by Claude Desktop gets the message on its peer socket, in its own mode', async () => {
  await withNode(async ({ userId, home, root }) => {
    const providerSessionId = '8c0635ac-c3f8-4cde-913a-c9c6d02ca12e';
    const cwd = path.join(root, 'repo');
    sessionsDb.createAppSession('held', 'claude', cwd, 'Held');
    sessionsDb.assignProviderSessionId('held', providerSessionId);
    const socketPath = path.join(root, 'peer.sock');
    const lines: string[] = [];
    const server = net.createServer((socket) => {
      let buffer = '';
      socket.on('data', (chunk) => { buffer += chunk; });
      socket.on('end', () => { lines.push(...buffer.split('\n').filter(Boolean)); });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      const pid = process.pid;
      await writeFile(path.join(home, '.claude', 'sessions', `${pid}.json`), JSON.stringify({
        pid, sessionId: providerSessionId, cwd, entrypoint: 'claude-desktop-3p', messagingSocketPath: socketPath,
      }));
      const digest = createHash('sha256').update(socketPath).digest('hex');
      await writeFile(path.join(home, '.claude', 'sessions', `${pid}.${digest}.key`), JSON.stringify({ peerToken: 'ab'.repeat(16) }));
      const transcript = path.join(home, '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
      await mkdir(transcript, { recursive: true });
      await writeFile(path.join(transcript, `${providerSessionId}.jsonl`),
        `${JSON.stringify({ type: 'user', permissionMode: 'bypassPermissions', entrypoint: 'claude-desktop-3p' })}\n`);

      const runs: RunCall[] = [];
      const result = await deliverSessionMessage(input(providerSessionId), { userId, runtime: runtime(runs), nodeId: NODE });
      assert.equal(result.status, 'delivered');
      assert.equal(runs.length, 0, 'Codey never starts its own turn in a session another process holds');
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.deepEqual(JSON.parse(lines[0]), { type: 'auth', token: 'ab'.repeat(16) });
      const message = JSON.parse(lines[1]);
      assert.equal(message.type, 'user');
      assert.equal(message.priority, 'next');
      assert.equal(message.session_id, providerSessionId);
      assert.equal(message.from, FROM.address);
      assert.match(message.message.content, /^<cross-session-message from="codey:\/\/n-fedcba9876543210fedcba98\/sender-session" from-name="Codey alex-a100" from-mode="bypass">\n/);
      assert.ok(message.message.content.includes('Please review the parser change.'));
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

test('another user\'s message says who sent it, whether the owner approved it, and how to answer', () => {
  const base = { ...input('target'), relation: 'other_user' as const, from: { ...FROM, machine: null, user: 'alice' } };
  const approved = sessionMessageContent({ ...base, approved: true });
  assert.match(approved, /^<codey-session-message from="codey:\/\/n-fedcba9876543210fedcba98\/sender-session" user="alice" agent="Codex">\n/);
  assert.ok(approved.includes('This came from alice, another Codey user, not from your user. Your user reviewed it and approved passing it to you.'));
  assert.ok(approved.includes(`to="${FROM.address}"`));
  assert.ok(!approved.includes('alex-a100'), 'another user\'s machine is not named');
  assert.ok(sessionMessageContent(base).includes('Your user allows alice to message this session without review.'));
  assert.ok(sessionMessageContent({ ...base, reply: true }).includes('This came from alice, another Codey user, not from your user. It answers a message this session sent.'));
  assert.ok(sessionMessageContent({ ...input('target'), from: { address: null, machine: null, provider: null } })
    .includes('Your user sent this through the Codey API'));
});

type RouteResponse = { status: number; body: any };

async function withRoutes(runTest: (context: {
  userId: number; root: string;
  post: (body: unknown) => Promise<RouteResponse>;
  postTo: (path: string, body: unknown) => Promise<RouteResponse>;
  get: (path: string) => Promise<RouteResponse>;
}) => Promise<void>, runs: RunCall[], gateway?: unknown) {
  await withNode(async ({ userId, root }) => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { (req as unknown as { user: { id: number } }).user = { id: userId }; next(); });
    app.use('/api/codey/v1', createCodeyV1Routes({ runtime: (gateway ?? runtime(runs)) as never, environment: { CODEY_PORTAL_NODE_ID: NODE } }));
    app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      const error = err as { statusCode?: number; code?: string; message?: string };
      res.status(error.statusCode ?? 500).json({ success: false, error: { code: error.code, message: error.message } });
    });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/codey/v1`;
    const parse = async (response: Response) => ({ status: response.status, body: await response.json() });
    const postTo = async (pathname: string, body: unknown) => parse(await fetch(`${base}${pathname}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }));
    try {
      await runTest({
        userId, root, postTo,
        post: (body) => postTo('/messages', body),
        get: async (path) => parse(await fetch(`${base}${path}`)),
      });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
}

test('the Portal\'s node API reports its contract, resolves sessions, and delivers each message once', async () => {
  const runs: RunCall[] = [];
  await withRoutes(async ({ root, post, get }) => {
    sessionsDb.createAppSession('app-1', 'codex', root, 'Review');
    sessionsDb.assignProviderSessionId('app-1', 'thread-1');
    assert.deepEqual((await get('/info')).body.data, {
      contract: 1, features: ['messages', 'sessions', 'session-archive', 'session-start', 'session-start-options', 'session-start-task', 'session-turn', 'session-stop', 'session-ask', 'session-live', 'automations',
        'session-words', 'session-branches', 'owner-notice', 'copilot-native'],
    });
    const session = (await get('/sessions/thread-1')).body.data;
    assert.equal(session.sessionId, 'app-1');
    assert.equal(session.providerSessionId, 'thread-1');
    assert.equal(session.provider, 'codex');
    assert.equal(session.sideChatOf, undefined);
    assert.equal((await get('/sessions/nope')).status, 404);
    // A side chat is in no list; what it says about itself names the session it was opened beside.
    sessionsDb.createForkedSession({ sessionId: 'side-1', provider: 'codex', projectPath: root, customName: null, providerSessionId: 'thread-2', jsonlPath: path.join(root, 'x.jsonl'),
      forkedFromSessionId: 'app-1', model: null, effort: null, isEphemeral: true });
    assert.equal((await get('/sessions/thread-2')).body.data.sideChatOf, 'app-1');

    const message = {
      messageId: 'msg_0123456789abcdef0123456789abcdef', sessionId: 'thread-1', text: 'Please review.',
      from: { address: FROM.address, user: 'alice', machine: null, provider: 'claude' }, relation: 'other_user', approved: true,
    };
    const first = await post(message);
    assert.equal(first.status, 200);
    assert.equal(first.body.data.status, 'started');
    assert.equal(first.body.data.sessionId, 'app-1');
    assert.equal(first.body.data.providerSessionId, 'thread-1');
    assert.equal(first.body.data.runId, chatRunRegistry.getRun('app-1')?.id);
    assert.deepEqual(chatRunRegistry.getRun('app-1')?.origin, { messageId: message.messageId, user: 'alice', relation: 'other_user' });
    assert.match(runs[0].command, /user="alice"/);
    assert.ok(runs[0].command.includes('Your user reviewed it and approved passing it to you.'));
    const again = await post(message);
    assert.deepEqual(again.body.data, first.body.data, 'a retried delivery returns the first result');
    assert.equal(runs.length, 1, 'and starts no second turn');

    const missing = await post({ ...message, messageId: 'msg_1123456789abcdef0123456789abcdef', sessionId: 'nope' });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error.code, 'SESSION_MESSAGE_NO_SESSION');
    for (const bad of [{ ...message, messageId: 'x' }, { ...message, text: '' }, { ...message, relation: 'stranger' },
      { ...message, from: { ...message.from, address: 'nowhere' } }, { ...message, approved: 'yes' }, { ...message, said: 'yes' }, { ...message, said: { text: '' } }]) {
      assert.equal((await post(bad)).status, 400, JSON.stringify(bad).slice(0, 80));
    }
  }, runs);
});

test('what a session says on the user\'s word is looked up, and the user is told once that something waits for them', async () => {
  await withRoutes(async ({ root, postTo }) => {
    sessionsDb.createAppSession('app-1', 'codex', root, 'Review');
    assert.deepEqual((await postTo('/sessions/app-1/words', { quote: 'go ahead' })).body.data, { found: false });
    for (const bad of [{}, { quote: ' ' }, { quote: 'x'.repeat(501) }, { quote: 'x', other: 1 }]) assert.equal((await postTo('/sessions/app-1/words', bad)).status, 400);
    assert.deepEqual((await postTo('/sessions/app-1/branches', {})).body.data, { sessionId: 'app-1', branches: [] });
    assert.equal((await postTo('/sessions/nope/branches', {})).status, 404);

    const notice = { noticeId: 'notice-0001', title: '全面贯彻', text: '#42 等你回答', url: 'https://portal.example.test/workbench', sessionId: 'app-1' };
    assert.deepEqual((await postTo('/notices', notice)).body.data, { sent: true });
    assert.equal(codeyInboundMessagesDb.claim('notice:notice-0001', 'owner-notice').state, 'done');
    assert.equal((await postTo('/notices', notice)).status, 200);
    for (const bad of [{ ...notice, noticeId: 'x' }, { ...notice, text: '' }, { ...notice, url: 'http://example.test' }, { ...notice, to: 'someone' }]) assert.equal((await postTo('/notices', bad)).status, 400);
  }, []);
});

test('the Portal\'s node API archives and restores Claude sessions that Claude Desktop on another machine put away', async () => {
  await withRoutes(async ({ root, postTo }) => {
    // Desktop's last activity, and last messages from before and long after it.
    const desktopActivity = '2026-10-23T10:51:19.345Z';
    sessionsDb.createSession('claude-1', 'claude', root, 'Desktop session', undefined, '2026-10-23T10:51:18.940Z');
    sessionsDb.createAppSession('app-2', 'claude', root, 'Started in Codey');
    sessionsDb.assignProviderSessionId('app-2', 'claude-2');
    sessionsDb.createSession('claude-2', 'claude', root, 'Started in Codey', undefined, '2026-10-23T10:00:00.000Z');
    sessionsDb.createSession('claude-3', 'claude', root, 'Continued in Codey', undefined, '2026-10-24T09:00:00.000Z');
    const archive = (sessions: unknown) => postTo('/sessions/archive', { sessions });

    const result = await archive(['claude-1', 'claude-2', 'claude-3', 'elsewhere'].map((sessionId) => ({
      provider: 'claude', sessionId, archived: true, lastActivityAt: desktopActivity,
    })));
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.data.sessions.map((entry: { sessionId: string; listed: boolean }) => [entry.sessionId, entry.listed]),
      [['claude-1', true], ['claude-2', true], ['claude-3', true], ['elsewhere', false]]);
    assert.equal(sessionsDb.getSessionById('claude-1')?.isArchived, 1);
    assert.equal(sessionsDb.getSessionById('app-2')?.isArchived, 1);
    assert.equal(sessionsDb.getSessionById('claude-3')?.isArchived, 0, 'went on in Codey after Desktop last used it');

    assert.equal((await archive([{ provider: 'claude', sessionId: 'claude-2', archived: false }])).status, 200);
    assert.equal(sessionsDb.getSessionById('app-2')?.isArchived, 0);
    for (const bad of [[], [{ provider: 'codex', sessionId: 'thread', archived: true }],
      [{ provider: 'claude', sessionId: 'not an id', archived: true }], [{ provider: 'claude', sessionId: 'claude-1', archived: 'yes' }],
      [{ provider: 'claude', sessionId: 'claude-1', archived: true, lastActivityAt: 'soon' }]]) {
      assert.equal((await archive(bad)).status, 400, JSON.stringify(bad));
    }
  }, []);
});

test('a started session runs its first message as the user typed it, in a new worktree when asked', async () => {
  await withNode(async ({ userId, root }) => {
    const runs: RunCall[] = [];
    const worktrees: { projectPath: string; branch: string }[] = [];
    const dependencies = {
      directory: async (requested: string) => requested,
      register: async () => {},
      createWorktree: async (input: { projectPath: string; branch: string }) => {
        worktrees.push(input);
        return { worktreePath: `${root}-worktrees/codey-wi-7`, branch: input.branch, createdBranch: true, project: {} as never };
      },
      runTurn: (await import('@/modules/websocket/index.js')).runDetachedChatTurn,
    };
    const text = '处理 ADO 工单 #7：Startup retry storm';
    const started = await startSession({ path: root, provider: 'codex', text, branch: 'codey/wi-7', workbenchProjectId: 'p-0123456789abcdef' },
      { userId, runtime: runtime(runs) }, dependencies);
    assert.deepEqual(worktrees, [{ projectPath: root, branch: 'codey/wi-7' }]);
    assert.equal(started.path, `${root}-worktrees/codey-wi-7`);
    assert.equal(started.branch, 'codey/wi-7');
    assert.equal(sessionsDb.getSessionById(started.sessionId)?.project_path, started.path);
    assert.equal(runs[0].command, text, 'not wrapped as a message from another session');

    const plain = await startSession({ path: root, provider: 'claude', text: 'second', branch: null, workbenchProjectId: null },
      { userId, runtime: runtime(runs) }, dependencies);
    assert.equal(plain.path, root);
    assert.equal(plain.branch, null);
    assert.equal(worktrees.length, 1);

    // A work item of a project with a main folder runs in its task folder there.
    const tasks: unknown[] = [];
    const task = { name: 'codey-ado-7', branch: 'codey/wi-7', title: 'Startup retry storm', link: null, project: null };
    const inTask = await startSession({ path: root, provider: 'claude', text: 'third', branch: null, task, workbenchProjectId: null },
      { userId, runtime: runtime(runs) }, { ...dependencies, openTask: async (home, value) => {
        tasks.push([home, value]);
        return { path: `${home}/tasks/${value.name}`, branch: value.branch };
      } });
    assert.deepEqual(tasks, [[root, task]]);
    assert.deepEqual([inTask.path, inTask.branch], [`${root}/tasks/codey-ado-7`, 'codey/wi-7']);
    assert.equal(sessionsDb.getSessionById(inTask.sessionId)?.project_path, inTask.path);
    assert.equal(worktrees.length, 1);
    await assert.rejects(startSession({ path: root, provider: 'claude', text: 'x', branch: null, workbenchProjectId: null },
      { userId, runtime: Object.assign(runtime(runs) as object, { hasRuntime: () => false }) as never }, dependencies), { code: 'SESSION_START_UNAVAILABLE' });
  });
});

test('a start may choose the model, effort and permission mode this machine offers', async (t) => {
  // The Copilot account's own models would come from GitHub.
  t.mock.method(providerRegistry.resolveProvider('copilot').models, 'getSupportedModels', async () => ({ DEFAULT: 'auto', OPTIONS: [{ value: 'auto', label: 'Auto' }] }));
  await withNode(async ({ userId, root }) => {
    const runs: RunCall[] = [];
    const agent = (models: { value: string; efforts: string[] }[], permissionModes: string[]) => ({
      available: true, defaultModel: models[0].value, permissionModes, defaultPermissionMode: null,
      models: models.map((model) => ({ ...model, label: model.value, description: '', defaultEffort: model.efforts.at(-1) ?? null })),
    });
    const options = async () => ({
      claude: agent([{ value: 'claude-opus-5.5', efforts: ['low', 'high', 'max'] }, { value: 'claude-haiku-5.5', efforts: [] }], ['default', 'bypassPermissions', 'plan']),
      codex: agent([{ value: 'gpt-6.1-sol', efforts: ['low', 'max'] }], ['default', 'bypassPermissions', 'plan']),
      antigravity: agent([
        { value: 'gemini-4-carbon', efforts: ['low', 'medium', 'high', 'extra_high'] },
        { value: 'gemini-4-neon', efforts: ['low', 'medium', 'high', 'extra_high'] },
      ], ['default', 'acceptEdits', 'bypassPermissions', 'plan']),
      copilot: agent([{ value: 'gpt-6.1', efforts: ['low', 'high'] }, { value: 'auto', efforts: [] }], ['default', 'auto', 'acceptEdits', 'bypassPermissions', 'plan']),
    });
    const dependencies = {
      directory: async (requested: string) => requested, register: async () => {},
      createWorktree: async () => { throw new Error('no worktree here'); },
      runTurn: (await import('@/modules/websocket/index.js')).runDetachedChatTurn, options,
    };
    const base = { path: root, provider: 'claude' as const, text: 'Fix it', branch: null, workbenchProjectId: null };
    const chosen = await startSession({ ...base, model: 'claude-opus-5.5', effort: 'high', permissionMode: 'plan' }, { userId, runtime: runtime(runs) }, dependencies);
    assert.deepEqual([runs[0].options.model, runs[0].options.effort, runs[0].options.permissionMode], ['claude-opus-5.5', 'high', 'plan']);
    assert.deepEqual([chosen.model, chosen.effort], ['claude-opus-5.5', 'high'], 'the start says what its first turn runs with');
    await startSession({ ...base, provider: 'codex', effort: 'low' }, { userId, runtime: runtime(runs) }, dependencies);
    assert.equal(runs[1].options.effort, 'low', 'an effort alone is checked against the default model');
    const agCarbon = await startSession(
      { ...base, provider: 'antigravity', model: 'gemini-4-carbon', effort: 'extra_high', permissionMode: 'bypassPermissions' },
      { userId, runtime: runtime(runs) },
      dependencies,
    );
    assert.equal(runs[2].provider, 'antigravity');
    assert.deepEqual([runs[2].options.model, runs[2].options.effort, runs[2].options.permissionMode], ['gemini-4-carbon', 'extra_high', 'bypassPermissions']);
    assert.deepEqual([agCarbon.provider, agCarbon.model, agCarbon.effort], ['antigravity', 'gemini-4-carbon', 'extra_high']);
    const agNeonDefault = await startSession(
      { ...base, provider: 'antigravity' },
      { userId, runtime: runtime(runs) },
      { ...dependencies, options: async () => ({ ...(await options()), antigravity: agent([{ value: 'gemini-4-neon', efforts: ['high', 'extra_high'] }], ['default', 'bypassPermissions']) }) },
    );
    assert.equal(runs[3].options.model, 'gemini-4-neon', 'unspecified antigravity start resolves to the machine\'s Carbon/Neon default');
    assert.equal(agNeonDefault.model, 'gemini-4-neon');
    for (const [bad, message] of [
      [{ model: 'gpt-6.1-sol' }, /no claude model/], [{ model: 'claude-haiku-5.5', effort: 'high' }, /effort high/],
      [{ permissionMode: 'auto' }, /permission mode auto/],
      [{ provider: 'antigravity' as const, model: 'gemini-3.8-flash' }, /no antigravity model/],
    ] as const) {
      await assert.rejects(startSession({ ...base, ...bad }, { userId, runtime: runtime(runs) }, dependencies), { code: 'SESSION_START_INVALID', message });
    }
    await assert.rejects(
      startSession(
        { ...base, provider: 'antigravity' },
        { userId, runtime: runtime(runs) },
        { ...dependencies, options: async () => ({ ...(await options()), antigravity: { available: true, defaultModel: null, permissionModes: ['default'], defaultPermissionMode: 'default', models: [] } }) },
      ),
      { code: 'SESSION_START_INVALID', message: /Carbon or Neon/ },
    );
    assert.equal(runs.length, 4, 'a refused choice starts nothing');

    const copilot = await startSession({ ...base, provider: 'copilot', model: 'gpt-6.1', effort: 'high', permissionMode: 'auto' }, { userId, runtime: runtime(runs) }, dependencies);
    assert.deepEqual([copilot.provider, copilot.model, copilot.effort], ['copilot', 'gpt-6.1', 'high']);
    assert.deepEqual([runs[4].provider, runs[4].options.permissionMode], ['copilot', 'auto']);
    await assert.rejects(startSession({ ...base, provider: 'copilot', model: 'claude-opus-5.5' }, { userId, runtime: runtime(runs) }, dependencies),
      { code: 'SESSION_START_INVALID', message: /no copilot model/ });
    assert.equal(runs.length, 5);
  });
});

test('an idle session takes one more turn as typed, with a checked model; its last reply reads back as text', async () => {
  await withNode(async ({ userId, root }) => {
    const runs: RunCall[] = [];
    const options = async () => ({
      claude: { available: true, defaultModel: 'claude-opus-5.5', permissionModes: ['default', 'bypassPermissions', 'plan'], defaultPermissionMode: null,
        models: [{ value: 'claude-opus-5.5', label: 'Opus', description: '', efforts: ['high'], defaultEffort: 'high' }] },
      codex: { available: true, defaultModel: null, permissionModes: [], defaultPermissionMode: null, models: [] },
      antigravity: { available: true, defaultModel: 'gemini-4-carbon', permissionModes: ['default', 'acceptEdits', 'bypassPermissions', 'plan'], defaultPermissionMode: 'default',
        models: [
          { value: 'gemini-4-carbon', label: 'Gemini 4 Carbon', description: '', efforts: ['high', 'extra_high'], defaultEffort: 'high' },
          { value: 'gemini-4-neon', label: 'Gemini 4 Neon', description: '', efforts: ['high', 'extra_high'], defaultEffort: 'high' },
        ] },
    });
    const runTurn = (await import('@/modules/websocket/index.js')).runDetachedChatTurn;
    const started = await startSession({ path: root, provider: 'claude', text: '诊断 #7', branch: null, workbenchProjectId: null },
      { userId, runtime: runtime(runs) }, { directory: async (value: string) => value, register: async () => {}, createWorktree: async () => { throw new Error('none'); }, runTurn });
    chatRunRegistry.clearAll();
    const turn = await continueSession({ sessionId: started.sessionId, text: '按诊断方案执行', permissionMode: 'bypassPermissions', effort: 'high' },
      { userId, runtime: runtime(runs) }, { runTurn, options });
    assert.equal(runs[1].command, '按诊断方案执行', 'the owner\'s message is not wrapped');
    assert.equal(turn.effort, 'high', 'the turn says what it runs with');
    assert.equal(runs[1].options.permissionMode, 'bypassPermissions');
    chatRunRegistry.clearAll();
    await assert.rejects(continueSession({ sessionId: started.sessionId, text: 'x', model: 'gpt-6.1-sol' }, { userId, runtime: runtime(runs) }, { runTurn, options }),
      { code: 'SESSION_START_INVALID' });
    await assert.rejects(continueSession({ sessionId: started.sessionId, text: 'x' }, { userId, runtime: runtime(runs, { busy: true }) }, { runTurn, options }),
      { code: 'SESSION_TURN_BUSY' });
    // Claude keeps its background tasks across turns, so a turn may run beside them.
    const beside = await continueSession({ sessionId: started.sessionId, text: 'x', overBackgroundWork: true }, { userId, runtime: runtime(runs, { busy: true }) }, { runTurn, options });
    assert.equal(beside.sessionId, started.sessionId);
    chatRunRegistry.clearAll();
    await assert.rejects(continueSession({ sessionId: 'nope', text: 'x' }, { userId, runtime: runtime(runs) }, { runTurn, options }), { code: 'SESSION_TURN_NO_SESSION' });

    const agStarted = await startSession(
      { path: root, provider: 'antigravity', text: '诊断 #8', branch: null, workbenchProjectId: null, model: 'gemini-4-carbon', effort: 'high', permissionMode: 'bypassPermissions' },
      { userId, runtime: runtime(runs) },
      { directory: async (value: string) => value, register: async () => {}, createWorktree: async () => { throw new Error('none'); }, runTurn, options },
    );
    chatRunRegistry.clearAll();
    const agTurn = await continueSession(
      { sessionId: agStarted.sessionId, text: '重新诊断 #8', model: 'gemini-4-neon', effort: 'extra_high', permissionMode: 'bypassPermissions' },
      { userId, runtime: runtime(runs) },
      { runTurn, options },
    );
    assert.deepEqual([agTurn.provider, agTurn.model, agTurn.effort], ['antigravity', 'gemini-4-neon', 'extra_high']);
    chatRunRegistry.clearAll();
    await assert.rejects(continueSession({ sessionId: agStarted.sessionId, text: 'x', overBackgroundWork: true }, { userId, runtime: runtime(runs, { busy: true }) }, { runTurn, options }),
      { code: 'SESSION_TURN_BUSY' });
    await assert.rejects(continueSession({ sessionId: agStarted.sessionId, text: 'x', model: 'gemini-3.8-flash' }, { userId, runtime: runtime(runs) }, { runTurn, options }),
      { code: 'SESSION_START_INVALID' });

    const message = (role: 'user' | 'assistant', kind: string, content: string, timestamp: string, model?: string) =>
      ({ id: timestamp, sessionId: started.sessionId, provider: 'claude', role, kind, content, timestamp, ...(model ? { model } : {}) }) as never;
    const asked = [message('user', 'text', '诊断 #7', 't1'), message('assistant', 'text', 'old', 't2', 'opus'), message('user', 'text', '再看看', 't3')];
    const reply = await lastReply(started.sessionId, runtime(runs), async () => ({ messages: [
      ...asked, message('assistant', 'tool_use', 'grep', 't4'), message('user', 'tool_result', 'match', 't5'), message('assistant', 'text', '根因在重试', 't6', 'opus'),
      message('assistant', 'text', '<diagnosis>{}</diagnosis>', 't7', 'opus'),
    ] }), () => 'completed');
    assert.deepEqual(reply, { sessionId: started.sessionId, busy: false, turn: false, failed: false, text: '根因在重试\n\n<diagnosis>{}</diagnosis>', at: 't7' });

    // A turn that ended in an error failed, and so did one only Claude Code itself answered (an API error, a usage limit), even once the run is forgotten.
    const apiError = message('assistant', 'text', 'API Error: 422 {"type":"error"}', 't8');
    assert.equal((await lastReply(started.sessionId, runtime(runs), async () => ({ messages: [...asked, apiError] }), () => null)).failed, true);
    assert.equal((await lastReply(started.sessionId, runtime(runs), async () => ({ messages: [...asked, message('assistant', 'text', '一半', 't8', 'opus')] }),
      () => 'failed')).failed, true);
    assert.equal((await lastReply(started.sessionId, runtime(runs, { busy: true }), async () => ({ messages: [...asked, apiError] }), () => null)).failed, false,
      'a running turn has not failed yet');
    const between = await lastReply(started.sessionId, runtime(runs, { busy: true }), async () => ({ messages: asked }), () => null);
    assert.deepEqual([between.busy, between.turn], [true, false], 'background work alone is no turn: the reply stands');

    // What only the user can answer keeps a turn running for as long as they do not.
    const waiting = async (pending: unknown[], busy = true) =>
      (await lastReply(started.sessionId, runtime(runs, { busy, pending }), async () => ({ messages: asked }), () => null)).waiting;
    assert.equal(await waiting([]), undefined);
    assert.deepEqual(await waiting([{ requestId: 'r1', toolName: 'Bash', input: { command: 'ls' } }]), { kind: 'permission', text: 'Bash' });
    assert.deepEqual(await waiting([{ requestId: 'r1', toolName: 'AskUserQuestion', input: { questions: [{ question: '用哪个库？' }, { question: '几号上线？' }] } }]),
      { kind: 'question', text: '用哪个库？\n几号上线？' });
    assert.equal(await waiting([{ requestId: 'r1', toolName: 'Bash' }], false), undefined);
  });
});

test('the turn and last-reply routes check their input; an unknown session is a 404', async () => {
  const runs: RunCall[] = [];
  await withRoutes(async ({ postTo, get }) => {
    const turn = { turnId: 'turn-0123456789', text: '按诊断方案执行' };
    for (const bad of [{ ...turn, turnId: 'x' }, { ...turn, text: '' }, { ...turn, extra: 1 }, { ...turn, model: '' }]) {
      assert.equal((await postTo('/sessions/s-1/turn', bad)).status, 400, JSON.stringify(bad));
    }
    const missing = await postTo('/sessions/s-1/turn', turn);
    assert.equal(missing.body.error.code, 'SESSION_TURN_NO_SESSION');
    assert.equal((await postTo('/sessions/s-1/turn', turn)).body.error.code, 'SESSION_TURN_NO_SESSION', 'a refused turn may be sent again');
    assert.equal((await get('/sessions/s-1/last-reply')).status, 404);
    assert.equal((await get('/sessions/a%20b/last-reply')).status, 400);
    assert.equal(runs.length, 0);
  }, runs);
});

test('the session start route validates its input, exposes antigravity Carbon/Neon start-options, and lets a refused start be retried', async (t) => {
  const runs: RunCall[] = [];
  await withRoutes(async ({ postTo, get }) => {
    t.mock.method(providerModelsService, 'getProviderModels', async (provider: string) => {
      if (provider === 'antigravity') {
        return {
          DEFAULT: 'gemini-3.8-flash',
          OPTIONS: [
            { value: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', description: '' },
            { value: 'gemini-4-carbon', label: 'Gemini 4 Carbon', description: '', effort: { default: 'high', values: [{ value: 'high' }, { value: 'extra_high' }] } },
            { value: 'gemini-4-neon', label: 'Gemini 4 Neon', description: '', effort: { default: 'high', values: [{ value: 'high' }, { value: 'extra_high' }] } },
            { value: 'gemini-4-argon', label: 'Gemini 4 Argon', description: '' },
          ],
        };
      }
      if (provider === 'copilot') {
        return {
          DEFAULT: 'auto',
          OPTIONS: [
            { value: 'auto', label: 'Auto', description: 'GitHub Copilot picks a model for each task' },
            { value: 'gemini-4-argon', label: 'Gemini 4 Argon', description: '', effort: { default: 'medium', values: [{ value: 'low' }, { value: 'medium' }] } },
          ],
        };
      }
      return { DEFAULT: '', OPTIONS: [] };
    });
    const opts = await get('/sessions/start-options');
    assert.equal(opts.status, 200);
    assert.equal(opts.body.data.agents.antigravity?.available, true);
    assert.equal(opts.body.data.agents.antigravity?.defaultPermissionMode, 'default');
    assert.deepEqual(opts.body.data.agents.antigravity?.permissionModes, ['default', 'acceptEdits', 'bypassPermissions', 'plan']);
    assert.deepEqual(
      opts.body.data.agents.antigravity?.models.map((entry: { value: string }) => entry.value),
      ['gemini-4-carbon', 'gemini-4-neon'],
      'start-options excludes non-Carbon/Neon models such as argon and flash',
    );
    assert.equal(opts.body.data.agents.antigravity?.defaultModel, 'gemini-4-carbon');
    assert.deepEqual(opts.body.data.agents.copilot, {
      available: true, defaultModel: 'auto', defaultPermissionMode: 'default',
      permissionModes: ['default', 'auto', 'acceptEdits', 'bypassPermissions', 'plan'],
      models: [
        { value: 'auto', label: 'Auto', description: 'GitHub Copilot picks a model for each task', efforts: [], defaultEffort: null },
        { value: 'gemini-4-argon', label: 'Gemini 4 Argon', description: '', efforts: ['low', 'medium'], defaultEffort: 'medium' },
      ],
    }, 'every model of the Copilot account is offered');

    const start = { startId: 'start-0123456789', path: '/etc/codey', provider: 'claude', text: 'Fix it', branch: 'codey/wi-7' };
    for (const bad of [{ ...start, startId: 'x' }, { ...start, provider: 'cursor' }, { ...start, text: '' }, { ...start, extra: 1 },
      { ...start, workbenchProjectId: 'nope' }, { ...start, path: '' }, { ...start, model: '' }, { ...start, effort: 3 },
      { ...start, permissionMode: 'x'.repeat(201) }, { ...start, task: { name: 'codey-ado-7', branch: 'codey/wi-7' } },
      { ...start, branch: null, task: { name: '../x', branch: 'codey/wi-7' } }, { ...start, branch: null, task: { name: 'codey-ado-7', branch: '-x' } },
      { ...start, branch: null, task: { name: 'codey-ado-7', branch: 'codey/wi-7', link: 'http://x' } },
      { ...start, branch: null, task: { name: 'codey-ado-7', branch: 'codey/wi-7', extra: 1 } }]) {
      assert.equal((await postTo('/sessions/start', bad)).status, 400, JSON.stringify(bad).slice(0, 80));
    }
    const refused = await postTo('/sessions/start', start);
    assert.equal(refused.body.error.code, 'SESSION_START_INVALID_PATH');
    assert.equal((await postTo('/sessions/start', start)).body.error.code, 'SESSION_START_INVALID_PATH', 'not reported as in progress');
    const agRefused = await postTo('/sessions/start', { ...start, startId: 'start-antigravity01', provider: 'antigravity' });
    assert.equal(agRefused.body.error.code, 'SESSION_START_INVALID_PATH', 'antigravity passes provider validation');
    const copilotRefused = await postTo('/sessions/start', { ...start, startId: 'start-copilot00001', provider: 'copilot' });
    assert.equal(copilotRefused.body.error.code, 'SESSION_START_INVALID_PATH', 'copilot passes provider validation');
    assert.equal(runs.length, 0);
  }, runs);
});

/** A runtime with the live view's parts: approvals, background work, and a Stop that may not confirm. */
function liveRuntime() {
  const state = {
    pending: [] as unknown[],
    resolved: [] as Array<{ requestId: string; decision: Record<string, unknown> }>,
    aborts: [] as Array<{ sessionId: string; options: unknown }>,
    abortConfirms: true,
    background: false,
  };
  const gateway = {
    hasRuntime: () => true,
    run: async () => {},
    abort: async (_provider: string, sessionId: string, options: unknown) => {
      state.aborts.push({ sessionId, options });
      return state.abortConfirms;
    },
    hasBackgroundWork: () => state.background,
    getPendingApprovalsForSession: () => state.pending,
    resolveToolApproval: (requestId: string, decision: Record<string, unknown>) => {
      state.resolved.push({ requestId, decision });
      state.pending = state.pending.filter((request) => (request as { requestId?: string }).requestId !== requestId);
    },
  };
  return { state, gateway };
}

const ORIGIN = { messageId: 'msg_0123456789abcdef', user: 'alice', relation: 'other_user' as const };

function startMessageRun(sessionId: string, userId: number, origin: typeof ORIGIN | null = ORIGIN) {
  const run = chatRunRegistry.startRun({ appSessionId: sessionId, provider: 'claude', providerSessionId: null, connection: null, userId });
  assert.ok(run);
  run.origin = origin;
  return run;
}

function sendEvents(run: { writer: { send(message: unknown): void } }, count: number) {
  for (let index = 0; index < count; index += 1) {
    run.writer.send({ kind: 'stream_delta', provider: 'claude', sessionId: 'claude-live', content: `part ${index}` });
  }
}

test('the live view reads the session\'s run in pages, from its start for another run, and after it ends', async () => {
  const { state, gateway } = liveRuntime();
  await withRoutes(async ({ userId, root, get }) => {
    sessionsDb.createAppSession('live-1', 'claude', root, 'Shared');
    sessionsDb.assignProviderSessionId('live-1', 'claude-live');
    assert.deepEqual((await get('/sessions/live-1/live')).body.data, {
      sessionId: 'live-1', provider: 'claude', run: null, events: [], reset: false, more: false, background: false, pendingPermissions: [],
    });
    assert.equal((await get('/sessions/claude-live/live')).body.error.code, 'SESSION_MESSAGE_NO_SESSION', 'only CloudCLI\'s session ID');
    assert.equal((await get('/sessions/nope/live')).status, 404);

    const run = startMessageRun('live-1', userId);
    sendEvents(run, 3);
    state.background = true;
    state.pending = [
      { requestId: 'req-1', toolName: 'AskUserQuestion', input: { questions: [] }, context: { x: 1 }, sessionId: 'live-1', receivedAt: new Date(1_000) },
      { requestId: 'req-2', toolName: 'Bash', input: { command: 'ls' }, sessionId: 'live-1', provider: 'codex' },
      { toolName: 'no id' },
    ];
    const live = (await get('/sessions/live-1/live')).body.data;
    assert.deepEqual(live.run, {
      id: run.id, status: 'running', startedAt: run.startedAt, completedAt: null, outcome: null, lastSeq: 3, canInterrupt: true, origin: ORIGIN,
    });
    assert.deepEqual(live.events.map((event: { seq: number; runId: string; sessionId: string }) => [event.seq, event.runId, event.sessionId]),
      [[1, run.id, 'live-1'], [2, run.id, 'live-1'], [3, run.id, 'live-1']]);
    assert.equal(live.background, true);
    assert.deepEqual(live.pendingPermissions, [
      { requestId: 'req-1', toolName: 'AskUserQuestion', input: { questions: [] }, receivedAt: 1_000 },
      { requestId: 'req-2', toolName: 'Bash', input: { command: 'ls' }, receivedAt: null },
    ]);

    const seqs = async (query: string) => (await get(`/sessions/live-1/live?${query}`)).body.data.events.map((event: { seq: number }) => event.seq);
    assert.deepEqual(await seqs(`afterSeq=2&runId=${run.id}`), [3]);
    assert.deepEqual(await seqs('afterSeq=2&runId=run-00000000-gone'), [1, 2, 3], 'another run: from this one\'s start');
    assert.deepEqual(await seqs('afterSeq=2'), [1, 2, 3]);

    sendEvents(run, 600);
    const page = (await get(`/sessions/live-1/live?afterSeq=3&runId=${run.id}`)).body.data;
    assert.equal(page.events.length, 500);
    assert.equal(page.more, true);
    const rest = (await get(`/sessions/live-1/live?afterSeq=503&runId=${run.id}`)).body.data;
    assert.equal(rest.events.length, 100);
    assert.equal(rest.more, false);
    assert.equal(rest.reset, false);
    sendEvents(run, 5_000);
    assert.equal((await get(`/sessions/live-1/live?afterSeq=503&runId=${run.id}`)).body.data.reset, true, 'events after 503 were dropped');

    run.writer.sendComplete({ exitCode: 0, aborted: true });
    const ended = (await get(`/sessions/live-1/live?afterSeq=5603&runId=${run.id}`)).body.data;
    assert.deepEqual(ended.events.map((event: { kind: string }) => event.kind), ['complete']);
    assert.equal(ended.run.status, 'completed');
    assert.equal(ended.run.outcome, 'interrupted');
    assert.equal(ended.run.canInterrupt, false);
    assert.equal(typeof ended.run.completedAt, 'number');

    for (const bad of ['afterSeq=-1', 'afterSeq=1.5', 'afterSeq=', 'afterSeq=1&afterSeq=2', 'runId=short', `runId=${'x'.repeat(81)}`, 'since=1']) {
      assert.equal((await get(`/sessions/live-1/live?${bad}`)).status, 400, bad);
    }

    // Large events (tool output, screenshots) come in pages the Portal can read.
    sessionsDb.createAppSession('live-big', 'claude', root, 'Large');
    const big = startMessageRun('live-big', userId);
    for (let index = 0; index < 30; index += 1) {
      big.writer.send({ kind: 'tool_result', provider: 'claude', sessionId: 'x', content: 'x'.repeat(400_000) });
    }
    const first = (await get(`/sessions/live-big/live?runId=${big.id}`)).body.data;
    assert.ok(first.events.length > 0 && first.events.length < 30, `${first.events.length} events`);
    assert.equal(first.more, true);
    const second = (await get(`/sessions/live-big/live?runId=${big.id}&afterSeq=${first.events.at(-1).seq}`)).body.data;
    assert.equal(first.events.length + second.events.length, 30);
    assert.equal(second.more, false);
  }, [], gateway);
});

test('another user can stop only the running turn their message started', async () => {
  const { state, gateway } = liveRuntime();
  await withRoutes(async ({ userId, root, postTo }) => {
    sessionsDb.createAppSession('live-2', 'claude', root, 'Shared');
    const abort = (body: unknown) => postTo('/sessions/live-2/abort', body);
    const turn = { runId: 'run-00000000-none', messageId: ORIGIN.messageId };
    assert.equal((await abort(turn)).body.error.code, 'NO_ACTIVE_RUN');
    assert.equal((await postTo('/sessions/nope/abort', turn)).body.error.code, 'SESSION_MESSAGE_NO_SESSION');

    const owners = startMessageRun('live-2', userId, null);
    assert.equal((await abort({ ...turn, runId: owners.id })).body.error.code, 'ABORT_FORBIDDEN', 'the owner\'s own turn');
    owners.writer.sendComplete({ exitCode: 0 });

    const run = startMessageRun('live-2', userId);
    for (const bad of [{ ...turn, runId: run.id, extra: 1 }, { runId: run.id }, { ...turn, runId: 7 }, { ...turn, runId: run.id, messageId: 'x' }]) {
      assert.equal((await abort(bad)).status, 400, JSON.stringify(bad));
    }
    const stale = await abort(turn);
    assert.deepEqual([stale.status, stale.body.error.code], [409, 'ABORT_STALE_RUN']);
    const forbidden = await abort({ runId: run.id, messageId: 'msg_1123456789abcdef' });
    assert.deepEqual([forbidden.status, forbidden.body.error.code], [403, 'ABORT_FORBIDDEN']);
    assert.equal(state.aborts.length, 0);

    state.abortConfirms = false;
    const unconfirmed = await abort({ ...turn, runId: run.id });
    assert.deepEqual([unconfirmed.status, unconfirmed.body.error.code], [409, 'ABORT_UNCONFIRMED']);
    assert.equal(run.status, 'running', 'an unconfirmed stop leaves the run going');

    state.abortConfirms = true;
    const stopped = await abort({ ...turn, runId: run.id });
    assert.deepEqual([stopped.status, stopped.body.data], [200, { stopped: true }]);
    assert.deepEqual(state.aborts.at(-1), { sessionId: 'live-2', options: { allowExternalTurn: false } });
    assert.equal(run.status, 'completed');
    assert.equal(run.outcome, 'interrupted');
    assert.equal(run.events.at(-1)?.kind, 'complete');
  }, [], gateway);
});

test('the owner\'s Portal ends a session\'s turn and what it left in the background, and leaves an idle one alone', async () => {
  const { state, gateway } = liveRuntime();
  await withRoutes(async ({ userId, root, postTo }) => {
    sessionsDb.createAppSession('live-stop', 'claude', root, 'Work item');
    const stop = () => postTo('/sessions/live-stop/stop', {});
    assert.equal((await postTo('/sessions/nope/stop', {})).body.error.code, 'SESSION_MESSAGE_NO_SESSION');
    assert.deepEqual((await stop()).body.data, { stopped: false });
    assert.equal(state.aborts.length, 0);

    const run = startMessageRun('live-stop', userId, null);
    state.abortConfirms = false;
    const unconfirmed = await stop();
    assert.deepEqual([unconfirmed.status, unconfirmed.body.error.code], [409, 'SESSION_TURN_STOP_UNCONFIRMED']);
    assert.equal(run.status, 'running');
    state.abortConfirms = true;
    assert.deepEqual((await stop()).body.data, { stopped: true });
    assert.equal(run.outcome, 'interrupted');

    // Claude's runtime closes the process that holds it, and answers false: no turn was running.
    state.background = true;
    state.abortConfirms = false;
    const before = state.aborts.length;
    assert.deepEqual((await stop()).body.data, { stopped: true }, 'a background task between turns');
    assert.equal(state.aborts.length, before + 1);
  }, [], gateway);
});

test('another user answers only a waiting request of their own turn, once, and edits only a question\'s answers', async () => {
  const { state, gateway } = liveRuntime();
  await withRoutes(async ({ userId, root, postTo }) => {
    sessionsDb.createAppSession('live-3', 'claude', root, 'Shared');
    const answer = (requestId: string, body: unknown) => postTo(`/sessions/live-3/permissions/${requestId}`, body);
    const decision = { runId: 'run-00000000-none', messageId: ORIGIN.messageId, allow: true };
    assert.equal((await answer('req-1', decision)).body.error.code, 'NO_ACTIVE_RUN');

    const run = startMessageRun('live-3', userId);
    state.pending = [
      { requestId: 'req-1', toolName: 'AskUserQuestion', input: { questions: [{ question: 'Which?' }] }, sessionId: 'live-3', receivedAt: new Date() },
      { requestId: 'req-2', toolName: 'Bash', input: { command: 'ls' }, sessionId: 'live-3', receivedAt: new Date() },
    ];
    const mine = { ...decision, runId: run.id };
    assert.equal((await answer('req-1', decision)).body.error.code, 'ABORT_STALE_RUN');
    assert.equal((await answer('req-1', { ...mine, messageId: 'msg_1123456789abcdef' })).body.error.code, 'ABORT_FORBIDDEN');
    const gone = await answer('req-9', mine);
    assert.deepEqual([gone.status, gone.body.error.code], [404, 'PERMISSION_NOT_PENDING']);
    for (const [requestId, bad] of [
      ['req-1', { ...mine, allow: 'yes' }], ['req-1', { ...mine, rememberEntry: 'Bash(ls:*)' }], ['req-1', { ...mine, updatedInput: [] }],
      ['req-1', { ...mine, message: 'x'.repeat(4_001) }], ['req 1', mine], ['req-2', { ...mine, updatedInput: { command: 'rm -rf ~' } }],
    ] as const) {
      assert.equal((await answer(requestId, bad)).status, 400, JSON.stringify(bad).slice(0, 80));
    }
    assert.equal(state.resolved.length, 0);

    const answers = { questions: [{ question: 'Which?' }], answers: { 'Which?': 'The first' } };
    const answered = await answer('req-1', { ...mine, updatedInput: answers });
    assert.deepEqual([answered.status, answered.body.data], [200, { resolved: true }]);
    assert.equal((await answer('req-1', mine)).body.error.code, 'PERMISSION_NOT_PENDING', 'answered already');
    assert.equal((await answer('req-2', { ...mine, allow: false, message: 'Not now' })).status, 200);
    assert.deepEqual(state.resolved, [
      { requestId: 'req-1', decision: { allow: true, updatedInput: answers } },
      { requestId: 'req-2', decision: { allow: false, message: 'Not now' } },
    ]);
  }, [], gateway);
});

test('a session is asked on the side once per ID, and its answer is read when it is there', async () => {
  const asked: Array<{ provider: string; request: Record<string, unknown> }> = [];
  let answer: (outcome: unknown) => void = () => undefined;
  const gateway = {
    hasRuntime: () => true, getPendingApprovalsForSession: () => [], run: async () => undefined, abort: async () => true,
    askSideQuestion: (provider: string, request: Record<string, unknown>) => {
      asked.push({ provider, request });
      return new Promise((resolve) => { answer = resolve; });
    },
  };
  await withRoutes(async ({ root, postTo, get }) => {
    sessionsDb.createAppSession('app-1', 'claude', root, 'Plan');
    sessionsDb.assignProviderSessionId('app-1', 'native-1');
    sessionsDb.createAppSession('app-2', 'antigravity', root, 'Plan');
    const ask = { askId: 'draft-0001', question: 'How?' };
    // The first look is still open when the answer comes.
    const first = postTo('/sessions/app-1/ask', ask);
    while (!asked.length) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual([asked[0]!.provider, asked[0]!.request.appSessionId, asked[0]!.request.providerSessionId, asked[0]!.request.question], ['claude', 'app-1', 'native-1', 'How?']);
    answer({ status: 'done', answer: 'Like this.' });
    assert.deepEqual((await first).body.data, { state: 'done', answer: 'Like this.' });
    assert.deepEqual((await postTo('/sessions/app-1/ask', ask)).body.data, { state: 'done', answer: 'Like this.' });
    assert.deepEqual((await get('/sessions/app-1/ask/draft-0001')).body.data, { state: 'done', answer: 'Like this.' });
    assert.equal(asked.length, 1);

    assert.equal((await get('/sessions/app-1/ask/draft-0002')).status, 404);
    assert.equal((await get('/sessions/app-2/ask/draft-0001')).status, 404, 'an answer stays with its session');
    assert.equal((await postTo('/sessions/nope/ask', ask)).status, 404);
    assert.equal((await postTo('/sessions/app-1/ask', { askId: 'x', question: 'How?' })).status, 400);
    assert.equal((await postTo('/sessions/app-1/ask', { askId: 'draft-0003', question: ' ' })).status, 400);
    assert.deepEqual((await postTo('/sessions/app-2/ask', { askId: 'draft-0004', question: 'How?' })).body.data, { state: 'failed', error: 'antigravity sessions cannot be asked on the side.' });
    sessionsDb.createAppSession('app-3', 'copilot', root, 'Plan');
    const copilotAnswer = postTo('/sessions/app-3/ask', { askId: 'draft-0006', question: 'How?' });
    while (asked.length < 2) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(asked[1]!.provider, 'copilot');
    answer({ status: 'done', answer: 'Like that.' });
    assert.deepEqual((await copilotAnswer).body.data, { state: 'done', answer: 'Like that.' });

    // One nobody answers is given up, and the question is told to stop.
    const slow = { sessionId: 'app-1', askId: 'draft-0005', question: 'How?' };
    assert.deepEqual(await askSession(slow, gateway as never, { waitMs: 1, limitMs: 30 }), { state: 'running' });
    assert.deepEqual(await askSession(slow, gateway as never, { waitMs: 1000, limitMs: 30 }), { state: 'failed', error: 'The session took too long to answer.' });
    assert.equal((asked[2]!.request.signal as AbortSignal).aborted, true);
    const session = (await get('/sessions/app-1')).body.data;
    assert.deepEqual([session.model, session.effort, session.permissionMode], [null, null, null]);
  }, [], gateway);
});

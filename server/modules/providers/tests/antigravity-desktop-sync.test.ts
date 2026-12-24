import assert from 'node:assert/strict';
import { access, chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import Database from 'better-sqlite3';

import { closeConnection, initializeDatabase, sessionPinsDb, sessionsDb, userDb } from '@/modules/database/index.js';
import { getProjectsWithSessions } from '@/modules/projects/index.js';
import { broadcastSessionUpserted, connectedClients } from '@/modules/websocket/index.js';
import {
  AntigravityDesktopClient,
  discoverAntigravityDesktopEndpoint,
  findDesktopProjectIdForPath,
} from '@/modules/providers/list/antigravity/antigravity-desktop.client.js';
import {
  desktopConversationDbPath,
  desktopTranscriptPath,
  extractDesktopUserPromptText,
  normalizeDesktopTranscriptRows,
  parseAnnotationPbtxt,
} from '@/modules/providers/list/antigravity/antigravity-desktop-store.service.js';
import {
  AntigravityForkProvider,
  cancelNonTerminalStatusInStepPayload,
  sanitizeAntigravityTrajectoriesDir,
  sanitizeAntigravityTrajectoryDb,
  stripUserConfigFromStepPayload,
} from '@/modules/providers/list/antigravity/antigravity-fork.provider.js';
import { createAntigravityRuntime } from '@/modules/providers/list/antigravity/antigravity-runtime.provider.js';
import {
  AntigravitySessionsProvider,
  AntigravitySessionSynchronizer,
  antigravitySessionStore,
  synchronizeAntigravityDesktopSessions,
} from '@/modules/providers/list/antigravity/antigravity-sessions.provider.js';
import { readAntigravityTokenUsage } from '@/modules/providers/list/antigravity/antigravity-usage.service.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import { AppError } from '@/shared/index.js';
import type { AnyRecord, NormalizedMessage, ProviderRuntimeContext } from '@/shared/index.js';

type FakeDesktopServerState = {
  conversations: Map<string, AnyRecord>;
  calls: Array<{ method: string; body: AnyRecord; csrfToken?: string }>;
};

async function startFakeDesktopServer(state: FakeDesktopServerState) {
  const csrfToken = 'test-csrf-token-1234';
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) as AnyRecord : {};
    const method = (req.url ?? '').split('/').pop() ?? '';
    const token = typeof req.headers['x-antigravity-csrf-token'] === 'string'
      ? req.headers['x-antigravity-csrf-token']
      : undefined;
    state.calls.push({ method, body, csrfToken: token });

    if (token !== csrfToken) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'permission_denied' }));
      return;
    }

    if (method === 'ListConversations') {
      const includeArchived = Boolean(body.includeArchived);
      const list = [...state.conversations.values()].filter(
        (conv) => includeArchived || !conv.annotations?.archived,
      );
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ conversations: list }));
      return;
    }

    if (method === 'GetConversation') {
      const conv = state.conversations.get(String(body.conversationId ?? ''));
      if (!conv) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'not_found' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(conv));
      return;
    }

    if (method === 'UpdateConversation') {
      const conv = state.conversations.get(String(body.conversationId ?? ''));
      if (!conv) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'not_found' }));
        return;
      }
      const annotations = (body.annotations ?? {}) as AnyRecord;
      conv.annotations = { ...(conv.annotations ?? {}), ...annotations };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(conv));
      return;
    }

    if (method === 'DeleteConversation') {
      const id = String(body.conversationId ?? '');
      state.conversations.delete(id);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({}));
      return;
    }

    if (method === 'CreateConversation') {
      const id = '99999999-9999-4999-8999-999999999999';
      const now = new Date().toISOString();
      const conv = {
        id,
        metadata: { createTime: now, projectId: body.projectId, rootConversationId: id },
        annotations: { title: body.title ?? 'Created in Desktop', archived: false },
        state: { summary: body.prompt?.[0]?.text ?? '', runState: 'RUN_STATE_RUNNING', updateTime: now },
      };
      state.conversations.set(id, conv);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ conversation: conv }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: 'unimplemented' }));
  }).listen(0, '127.0.0.1');

  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return {
    port,
    csrfToken,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

async function withDesktopEnv(
  run: (ctx: {
    root: string;
    workspace: string;
    desktopHome: string;
    projectsDir: string;
    sdkHome: string;
    serverState: FakeDesktopServerState;
    serverPort: number;
    csrfToken: string;
  }) => Promise<void>,
) {
  const previous = { ...process.env };
  const root = await mkdtemp(path.join(os.tmpdir(), 'ag-desktop-sync-'));
  const workspace = path.join(root, 'workspace');
  const desktopHome = path.join(root, 'gemini', 'antigravity');
  const projectsDir = path.join(root, 'gemini', 'config', 'projects');
  const sdkHome = path.join(root, 'codey-antigravity');

  await mkdir(workspace, { recursive: true });
  await mkdir(path.join(desktopHome, 'daemon'), { recursive: true, mode: 0o700 });
  await mkdir(path.join(desktopHome, 'conversations'), { recursive: true });
  await mkdir(path.join(desktopHome, 'annotations'), { recursive: true });
  await mkdir(path.join(desktopHome, 'brain'), { recursive: true });
  await mkdir(projectsDir, { recursive: true });
  await mkdir(sdkHome, { recursive: true });

  const serverState: FakeDesktopServerState = { conversations: new Map(), calls: [] };
  const server = await startFakeDesktopServer(serverState);

  const discoveryFile = path.join(desktopHome, 'daemon', 'ls_test1234.json');
  await writeFile(discoveryFile, JSON.stringify({
    pid: process.pid,
    httpPort: server.port,
    httpsPort: 0,
    lsVersion: '2.37.0',
    csrfToken: server.csrfToken,
  }), { mode: 0o600 });
  await chmod(discoveryFile, 0o600);

  await writeFile(path.join(projectsDir, 'proj-1.json'), JSON.stringify({
    id: 'proj-1',
    name: 'workspace',
    projectResources: {
      resources: [{ gitFolder: { folderUri: pathToFileURL(workspace).href, defaultBranch: 'main' } }],
    },
  }));

  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  await writeFile(process.env.DATABASE_PATH, '');
  process.env.CODEY_ANTIGRAVITY_HOME = sdkHome;
  process.env.CODEY_ANTIGRAVITY_DESKTOP_HOME = desktopHome;
  // The running-sessions list looks here for turns the Copilot CLI runs.
  process.env.COPILOT_HOME = path.join(root, 'copilot');
  process.env.CODEY_ANTIGRAVITY_DESKTOP_PROJECTS_DIR = projectsDir;
  delete process.env.CODEY_MANAGED;

  closeConnection();
  await initializeDatabase();

  try {
    await run({
      root,
      workspace,
      desktopHome,
      projectsDir,
      sdkHome,
      serverState,
      serverPort: server.port,
      csrfToken: server.csrfToken,
    });
  } finally {
    connectedClients.clear();
    await server.close();
    closeConnection();
    for (const key of Object.keys(process.env)) {
      if (!(key in previous)) delete process.env[key];
    }
    Object.assign(process.env, previous);
    await rm(root, { recursive: true, force: true });
  }
}

function createSummariesDb(desktopHome: string, rows: Array<{
  conversation_id: string;
  title: string;
  workspace_uris: string;
  status?: string;
  project_id?: string;
  parent_conversation_id?: string;
  last_modified_time?: string;
  not_fully_idle?: number;
}>) {
  const dbPath = path.join(desktopHome, 'conversation_summaries.db');
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT "",
      preview TEXT NOT NULL DEFAULT "",
      step_count INTEGER NOT NULL DEFAULT 0,
      last_modified_time DATETIME NOT NULL,
      workspace_uris TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT "",
      source TEXT NOT NULL DEFAULT "",
      project_id TEXT NOT NULL DEFAULT "",
      parent_conversation_id TEXT NOT NULL DEFAULT "",
      not_fully_idle NUMERIC NOT NULL DEFAULT 0
    );
  `);
  const insert = db.prepare(`
    INSERT OR REPLACE INTO conversation_summaries
      (conversation_id, title, last_modified_time, workspace_uris, status, project_id, parent_conversation_id, not_fully_idle)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const row of rows) {
    insert.run(
      row.conversation_id,
      row.title,
      row.last_modified_time ?? '2026-12-02 10:00:00.000000000+00:00',
      row.workspace_uris,
      row.status ?? 'CASCADE_RUN_STATUS_IDLE',
      row.project_id ?? 'proj-1',
      row.parent_conversation_id ?? '',
      row.not_fully_idle ?? 0,
    );
  }
  db.close();
}

async function writeDesktopConversationFiles(
  desktopHome: string,
  conversationId: string,
  transcriptRows: AnyRecord[],
  options: { withWalFrame?: boolean; annotationPbtxt?: string } = {},
) {
  const transcriptFile = desktopTranscriptPath(conversationId, desktopHome);
  await mkdir(path.dirname(transcriptFile), { recursive: true });
  await writeFile(transcriptFile, `${transcriptRows.map((row) => JSON.stringify(row)).join('\n')}\n`);

  const dbPath = desktopConversationDbPath(conversationId, desktopHome);
  const db = new Database(dbPath);
  if (options.withWalFrame) {
    db.pragma('journal_mode = WAL');
    db.pragma('wal_autocheckpoint = 0');
  }
  db.exec('CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, data TEXT)');
  db.prepare('INSERT OR REPLACE INTO steps (idx, step_type, data) VALUES (?, ?, ?)').run(0, 14, 'main-row');
  if (options.withWalFrame) {
    db.prepare('INSERT OR REPLACE INTO steps (idx, step_type, data) VALUES (?, ?, ?)').run(1, 15, 'wal-row');
  }
  if (!options.withWalFrame) {
    db.close();
  }

  if (options.annotationPbtxt !== undefined) {
    await writeFile(path.join(desktopHome, 'annotations', `${conversationId}.pbtxt`), options.annotationPbtxt);
  }

  return {
    transcriptFile,
    dbPath,
    closeOpenDb: () => { if (options.withWalFrame) db.close(); },
  };
}

test('Desktop prompt extraction, pbtxt annotation parser, and transcript row normalization', () => {
  assert.equal(
    extractDesktopUserPromptText('<USER_REQUEST>\nHello Antigravity\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nTime\n</ADDITIONAL_METADATA>'),
    'Hello Antigravity',
  );
  assert.deepEqual(
    parseAnnotationPbtxt('title:"Sync Test"  archived:true  last_user_view_time:{seconds:1796211235}'),
    { title: 'Sync Test', archived: true },
  );

  const normalized = normalizeDesktopTranscriptRows([
    {
      step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE',
      created_at: '2026-12-02T10:00:00Z',
      content: '<USER_REQUEST>\nInspect repo\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>',
    },
    {
      step_index: 1, source: 'SYSTEM_SDK', type: 'SYSTEM_MESSAGE', status: 'DONE',
      created_at: '2026-12-02T10:00:00Z', content: 'hidden hook context',
    },
    {
      step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
      created_at: '2026-12-02T10:00:01Z', model: 'gemini-4-neon-xhigh',
      input_tokens: 1000, cache_read_tokens: 200, output_tokens: 50,
      tool_calls: [{ name: 'read_file', args: { Path: '/tmp/a.ts' } }],
    },
    {
      step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'DONE',
      created_at: '2026-12-02T10:00:02Z',
      content: 'Created At: 2026-12-02T10:00:01Z\nCompleted At: 2026-12-02T10:00:02Z\nconst x = 1;',
    },
    {
      step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
      created_at: '2026-12-02T10:00:03Z', model: 'gemini-4-neon-xhigh',
      input_tokens: 1100, cache_read_tokens: 300, output_tokens: 80,
      content: 'Found `x = 1`.',
    },
  ], 'sess-1');

  assert.equal(normalized.latestModel, 'gemini-4-neon');
  assert.equal(normalized.latestEffort, 'extra_high');
  assert.equal(normalized.messages.length, 4);
  assert.equal(normalized.messages[0].kind, 'text');
  assert.equal(normalized.messages[0].role, 'user');
  assert.equal(normalized.messages[0].content, 'Inspect repo');
  assert.equal(normalized.messages[1].kind, 'tool_use');
  assert.equal(normalized.messages[1].toolName, 'read_file');
  assert.equal(normalized.messages[2].kind, 'tool_result');
  assert.equal(normalized.messages[2].toolId, normalized.messages[1].toolId);
  assert.equal(normalized.messages[2].content, 'const x = 1;');
  assert.equal(normalized.messages[3].kind, 'text');
  assert.equal(normalized.messages[3].role, 'assistant');
  assert.equal(normalized.messages[3].content, 'Found `x = 1`.');
});

test('Antigravity Desktop discovery, sync, history, usage, subagent filtering, and archive/rename/delete roundtrip', async () => {
  await withDesktopEnv(async ({ workspace, desktopHome, projectsDir, serverState, serverPort }) => {
    const endpoint = await discoverAntigravityDesktopEndpoint(desktopHome);
    assert.equal(endpoint?.httpPort, serverPort);
    assert.equal(await findDesktopProjectIdForPath(workspace, projectsDir), 'proj-1');

    const mainId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const subagentId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const archivedId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

    createSummariesDb(desktopHome, [
      {
        conversation_id: mainId,
        title: 'Desktop Main Thread',
        workspace_uris: JSON.stringify([pathToFileURL(workspace).href]),
        status: 'CASCADE_RUN_STATUS_IDLE',
      },
      {
        conversation_id: subagentId,
        title: 'Hidden Subagent',
        workspace_uris: JSON.stringify([pathToFileURL(workspace).href]),
        parent_conversation_id: mainId,
      },
      {
        conversation_id: archivedId,
        title: 'Already Archived In Desktop',
        workspace_uris: JSON.stringify([pathToFileURL(workspace).href]),
      },
    ]);

    serverState.conversations.set(mainId, {
      id: mainId,
      metadata: { createTime: '2026-12-02T09:00:00Z', projectId: 'proj-1', rootConversationId: mainId },
      annotations: { title: 'Desktop Main Thread', archived: false },
      state: { summary: 'Initial prompt', runState: 'RUN_STATE_IDLE', updateTime: '2026-12-02T10:00:00Z' },
    });
    serverState.conversations.set(archivedId, {
      id: archivedId,
      metadata: { createTime: '2026-12-02T08:00:00Z', projectId: 'proj-1', rootConversationId: archivedId },
      annotations: { title: 'Already Archived In Desktop', archived: true },
      state: { summary: 'Old prompt', runState: 'RUN_STATE_IDLE', updateTime: '2026-12-02T08:30:00Z' },
    });

    await writeDesktopConversationFiles(desktopHome, mainId, [
      {
        step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE',
        created_at: '2026-12-02T09:00:00Z', content: '<USER_REQUEST>\nSync from Desktop\n</USER_REQUEST>',
      },
      {
        step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
        created_at: '2026-12-02T09:00:05Z', model: 'gemini-4-neon-xhigh',
        input_tokens: 400, cache_read_tokens: 600, output_tokens: 120,
        content: 'Synced answer from Desktop.',
      },
    ]);
    await writeDesktopConversationFiles(desktopHome, subagentId, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'subtask' },
    ]);
    await writeDesktopConversationFiles(desktopHome, archivedId, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'old task' },
    ], { annotationPbtxt: 'title:"Already Archived In Desktop" archived:true' });

    const sync = new AntigravitySessionSynchronizer();
    await sync.synchronize();

    // Subagent must not be indexed; main is active; archivedId reflects Desktop's archived flag.
    assert.equal(sessionsDb.getSessionById(subagentId), null);
    const mainRow = sessionsDb.getSessionById(mainId);
    assert.ok(mainRow);
    assert.equal(mainRow.provider, 'antigravity');
    assert.equal(mainRow.custom_name, 'Desktop Main Thread');
    assert.equal(Boolean(mainRow.isArchived), false);
    const archivedRow = sessionsDb.getSessionById(archivedId);
    assert.ok(archivedRow);
    assert.equal(Boolean(archivedRow.isArchived), true);

    // History + token usage read straight from Desktop's transcript_full.jsonl.
    const provider = new AntigravitySessionsProvider();
    const history = await provider.fetchHistory(mainId);
    assert.equal(history.total, 2);
    assert.equal(history.messages[0].content, 'Sync from Desktop');
    assert.equal(history.messages[1].content, 'Synced answer from Desktop.');
    const tokenUsage = history.tokenUsage as AnyRecord | undefined;
    assert.equal(tokenUsage?.used, 1120);
    assert.equal(tokenUsage?.sessionTokens, 1120);
    assert.equal(tokenUsage?.cacheReadTokens, 600);
    assert.equal(tokenUsage?.contextUsageAvailable, true);

    const directUsage = await readAntigravityTokenUsage(mainId, mainRow.jsonl_path!);
    assert.equal(directUsage.used, 1120);
    assert.equal(directUsage.sessionTokens, 1120);

    // Codey rename -> mirrored to Desktop ConversationService/UpdateConversation.
    sessionsService.renameSessionById(mainId, 'Renamed In Codey');
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(serverState.conversations.get(mainId)?.annotations?.title, 'Renamed In Codey');

    // Codey archive -> mirrored to Desktop; restore -> mirrored to Desktop.
    await sessionsService.deleteOrArchiveSessionById(mainId, { force: false });
    assert.equal(serverState.conversations.get(mainId)?.annotations?.archived, true);
    sessionsService.restoreSessionById(mainId);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(serverState.conversations.get(mainId)?.annotations?.archived, false);

    // Desktop archive -> reflected back into Codey on next poll.
    serverState.conversations.get(mainId)!.annotations.archived = true;
    const pollResult = await synchronizeAntigravityDesktopSessions();
    assert.deepEqual(pollResult.archived, [mainId]);
    assert.equal(Boolean(sessionsDb.getSessionById(mainId)?.isArchived), true);

    // Permanent deletion from Codey delegates to DeleteConversation and marks superseded.
    const deleted = await sessionsService.deleteOrArchiveSessionById(mainId, { force: true, deletedFromDisk: true });
    assert.equal(deleted.action, 'deleted');
    assert.equal(deleted.deletedFromDisk, true);
    assert.equal(serverState.conversations.has(mainId), false);
    assert.equal(sessionsDb.isProviderSessionSuperseded(mainId, 'antigravity'), true);
  });
});

test('Forking a Desktop session clones live WAL SQLite DB into an independent Codey SDK session, while direct follow-up fails closed', async () => {
  await withDesktopEnv(async ({ workspace, desktopHome, serverState }) => {
    const desktopId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    createSummariesDb(desktopHome, [{
      conversation_id: desktopId,
      title: 'Live Desktop Thread',
      workspace_uris: JSON.stringify([pathToFileURL(workspace).href]),
      status: 'CASCADE_RUN_STATUS_IDLE',
    }]);
    serverState.conversations.set(desktopId, {
      id: desktopId,
      metadata: { createTime: '2026-12-02T10:00:00Z', projectId: 'proj-1' },
      annotations: { title: 'Live Desktop Thread', archived: false },
      state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-02T10:05:00Z' },
    });

    const files = await writeDesktopConversationFiles(desktopHome, desktopId, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nHello\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-xhigh', content: 'Hi from Desktop' },
    ], { withWalFrame: true });

    try {
      await new AntigravitySessionSynchronizer().synchronize();

      // Direct follow-up on Desktop-owned session must fail closed with 409 guidance.
      const runtime = createAntigravityRuntime({ desktopHome, desktopPollMs: 25 });
      const events: NormalizedMessage[] = [];
      const context: ProviderRuntimeContext = {
        resolveProviderSessionId: () => desktopId,
        resolveResumeModel: async () => 'gemini-4-neon',
        getProviderModels: async () => ({ DEFAULT: 'gemini-4-neon', OPTIONS: [] }),
        isProviderInstalled: async () => true,
        normalizeMessage: () => [],
      };
      await assert.rejects(
        () => runtime.run('Follow up', { sessionId: desktopId, cwd: workspace }, { send: (m) => events.push(m as NormalizedMessage) }, context),
        /Antigravity Desktop.*Fork/i,
      );

      // Fork clones the live WAL SQLite DB into an isolated Codey SDK session.
      const forkProvider = new AntigravityForkProvider();
      const forked = await forkProvider.forkSession({
        providerSessionId: desktopId,
        jsonlPath: files.transcriptFile,
        projectPath: workspace,
        title: 'Forked From Desktop',
      });
      const forkMeta = await antigravitySessionStore.read(forked.providerSessionId);
      assert.equal(forkMeta?.sdkConversationId, desktopId);
      assert.equal(forkMeta?.forkedFromNativeId, desktopId);
      assert.equal(forkMeta?.model, 'gemini-4-neon');

      const forkedDbPath = path.join(antigravitySessionStore.directory(forked.providerSessionId), 'sdk', 'trajectories', `${desktopId}.db`);
      const verifyDb = new Database(forkedDbPath, { readonly: true });
      const rows = verifyDb.prepare('SELECT idx, data FROM steps ORDER BY idx').all();
      verifyDb.close();
      assert.deepEqual(rows, [
        { idx: 0, data: 'main-row' },
        { idx: 1, data: 'wal-row' },
      ]);

      const forkedJournal = await antigravitySessionStore.messages(forked.providerSessionId);
      assert.equal(forkedJournal.length, 2);
      assert.equal(forkedJournal[0].content, 'Hello');
      assert.equal(forkedJournal[1].content, 'Hi from Desktop');
    } finally {
      files.closeOpenDb();
    }
  });
});

test('prepareObservation streams active Desktop updates and completes when Desktop goes idle', async () => {
  await withDesktopEnv(async ({ workspace, desktopHome, projectsDir, serverState }) => {
    const desktopId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    createSummariesDb(desktopHome, [{
      conversation_id: desktopId,
      title: 'Running Desktop Thread',
      workspace_uris: JSON.stringify([pathToFileURL(workspace).href]),
      status: 'CASCADE_RUN_STATUS_RUNNING',
      not_fully_idle: 1,
    }]);
    serverState.conversations.set(desktopId, {
      id: desktopId,
      metadata: { createTime: '2026-12-02T11:00:00Z', projectId: 'proj-1' },
      annotations: { title: 'Running Desktop Thread', archived: false },
      state: { runState: 'RUN_STATE_RUNNING', updateTime: '2026-12-02T11:00:05Z' },
    });

    const files = await writeDesktopConversationFiles(desktopHome, desktopId, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nWatch me\n</USER_REQUEST>' },
    ]);

    await new AntigravitySessionSynchronizer().synchronize();

    // Active Desktop conversation also shows up in listRunningSessions.
    const running = await sessionsService.listRunningSessions();
    assert.ok(running.some((entry) => entry.sessionId === desktopId && entry.statusText === 'Running in Antigravity Desktop'));

    const runtime = createAntigravityRuntime({
      desktopClient: new AntigravityDesktopClient({ desktopHome }),
      desktopHome,
      desktopProjectsDir: projectsDir,
      desktopPollMs: 25,
    });
    const context: ProviderRuntimeContext = {
      resolveProviderSessionId: () => desktopId,
      resolveResumeModel: async () => undefined,
      getProviderModels: async () => ({ DEFAULT: 'gemini-4-neon', OPTIONS: [] }),
      isProviderInstalled: async () => true,
      normalizeMessage: () => [],
    };
    const observation = await runtime.prepareObservation!(desktopId, context);
    assert.ok(observation);

    const emitted: NormalizedMessage[] = [];
    const runPromise = observation.start({
      send: (msg) => { emitted.push(msg as NormalizedMessage); },
    });

    // Simulate Desktop appending an assistant reply and transitioning to IDLE.
    setTimeout(async () => {
      await writeFile(files.transcriptFile, [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nWatch me\n</USER_REQUEST>' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-xhigh', input_tokens: 100, output_tokens: 40, content: 'Live reply from Desktop' }),
      ].join('\n') + '\n');
      serverState.conversations.get(desktopId)!.state.runState = 'RUN_STATE_IDLE';
    }, 60);

    await runPromise;

    assert.ok(emitted.some((m) => m.kind === 'status' && m.text === 'Antigravity Desktop is running this turn'));
    assert.ok(emitted.some((m) => m.kind === 'text' && m.role === 'assistant' && m.content === 'Live reply from Desktop'));
    assert.ok(emitted.some((m) => m.kind === 'complete' && m.exitCode === 0));
  });
});

test('target=desktop creates a new conversation via ConversationService/CreateConversation and observes it', async () => {
  await withDesktopEnv(async ({ workspace, desktopHome, projectsDir, serverState }) => {
    const appSessionId = 'app-create-desktop';
    sessionsDb.createAppSession(appSessionId, 'antigravity', workspace, 'New Desktop Chat');

    const runtime = createAntigravityRuntime({
      desktopClient: new AntigravityDesktopClient({ desktopHome }),
      desktopHome,
      desktopProjectsDir: projectsDir,
      desktopPollMs: 25,
    });
    const events: NormalizedMessage[] = [];
    let assignedNativeId: string | null = null;
    const context: ProviderRuntimeContext = {
      resolveProviderSessionId: () => assignedNativeId,
      resolveResumeModel: async () => 'gemini-4-neon',
      getProviderModels: async () => ({ DEFAULT: 'gemini-4-neon', OPTIONS: [] }),
      isProviderInstalled: async () => true,
      normalizeMessage: () => [],
    };

    const createdId = '99999999-9999-4999-8999-999999999999';
    setTimeout(async () => {
      const conv = serverState.conversations.get(createdId);
      if (!conv) return;
      await writeDesktopConversationFiles(desktopHome, createdId, [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nStart on Desktop\n</USER_REQUEST>' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-xhigh', content: 'Started in Desktop!' },
      ]);
      conv.state.runState = 'RUN_STATE_IDLE';
    }, 60);

    await runtime.run('Start on Desktop', {
      sessionId: appSessionId,
      cwd: workspace,
      model: 'gemini-4-neon',
      effort: 'extra_high',
      target: 'desktop',
    }, {
      send: (msg) => { events.push(msg as NormalizedMessage); },
      setSessionId: (id) => {
        assignedNativeId = id;
        sessionsDb.assignProviderSessionId(appSessionId, id);
      },
    }, context);

    assert.equal(assignedNativeId, createdId);
    const createCall = serverState.calls.find((call) => call.method === 'CreateConversation');
    assert.ok(createCall);
    assert.equal(createCall.body.projectId, 'proj-1');
    assert.equal(createCall.body.model, 'gemini-4-neon-xhigh');
    assert.ok(events.some((e) => e.kind === 'session_created' && e.newSessionId === createdId));
    assert.ok(events.some((e) => e.kind === 'text' && e.role === 'assistant' && e.content === 'Started in Desktop!'));
    assert.ok(events.some((e) => e.kind === 'complete' && e.exitCode === 0));
  });
});

test('target=desktop returns 503 when Antigravity Desktop server is not running', async () => {
  await withDesktopEnv(async ({ workspace, desktopHome, projectsDir }) => {
    const emptyDesktopHome = path.join(desktopHome, 'nonexistent');
    const runtime = createAntigravityRuntime({
      desktopClient: new AntigravityDesktopClient({ desktopHome: emptyDesktopHome }),
      desktopHome: emptyDesktopHome,
      desktopProjectsDir: projectsDir,
    });
    const context: ProviderRuntimeContext = {
      resolveProviderSessionId: () => null,
      resolveResumeModel: async () => 'gemini-4-neon',
      getProviderModels: async () => ({ DEFAULT: 'gemini-4-neon', OPTIONS: [] }),
      isProviderInstalled: async () => true,
      normalizeMessage: () => [],
    };
    await assert.rejects(
      () => runtime.run('Hello', { sessionId: 'app-offline', cwd: workspace, target: 'desktop' }, { send: () => {} }, context),
      (error: unknown) => error instanceof AppError && error.code === 'ANTIGRAVITY_DESKTOP_UNAVAILABLE' && error.statusCode === 503,
    );
  });
});

function pbVarint(value: number): Buffer {
  const bytes: number[] = [];
  let v = value;
  while (v >= 0x80) {
    bytes.push((v % 0x80) | 0x80);
    v = Math.floor(v / 0x80);
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function pbFieldBytes(fieldNumber: number, content: Buffer): Buffer {
  return Buffer.concat([pbVarint(fieldNumber * 8 + 2), pbVarint(content.length), content]);
}

function pbFieldVarint(fieldNumber: number, value: number): Buffer {
  return Buffer.concat([pbVarint(fieldNumber * 8), pbVarint(value)]);
}

function buildDesktopUserInputStepPayload(promptText: string, includeLastConfig = true): Buffer {
  // PlannerConfig with plan_model = 1468 (MODEL_PLACEHOLDER_M468 -> 0xbc 0x0b)
  const cascadeConfig = pbFieldBytes(1, pbFieldVarint(1, 1468));
  const userInput = Buffer.concat([
    pbFieldBytes(2, Buffer.from(promptText, 'utf8')),
    pbFieldBytes(3, pbFieldBytes(1, Buffer.from(promptText, 'utf8'))),
    pbFieldBytes(12, cascadeConfig), // user_config
    ...(includeLastConfig ? [pbFieldBytes(13, cascadeConfig)] : []), // last_user_config
    pbFieldBytes(18, Buffer.from('1a080a06080018012803', 'hex')), // user_agent_spec
  ]);
  return Buffer.concat([
    pbFieldVarint(1, 14), // step_type = USER_INPUT
    pbFieldVarint(4, 3), // status = DONE
    pbFieldBytes(5, Buffer.from('step-meta')),
    pbFieldBytes(19, userInput), // user_input
  ]);
}

test('stripUserConfigFromStepPayload strips Desktop user_config/last_user_config while preserving prompt fields and tolerating malformed bytes', () => {
  const desktopPayload = buildDesktopUserInputStepPayload('Keep this prompt', true);
  assert.ok(desktopPayload.includes(Buffer.from([0x08, 0xbc, 0x0b])));

  const first = stripUserConfigFromStepPayload(desktopPayload);
  assert.equal(first.changed, true);
  assert.equal(first.buffer.includes(Buffer.from([0x08, 0xbc, 0x0b])), false);
  assert.ok(first.buffer.includes(Buffer.from('Keep this prompt', 'utf8')));
  assert.ok(first.buffer.includes(Buffer.from('step-meta', 'utf8')));
  assert.ok(first.buffer.includes(Buffer.from('1a080a06080018012803', 'hex')));

  // Second pass is a strict no-op (native SDK steps also have no fields 12/13).
  const second = stripUserConfigFromStepPayload(first.buffer);
  assert.equal(second.changed, false);
  assert.deepEqual(second.buffer, first.buffer);

  // Truncated/invalid protobuf bytes are returned unchanged without throwing.
  const malformed = Buffer.from([0x9a, 0x01, 0x7f, 0x01, 0x02]);
  const safe = stripUserConfigFromStepPayload(malformed);
  assert.equal(safe.changed, false);
  assert.deepEqual(safe.buffer, malformed);
});

test('Forking a Desktop session strips Desktop user_config model overrides from cloned trajectory DB without mutating Desktop DB', async () => {
  await withDesktopEnv(async ({ workspace, desktopHome, serverState }) => {
    const desktopId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    createSummariesDb(desktopHome, [{
      conversation_id: desktopId,
      title: 'Desktop Neon Thread',
      workspace_uris: JSON.stringify([pathToFileURL(workspace).href]),
      status: 'CASCADE_RUN_STATUS_IDLE',
    }]);
    serverState.conversations.set(desktopId, {
      id: desktopId,
      metadata: { createTime: '2026-12-03T10:00:00Z', projectId: 'proj-1' },
      annotations: { title: 'Desktop Neon Thread', archived: false },
      state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-03T10:05:00Z' },
    });

    const brainDir = path.join(desktopHome, 'brain', desktopId, '.system_generated', 'logs');
    await mkdir(brainDir, { recursive: true });
    const transcriptFile = path.join(brainDir, 'transcript_full.jsonl');
    await writeFile(transcriptFile, [
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nFirst turn\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-xhigh', content: 'Answer 1' }),
      JSON.stringify({ step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nSecond turn\n</USER_REQUEST>' }),
    ].join('\n') + '\n');

    const sourceDbPath = desktopConversationDbPath(desktopId, desktopHome);
    await mkdir(path.dirname(sourceDbPath), { recursive: true });
    const sourceDb = new Database(sourceDbPath);
    sourceDb.pragma('journal_mode = WAL');
    sourceDb.pragma('wal_autocheckpoint = 0');
    sourceDb.exec(`
      CREATE TABLE steps (
        idx INTEGER PRIMARY KEY,
        step_type INTEGER NOT NULL DEFAULT 0,
        status INTEGER NOT NULL DEFAULT 0,
        step_payload BLOB
      )
    `);
    const turn1Payload = buildDesktopUserInputStepPayload('First turn', false);
    const plannerPayload = Buffer.concat([pbFieldVarint(1, 15), pbFieldBytes(2, Buffer.from([0x08, 0xbc, 0x0b]))]);
    const turn2Payload = buildDesktopUserInputStepPayload('Second turn', true);
    sourceDb.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)').run(0, 14, 3, turn1Payload);
    sourceDb.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)').run(1, 15, 3, plannerPayload);
    sourceDb.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)').run(2, 14, 3, turn2Payload);

    try {
      const forkProvider = new AntigravityForkProvider();
      const forked = await forkProvider.forkSession({
        providerSessionId: desktopId,
        jsonlPath: transcriptFile,
        projectPath: workspace,
        title: 'Desktop Neon Thread (fork)',
      });

      const forkedDbPath = path.join(antigravitySessionStore.directory(forked.providerSessionId), 'sdk', 'trajectories', `${desktopId}.db`);
      const forkedDb = new Database(forkedDbPath, { readonly: true });
      const forkedRows = forkedDb.prepare('SELECT idx, step_type, step_payload FROM steps ORDER BY idx').all() as Array<{
        idx: number;
        step_type: number;
        step_payload: Buffer;
      }>;
      forkedDb.close();

      assert.equal(forkedRows.length, 3);
      // Both USER_INPUT steps lost MODEL_PLACEHOLDER_M468 config overrides while preserving prompt text.
      assert.equal(forkedRows[0].step_payload.includes(Buffer.from([0x08, 0xbc, 0x0b])), false);
      assert.ok(forkedRows[0].step_payload.includes(Buffer.from('First turn', 'utf8')));
      assert.equal(forkedRows[2].step_payload.includes(Buffer.from([0x08, 0xbc, 0x0b])), false);
      assert.ok(forkedRows[2].step_payload.includes(Buffer.from('Second turn', 'utf8')));
      // Non-USER_INPUT steps remain untouched.
      assert.deepEqual(forkedRows[1].step_payload, plannerPayload);

      // Re-running sanitizer is an idempotent no-op.
      assert.equal(sanitizeAntigravityTrajectoryDb(forkedDbPath), 0);

      // Original Desktop DB remains completely untouched.
      const sourceRow2 = sourceDb.prepare('SELECT step_payload FROM steps WHERE idx = 2').get() as { step_payload: Buffer };
      assert.deepEqual(sourceRow2.step_payload, turn2Payload);
    } finally {
      sourceDb.close();
    }
  });
});

test('Detaching a Desktop session takes ownership in place, sanitizes trajectory DB, preserves pins/archive/idempotency, and shields Desktop on delete', async () => {
  await withDesktopEnv(async ({ workspace, desktopHome, serverState }) => {
    const desktopId = '12121212-1212-4121-8121-121212121212';
    createSummariesDb(desktopHome, [{
      conversation_id: desktopId,
      title: 'Desktop Detach Target',
      workspace_uris: JSON.stringify([pathToFileURL(workspace).href]),
      status: 'CASCADE_RUN_STATUS_IDLE',
    }]);
    serverState.conversations.set(desktopId, {
      id: desktopId,
      metadata: { createTime: '2026-12-03T10:00:00Z', projectId: 'proj-1' },
      annotations: { title: 'Desktop Detach Target', archived: false },
      state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-03T10:05:00Z' },
    });

    const brainDir = path.join(desktopHome, 'brain', desktopId);
    const logsDir = path.join(brainDir, '.system_generated', 'logs');
    await mkdir(logsDir, { recursive: true });
    await writeFile(path.join(brainDir, 'plan.md'), '# Saved Plan\n');
    const transcriptFile = path.join(logsDir, 'transcript_full.jsonl');
    await writeFile(transcriptFile, [
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-03T10:00:00Z', content: '<USER_REQUEST>\nDetach me\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-03T10:00:10Z', model: 'gemini-4-neon-xhigh', input_tokens: 500, output_tokens: 90, content: 'Ready for Codey.' }),
    ].join('\n') + '\n');

    const sourceDbPath = desktopConversationDbPath(desktopId, desktopHome);
    await mkdir(path.dirname(sourceDbPath), { recursive: true });
    const sourceDb = new Database(sourceDbPath);
    sourceDb.pragma('journal_mode = WAL');
    sourceDb.pragma('wal_autocheckpoint = 0');
    sourceDb.exec(`
      CREATE TABLE steps (
        idx INTEGER PRIMARY KEY,
        step_type INTEGER NOT NULL DEFAULT 0,
        status INTEGER NOT NULL DEFAULT 0,
        step_payload BLOB
      )
    `);
    const turn1Payload = buildDesktopUserInputStepPayload('Detach me', true);
    const plannerPayload = Buffer.concat([pbFieldVarint(1, 15), pbFieldBytes(2, Buffer.from([0x08, 0xbc, 0x0b]))]);
    sourceDb.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)').run(0, 14, 3, turn1Payload);
    sourceDb.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)').run(1, 15, 3, plannerPayload);

    try {
      const sync = new AntigravitySessionSynchronizer();
      await sync.synchronize();

      const userId = Number(userDb.createUser('detach-owner', 'unused-test-hash').id);
      sessionPinsDb.setPinned(userId, desktopId, true);

      const frames: Array<AnyRecord> = [];
      connectedClients.add({
        readyState: 1,
        send: (data: string) => { frames.push(JSON.parse(data) as AnyRecord); },
      } as never);

      // Before detach: every surface reports desktopOwned: true.
      assert.equal(sessionsService.getSessionDetailsById(desktopId).desktopOwned, true);
      assert.equal(sessionsService.listRecentSessions(20, 0).conversations.find((s) => s.sessionId === desktopId)?.desktopOwned, true);
      assert.equal(sessionsService.listPinnedSessions(userId).find((s) => s.sessionId === desktopId)?.desktopOwned, true);
      const projectsBefore = await getProjectsWithSessions({ skipSynchronization: true });
      const listedBefore = projectsBefore.flatMap((p) => p.sessions).find((s) => s.id === desktopId);
      assert.equal(listedBefore?.desktopOwned, true);
      await broadcastSessionUpserted(desktopId);
      assert.equal((frames.at(-1)?.session as AnyRecord | undefined)?.desktopOwned, true);

      // Busy Desktop conversation cannot be detached.
      serverState.conversations.get(desktopId)!.state.runState = 'RUN_STATE_RUNNING';
      await assert.rejects(
        () => sessionsService.detachDesktopSessionById(desktopId),
        (error: unknown) => error instanceof AppError && error.statusCode === 409 && error.code === 'SESSION_BUSY',
      );
      serverState.conversations.get(desktopId)!.state.runState = 'RUN_STATE_IDLE';

      // Non-antigravity session is rejected with DESKTOP_DETACH_UNSUPPORTED.
      sessionsDb.createSession('claude-other', 'claude', workspace, 'Claude Chat');
      await assert.rejects(
        () => sessionsService.detachDesktopSessionById('claude-other'),
        (error: unknown) => error instanceof AppError && error.statusCode === 409 && error.code === 'DESKTOP_DETACH_UNSUPPORTED',
      );

      // Perform in-place detach.
      frames.length = 0;
      const detached = await sessionsService.detachDesktopSessionById(desktopId);
      assert.equal(detached.sessionId, desktopId);
      assert.ok(detached.providerSessionId);
      const detachedProviderSessionId = detached.providerSessionId;
      assert.notEqual(detachedProviderSessionId, desktopId);
      assert.equal(detached.desktopOwned, false);
      assert.equal(detached.alreadyDetached, false);

      // Broadcasted session_upserted flips desktopOwned explicitly to false.
      const upsertFrame = frames.find((f) => f.kind === 'session_upserted' && f.sessionId === desktopId);
      assert.ok(upsertFrame);
      assert.equal(upsertFrame.providerSessionId, detachedProviderSessionId);
      assert.equal((upsertFrame.session as AnyRecord).desktopOwned, false);

      // Row keeps same id, title, project, pin, no parent/fork linkage, and seeds detected model/effort.
      const row = sessionsDb.getSessionById(desktopId)!;
      assert.equal(row.session_id, desktopId);
      assert.equal(row.provider_session_id, detachedProviderSessionId);
      assert.equal(row.custom_name, 'Desktop Detach Target');
      assert.equal(row.parent_session_id, null);
      assert.equal(row.forked_from_session_id, null);
      assert.equal(row.model, 'gemini-4-neon');
      assert.equal(row.effort, 'extra_high');
      assert.equal(sessionsDb.isProviderSessionSuperseded(desktopId, 'antigravity'), true);

      // Details and listings no longer flag desktopOwned, and pin stays intact.
      assert.equal(sessionsService.getSessionDetailsById(desktopId).desktopOwned, undefined);
      assert.equal(sessionsService.listRecentSessions(20, 0).conversations.find((s) => s.sessionId === desktopId)?.desktopOwned, undefined);
      const pinnedAfter = sessionsService.listPinnedSessions(userId).find((s) => s.sessionId === desktopId);
      assert.ok(pinnedAfter);
      assert.equal(pinnedAfter.desktopOwned, undefined);
      const projectsAfter = await getProjectsWithSessions({ skipSynchronization: true });
      const listedAfter = projectsAfter.flatMap((p) => p.sessions).find((s) => s.id === desktopId);
      assert.ok(listedAfter);
      assert.equal(listedAfter.desktopOwned, undefined);

      // SDK metadata records detachedFromDesktopId without forkedFromNativeId.
      const sdkMeta = await antigravitySessionStore.read(detachedProviderSessionId);
      assert.equal(sdkMeta?.sdkConversationId, desktopId);
      assert.equal(sdkMeta?.detachedFromDesktopId, desktopId);
      assert.equal(sdkMeta?.forkedFromNativeId, undefined);

      // Cloned trajectory DB is sanitized, has no WAL sidecars, brain artifacts copied, and Desktop DB untouched.
      const sdkSessionDir = antigravitySessionStore.directory(detachedProviderSessionId);
      const detachedDbPath = path.join(sdkSessionDir, 'sdk', 'trajectories', `${desktopId}.db`);
      await assert.rejects(() => access(`${detachedDbPath}-wal`));
      await assert.rejects(() => access(`${detachedDbPath}-shm`));
      const detachedDb = new Database(detachedDbPath, { readonly: true });
      const detachedRows = detachedDb.prepare('SELECT idx, step_type, step_payload FROM steps ORDER BY idx').all() as Array<{
        idx: number;
        step_type: number;
        step_payload: Buffer;
      }>;
      detachedDb.close();
      assert.equal(detachedRows.length, 2);
      assert.equal(detachedRows[0].step_payload.includes(Buffer.from([0x08, 0xbc, 0x0b])), false);
      assert.ok(detachedRows[0].step_payload.includes(Buffer.from('Detach me', 'utf8')));
      assert.deepEqual(detachedRows[1].step_payload, plannerPayload);
      assert.deepEqual(
        (sourceDb.prepare('SELECT step_payload FROM steps WHERE idx = 0').get() as { step_payload: Buffer }).step_payload,
        turn1Payload,
      );
      const copiedPlan = await readFile(path.join(sdkSessionDir, 'sdk', 'app', 'brain', desktopId, 'plan.md'), 'utf8');
      assert.equal(copiedPlan, '# Saved Plan\n');

      // History now reads cleanly from Codey's SDK journal.
      const history = await new AntigravitySessionsProvider().fetchHistory(desktopId);
      assert.equal(history.total, 2);
      assert.equal(history.messages[0].content, 'Detach me');
      assert.equal(history.messages[1].content, 'Ready for Codey.');

      // Idempotent repeat detach returns alreadyDetached: true without re-cloning.
      const repeat = await sessionsService.detachDesktopSessionById(desktopId);
      assert.deepEqual(repeat, {
        sessionId: desktopId,
        providerSessionId: detached.providerSessionId,
        desktopOwned: false,
        alreadyDetached: true,
      });

      // Desktop activity no longer marks the detached session as running in Desktop.
      serverState.conversations.get(desktopId)!.state.runState = 'RUN_STATE_RUNNING';
      const runningAfterDetach = await sessionsService.listRunningSessions();
      assert.equal(runningAfterDetach.some((entry) => entry.sessionId === desktopId), false);
      serverState.conversations.get(desktopId)!.state.runState = 'RUN_STATE_IDLE';

      // Re-sync does not duplicate or revert the detached session.
      await sync.synchronize();
      assert.equal(sessionsDb.getSessionById(desktopId)?.provider_session_id, detached.providerSessionId);

      // Subsequent archive, sync, restore, and rename do not mirror back to Desktop, and archive sticks across sync.
      const callsBeforeMutations = serverState.calls.length;
      await sessionsService.deleteOrArchiveSessionById(desktopId, { force: false });
      assert.equal(sessionsDb.getSessionById(desktopId)?.isArchived, 1);
      await sync.synchronize();
      assert.equal(sessionsDb.getSessionById(desktopId)?.isArchived, 1);
      sessionsService.restoreSessionById(desktopId);
      sessionsService.renameSessionById(desktopId, 'Renamed After Detach');
      await new Promise((resolve) => setTimeout(resolve, 40));
      const desktopMutations = serverState.calls.slice(callsBeforeMutations).filter(
        (call) => call.method === 'UpdateConversation' || call.method === 'DeleteConversation',
      );
      assert.deepEqual(desktopMutations, []);
      assert.equal(serverState.conversations.get(desktopId)?.annotations?.title, 'Desktop Detach Target');

      // Permanent deletion removes Codey's SDK state only, leaves Desktop untouched, and keeps Desktop ID suppressed.
      const deleted = await sessionsService.deleteOrArchiveSessionById(desktopId, { force: true, deletedFromDisk: true });
      assert.equal(deleted.action, 'deleted');
      assert.equal(deleted.deletedFromDisk, true);
      await assert.rejects(() => access(sdkSessionDir));
      await access(transcriptFile);
      assert.equal(serverState.conversations.has(desktopId), true);
      assert.equal(serverState.calls.some((call) => call.method === 'DeleteConversation'), false);
      assert.equal(sessionsDb.isProviderSessionSuperseded(desktopId, 'antigravity'), true);

      // Re-sync after permanent delete must not resurrect Desktop's conversation.
      await sync.synchronize();
      assert.equal(sessionsDb.getSessionById(desktopId), null);
    } finally {
      sourceDb.close();
    }
  });
});

function readPbVarintFieldValues(buf: Buffer, targetField: number): number[] {
  const out: number[] = [];
  let i = 0;
  while (i < buf.length) {
    let tag = 0;
    let mult = 1;
    while (i < buf.length) {
      const byte = buf[i++];
      tag += (byte & 0x7f) * mult;
      if ((byte & 0x80) === 0) break;
      mult *= 128;
    }
    const fieldNumber = Math.floor(tag / 8);
    const wireType = tag % 8;
    if (wireType === 0) {
      let value = 0;
      let m = 1;
      let bytes = 0;
      while (i < buf.length && bytes < 10) {
        const byte = buf[i++];
        bytes += 1;
        value += (byte & 0x7f) * m;
        if ((byte & 0x80) === 0) break;
        m *= 128;
      }
      if (fieldNumber === targetField) out.push(value);
    } else if (wireType === 1) {
      i += 8;
    } else if (wireType === 2) {
      let len = 0;
      let m = 1;
      while (i < buf.length) {
        const byte = buf[i++];
        len += (byte & 0x7f) * m;
        if ((byte & 0x80) === 0) break;
        m *= 128;
      }
      i += len;
    } else if (wireType === 5) {
      i += 4;
    } else {
      break;
    }
  }
  return out;
}

test('cancelNonTerminalStatusInStepPayload rewrites non-terminal statuses to CANCELED while preserving other fields and terminal statuses', () => {
  // Include a 10-byte negative int64 varint (field 2), fixed64 (field 3), fixed32 (field 6), and bytes (field 21)
  // to verify unrelated wire types and >53-bit varints survive intact.
  const tenByteNegativeVarint = Buffer.from([0x10, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]);
  const fixed64Field = Buffer.concat([pbVarint(3 * 8 + 1), Buffer.from('0102030405060708', 'hex')]);
  const fixed32Field = Buffer.concat([pbVarint(6 * 8 + 5), Buffer.from('0a0b0c0d', 'hex')]);
  const cmdBody = pbFieldBytes(21, Buffer.from('generate_tts_clips.py', 'utf8'));

  for (const status of [1, 2, 8, 9, 11]) {
    const payload = Buffer.concat([
      pbFieldVarint(1, 21),
      tenByteNegativeVarint,
      fixed64Field,
      pbFieldVarint(4, status),
      fixed32Field,
      cmdBody,
    ]);
    const rewritten = cancelNonTerminalStatusInStepPayload(payload);
    assert.equal(rewritten.changed, true, `expected status ${status} to be rewritten`);
    assert.deepEqual(readPbVarintFieldValues(rewritten.buffer, 4), [6]);
    assert.ok(rewritten.buffer.includes(tenByteNegativeVarint));
    assert.ok(rewritten.buffer.includes(fixed64Field));
    assert.ok(rewritten.buffer.includes(fixed32Field));
    assert.ok(rewritten.buffer.includes(Buffer.from('generate_tts_clips.py', 'utf8')));

    // Idempotent on second pass.
    const second = cancelNonTerminalStatusInStepPayload(rewritten.buffer);
    assert.equal(second.changed, false);
    assert.deepEqual(second.buffer, rewritten.buffer);
  }

  // Terminal statuses (UNSPECIFIED=0, DONE=3, INVALID=4, CLEARED=5, CANCELED=6, ERROR=7, INTERRUPTED=12) are untouched.
  for (const terminal of [0, 3, 4, 5, 6, 7, 12]) {
    const payload = Buffer.concat([pbFieldVarint(1, 21), pbFieldVarint(4, terminal), cmdBody]);
    const untouched = cancelNonTerminalStatusInStepPayload(payload);
    assert.equal(untouched.changed, false, `expected terminal status ${terminal} to remain untouched`);
    assert.deepEqual(untouched.buffer, payload);
  }

  // Truncated/malformed bytes are returned safely without throwing.
  const malformed = Buffer.from([0x20, 0x80, 0x80]);
  const safe = cancelNonTerminalStatusInStepPayload(malformed);
  assert.equal(safe.changed, false);
  assert.deepEqual(safe.buffer, malformed);
});

test('sanitizeAntigravityTrajectoryDb cancels stale non-terminal steps in WAL DBs alongside Desktop user_config stripping', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'ag-stale-steps-'));
  try {
    const dbPath = path.join(tempDir, 'session.db');
    const db = new Database(dbPath);
    db.pragma('journal_mode = WAL');
    db.pragma('wal_autocheckpoint = 0');
    db.exec(`
      CREATE TABLE steps (
        idx INTEGER PRIMARY KEY,
        step_type INTEGER NOT NULL DEFAULT 0,
        status INTEGER NOT NULL DEFAULT 0,
        step_payload BLOB
      )
    `);
    const insert = db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)');

    const donePayload = Buffer.concat([pbFieldVarint(1, 15), pbFieldVarint(4, 3), pbFieldBytes(20, Buffer.from('done'))]);
    const runningCmdPayload = Buffer.concat([pbFieldVarint(1, 21), pbFieldVarint(4, 2), pbFieldBytes(21, Buffer.from('bg-cmd'))]);
    const generatingPlannerPayload = Buffer.concat([pbFieldVarint(1, 15), pbFieldVarint(4, 8), pbFieldBytes(20, Buffer.from('partial'))]);
    const runningCheckpointPayload = Buffer.concat([pbFieldVarint(1, 23), pbFieldVarint(4, 2), pbFieldBytes(23, Buffer.from('ckpt'))]);
    // USER_INPUT step that BOTH has Desktop user_config AND is stuck in QUEUED (11).
    const queuedDesktopInput = Buffer.concat([
      pbFieldVarint(1, 14),
      pbFieldVarint(4, 11),
      pbFieldBytes(19, Buffer.concat([
        pbFieldBytes(2, Buffer.from('Queued prompt', 'utf8')),
        pbFieldBytes(12, pbFieldBytes(1, pbFieldVarint(1, 1468))),
      ])),
    ]);
    const clearedPayload = Buffer.concat([pbFieldVarint(1, 15), pbFieldVarint(4, 5), pbFieldBytes(20, Buffer.from('cleared'))]);
    const errorPayload = Buffer.concat([pbFieldVarint(1, 21), pbFieldVarint(4, 7), pbFieldBytes(21, Buffer.from('errored'))]);

    insert.run(0, 15, 3, donePayload);
    insert.run(1, 21, 2, runningCmdPayload);
    insert.run(2, 15, 8, generatingPlannerPayload);
    insert.run(3, 23, 2, runningCheckpointPayload);
    insert.run(4, 14, 11, queuedDesktopInput);
    insert.run(5, 21, 9, null);
    insert.run(6, 15, 5, clearedPayload);
    insert.run(7, 21, 7, errorPayload);
    db.close();

    // 5 non-terminal rows (idx 1, 2, 3, 4, 5); idx 4 is both stripped and canceled and counted once.
    assert.equal(sanitizeAntigravityTrajectoryDb(dbPath), 5);

    const verify = new Database(dbPath, { readonly: true });
    assert.equal(verify.pragma('journal_mode', { simple: true }), 'delete');
    const rows = verify
      .prepare('SELECT idx, status, step_payload FROM steps ORDER BY idx')
      .all() as Array<{ idx: number; status: number; step_payload: Buffer | null }>;
    verify.close();

    assert.deepEqual(rows.map((r) => [r.idx, r.status]), [
      [0, 3],
      [1, 6],
      [2, 6],
      [3, 6],
      [4, 6],
      [5, 6],
      [6, 5],
      [7, 7],
    ]);
    assert.deepEqual(rows[0].step_payload, donePayload);
    assert.deepEqual(readPbVarintFieldValues(rows[1].step_payload!, 4), [6]);
    assert.ok(rows[1].step_payload!.includes(Buffer.from('bg-cmd', 'utf8')));
    assert.deepEqual(readPbVarintFieldValues(rows[2].step_payload!, 4), [6]);
    assert.deepEqual(readPbVarintFieldValues(rows[3].step_payload!, 4), [6]);
    assert.deepEqual(readPbVarintFieldValues(rows[4].step_payload!, 4), [6]);
    assert.equal(rows[4].step_payload!.includes(Buffer.from([0x08, 0xbc, 0x0b])), false);
    assert.ok(rows[4].step_payload!.includes(Buffer.from('Queued prompt', 'utf8')));
    assert.equal(rows[5].step_payload, null);
    assert.deepEqual(rows[6].step_payload, clearedPayload);
    assert.deepEqual(rows[7].step_payload, errorPayload);

    // Second pass is an idempotent read-only no-op.
    assert.equal(sanitizeAntigravityTrajectoryDb(dbPath), 0);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('sanitizeAntigravityTrajectoriesDir sanitizes root and subagent DBs while skipping non-db and corrupt files', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'ag-traj-dir-'));
  try {
    assert.equal(sanitizeAntigravityTrajectoriesDir(path.join(tempDir, 'missing')), 0);

    const createStaleDb = (filePath: string, status: number) => {
      const db = new Database(filePath);
      db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)');
      db.prepare('INSERT INTO steps VALUES (0, 21, ?, ?)').run(
        status,
        Buffer.concat([pbFieldVarint(1, 21), pbFieldVarint(4, status)]),
      );
      db.close();
    };

    const rootDbPath = path.join(tempDir, 'root.db');
    const subagentDbPath = path.join(tempDir, 'subagent-1.db');
    createStaleDb(rootDbPath, 2);
    createStaleDb(subagentDbPath, 1);
    await writeFile(path.join(tempDir, 'corrupt.db'), 'not-a-sqlite-db');
    await writeFile(path.join(tempDir, 'notes.txt'), 'ignored');

    assert.equal(sanitizeAntigravityTrajectoriesDir(tempDir), 2);
    for (const dbPath of [rootDbPath, subagentDbPath]) {
      const db = new Database(dbPath, { readonly: true });
      const row = db.prepare('SELECT status, step_payload FROM steps WHERE idx = 0').get() as {
        status: number;
        step_payload: Buffer;
      };
      db.close();
      assert.equal(row.status, 6);
      assert.deepEqual(readPbVarintFieldValues(row.step_payload, 4), [6]);
    }
    assert.equal(sanitizeAntigravityTrajectoriesDir(tempDir), 0);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});



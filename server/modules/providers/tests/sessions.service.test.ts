import assert from 'node:assert/strict';
import { appendFile, chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, projectsDb, sessionsDb } from '@/modules/database/index.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';
import type { IProvider } from '@/shared/interfaces.js';
import type { BackgroundTaskSummary, ScheduledTaskSummary } from '@/shared/types.js';

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'sessions-service-db-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();

  try {
    await runTest();
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('provider session id returns the mapped native id', { concurrency: false }, async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-session-id', 'codex', '/tmp/session-id-copy-project');
    sessionsDb.assignProviderSessionId('app-session-id', 'codex-native-session-id');

    assert.equal(sessionsService.getProviderSessionId('app-session-id'), 'codex-native-session-id');
  });
});

test('app session names use at most four whole words from the initial message', { concurrency: false }, async () => {
  await withIsolatedDatabase(() => {
    const result = sessionsService.createAppSession(
      'codex',
      '/tmp/session-name-project',
      '  supercalifragilisticexpialidocious\nsecond   third fourth fifth  ',
    );

    assert.equal(result.sessionName, 'supercalifragilisticexpialidocious second third fourth');
    assert.equal(
      sessionsDb.getSessionById(result.sessionId)?.custom_name,
      'supercalifragilisticexpialidocious second third fourth',
    );
  });
});

test('app sessions without message text receive a stable fallback name', { concurrency: false }, async () => {
  await withIsolatedDatabase(() => {
    const result = sessionsService.createAppSession('claude', '/tmp/attachment-only-project', '  \n ');

    assert.equal(result.sessionName, 'Untitled Session');
    assert.equal(sessionsDb.getSessionById(result.sessionId)?.custom_name, 'Untitled Session');
  });
});

test('provider session id is unavailable until the provider assigns one', { concurrency: false }, async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('pending-app-session', 'claude', '/tmp/session-id-copy-project');

    assert.throws(
      () => sessionsService.getProviderSessionId('pending-app-session'),
      (error: unknown) => {
        const typedError = error as { code?: string; statusCode?: number };
        return typedError.code === 'PROVIDER_SESSION_ID_NOT_AVAILABLE' && typedError.statusCode === 409;
      },
    );
  });
});

test('provider session id reports a missing app session', { concurrency: false }, async () => {
  await withIsolatedDatabase(() => {
    assert.throws(
      () => sessionsService.getProviderSessionId('missing-session'),
      (error: unknown) => {
        const typedError = error as { code?: string; statusCode?: number };
        return typedError.code === 'SESSION_NOT_FOUND' && typedError.statusCode === 404;
      },
    );
  });
});

test('recent sessions map project metadata and preserve database pagination', { concurrency: false }, async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createSession(
      'older-session',
      'claude',
      '/tmp/recent-project',
      'Older conversation',
      '2026-08-01T08:00:00.000Z',
      '2026-08-01T09:00:00.000Z',
    );
    sessionsDb.createSession(
      'newer-session',
      'codex',
      '/tmp/recent-project',
      'Newer conversation',
      '2026-08-01T10:00:00.000Z',
      '2026-08-01T11:00:00.000Z',
    );
    projectsDb.updateCustomProjectName('/tmp/recent-project', 'Recent Project');

    const project = projectsDb.getProjectPath('/tmp/recent-project');
    const page = sessionsService.listRecentSessions(1, 0);

    assert.deepEqual(page, {
      conversations: [{
        sessionId: 'newer-session',
        provider: 'codex',
        projectId: project?.project_id ?? null,
        projectDisplayName: 'Recent Project',
        sessionTitle: 'Newer conversation',
        lastActivity: '2026-08-01T11:00:00.000Z',
        parentSessionId: null,
      }],
      total: 2,
      hasMore: true,
    });
  });
});

/** One Claude transcript row of user or assistant text, linked by uuid chain. */
function claudeTextRow(
  sessionId: string,
  role: 'user' | 'assistant',
  text: string,
  ordinal: number,
): Record<string, unknown> {
  return {
    type: role,
    uuid: `row-${ordinal}`,
    parentUuid: ordinal === 0 ? null : `row-${ordinal - 1}`,
    timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, ordinal)).toISOString(),
    sessionId,
    message: { role, content: [{ type: 'text', text }] },
  };
}

test('history pages are sliced from the cached full transcript and see appended rows', { concurrency: false }, async () => {
  const transcriptDirectory = await mkdtemp(path.join(os.tmpdir(), 'sessions-service-history-'));
  const sessionId = 'claude-history-cache-session';
  const transcriptPath = path.join(transcriptDirectory, `${sessionId}.jsonl`);

  try {
    await withIsolatedDatabase(async () => {
      const rows = [
        claudeTextRow(sessionId, 'user', 'one', 0),
        claudeTextRow(sessionId, 'assistant', 'reply one', 1),
        claudeTextRow(sessionId, 'user', 'two', 2),
        claudeTextRow(sessionId, 'assistant', 'reply two', 3),
      ];
      await writeFile(transcriptPath, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
      sessionsDb.createSession(
        sessionId,
        'claude',
        '/tmp/history-cache-project',
        'History cache conversation',
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:10.000Z',
        transcriptPath,
      );

      const page = await sessionsService.fetchHistory(sessionId, { limit: 2, offset: 0 });
      assert.equal(page.total, 4);
      assert.equal(page.hasMore, true);
      assert.deepEqual(page.messages.map((message) => message.content), ['two', 'reply two']);

      // A row appended after the page was cached must appear on the next read.
      await appendFile(
        transcriptPath,
        `${JSON.stringify(claudeTextRow(sessionId, 'user', 'three', 4))}\n`,
        'utf8',
      );
      const refreshed = await sessionsService.fetchHistory(sessionId, { limit: 2, offset: 0 });
      assert.equal(refreshed.total, 5);
      assert.deepEqual(refreshed.messages.map((message) => message.content), ['reply two', 'three']);

      // An older page keeps the tail-offset contract while served from cache.
      const older = await sessionsService.fetchHistory(sessionId, { limit: 2, offset: 2 });
      assert.deepEqual(older.messages.map((message) => message.content), ['reply one', 'two']);
      assert.equal(older.hasMore, true);
    });
  } finally {
    await rm(transcriptDirectory, { recursive: true, force: true });
  }
});

test('an unreadable Claude transcript is retried instead of cached as an empty conversation', {
  concurrency: false,
  // Permission bits do not stop root (or Windows) from reading the file.
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, async () => {
  const transcriptDirectory = await mkdtemp(path.join(os.tmpdir(), 'sessions-service-unreadable-'));
  const sessionId = 'claude-unreadable-history-session';
  const transcriptPath = path.join(transcriptDirectory, `${sessionId}.jsonl`);

  try {
    await withIsolatedDatabase(async () => {
      const rows = [claudeTextRow(sessionId, 'user', 'one', 0), claudeTextRow(sessionId, 'assistant', 'reply one', 1)];
      await writeFile(transcriptPath, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
      sessionsDb.createSession(
        sessionId, 'claude', '/tmp/history-unreadable-project', 'Unreadable conversation',
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:10.000Z', transcriptPath,
      );

      await chmod(transcriptPath, 0o000);
      await assert.rejects(sessionsService.fetchHistory(sessionId, { limit: 20, offset: 0 }), {
        code: 'CLAUDE_HISTORY_UNAVAILABLE', statusCode: 503,
      });

      // Restoring access changes neither mtime nor size, so a cached failure
      // would keep being served as the conversation.
      await chmod(transcriptPath, 0o644);
      const page = await sessionsService.fetchHistory(sessionId, { limit: 20, offset: 0 });
      assert.deepEqual(page.messages.map((message) => message.content), ['one', 'reply one']);
    });
  } finally {
    await rm(transcriptDirectory, { recursive: true, force: true });
  }
});

/**
 * Stands in for the provider registry with one provider per id, each with the
 * runtime given — the seam through which a runtime's background work reaches
 * the running-sessions list without an SDK run behind it.
 */
async function withProviders(
  runtimes: Partial<Record<'claude' | 'codex', IProvider['runtime']>>,
  runTest: () => void | Promise<void>,
): Promise<void> {
  const realListProviders = providerRegistry.listProviders;
  providerRegistry.listProviders = () =>
    Object.entries(runtimes).map(([id, runtime]) => ({ id, runtime }) as IProvider);
  try {
    await runTest();
  } finally {
    providerRegistry.listProviders = realListProviders;
    chatRunRegistry.clearAll();
  }
}

/**
 * Runs `runTest` against a Claude CLI process registry containing exactly
 * `records`, so the running-sessions tests never read the developer's real
 * `~/.claude/sessions`.
 */
async function withClaudeCliRegistry(
  records: Array<Record<string, unknown>>,
  runTest: () => void | Promise<void>,
): Promise<void> {
  const homeDirectory = await mkdtemp(path.join(os.tmpdir(), 'claude-cli-registry-'));
  await mkdir(path.join(homeDirectory, '.claude', 'sessions'), { recursive: true });
  for (const record of records) {
    await writeFile(
      path.join(homeDirectory, '.claude', 'sessions', `${record.pid}.json`),
      JSON.stringify(record),
      'utf8',
    );
  }

  const realHomedir = os.homedir;
  const previousCopilotHome = process.env.COPILOT_HOME;
  (os as unknown as { homedir: () => string }).homedir = () => homeDirectory;
  process.env.COPILOT_HOME = path.join(homeDirectory, '.copilot');
  try {
    await runTest();
  } finally {
    (os as unknown as { homedir: () => string }).homedir = realHomedir;
    if (previousCopilotHome === undefined) {
      delete process.env.COPILOT_HOME;
    } else {
      process.env.COPILOT_HOME = previousCopilotHome;
    }
    await rm(homeDirectory, { recursive: true, force: true });
  }
}

const task = (taskId: string, startedAt: number): BackgroundTaskSummary => ({
  taskId,
  toolUseId: `toolu_${taskId}`,
  taskType: 'local_agent',
  description: `Task ${taskId}`,
  startedAt,
});

test('running sessions list a session whose background work outlived its turn', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('held-session', 'claude', '/tmp/running-project');
    // The turn ran and completed: the registry still holds the finished run.
    const run = chatRunRegistry.startRun({
      appSessionId: 'held-session', provider: 'claude', providerSessionId: null, connection: null, userId: null,
    });
    assert.ok(run);
    run.writer.send({ kind: 'text', content: 'launched', sessionId: 'held-session', provider: 'claude' });
    run.writer.sendComplete({ exitCode: 0 });
    assert.equal(run.status, 'completed');

    const tasks = [task('late', 2_000), task('early', 1_000)];
    await withClaudeCliRegistry([], async () => await withProviders(
      { claude: { run: async () => undefined, abort: () => false, listBackgroundWork: () => [{ sessionId: 'held-session', tasks }] } },
      async () => {
        assert.deepEqual(await sessionsService.listRunningSessions(), [{
          sessionId: 'held-session',
          provider: 'claude',
          startedAt: 1_000,
          lastSeq: run.lastSeq,
          background: true,
          canInterrupt: false,
          tasks,
        }]);
        assert.ok(run.lastSeq > 0, 'the finished run still reports its sequence for replay');
      },
    ));
  });
});

test('running sessions carry their tasks on a chat run that is still going', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('busy-session', 'claude', '/tmp/running-project');
    sessionsDb.createAppSession('idle-session', 'codex', '/tmp/running-project');
    const run = chatRunRegistry.startRun({
      appSessionId: 'busy-session', provider: 'claude', providerSessionId: null, connection: null, userId: null,
    });
    assert.ok(run);

    const tasks = [task('agent', 5_000)];
    await withClaudeCliRegistry([], async () => await withProviders(
      {
        claude: { run: async () => undefined, abort: () => false, listBackgroundWork: () => [{ sessionId: 'busy-session', tasks }] },
        // A runtime without background work contributes chat runs alone.
        codex: { run: async () => undefined, abort: () => false },
      },
      async () => {
        const sessions = await sessionsService.listRunningSessions();
        assert.equal(sessions.length, 1, 'a session with a running chat run is listed once');
        assert.deepEqual(sessions[0], {
          sessionId: 'busy-session',
          provider: 'claude',
          startedAt: run.startedAt,
          lastSeq: 0,
          tasks,
        });
      },
    ));
  });
});

const scheduledTask = (id: string, since: number): ScheduledTaskSummary => ({
  id, schedule: '3-59/10 * * * *', recurring: true, prompt: `Report ${id}`, since,
});

test('running sessions list a session whose only work is a task it scheduled', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('scheduled-session', 'claude', '/tmp/running-project');
    const scheduled = [scheduledTask('report', 3_000)];
    await withClaudeCliRegistry([], async () => await withProviders(
      { claude: { run: async () => undefined, abort: () => false, listBackgroundWork: () => [{ sessionId: 'scheduled-session', tasks: [], scheduled }] } },
      async () => {
        assert.deepEqual(await sessionsService.listRunningSessions(), [{
          sessionId: 'scheduled-session',
          provider: 'claude',
          startedAt: 3_000,
          lastSeq: 0,
          background: true,
          canInterrupt: false,
          scheduled,
        }]);
      },
    ));
  });
});

test('running sessions carry their scheduled tasks on a chat run that is still going', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('busy-session', 'claude', '/tmp/running-project');
    // A task the session scheduled fired: its turn runs as a chat run.
    const run = chatRunRegistry.startRun({
      appSessionId: 'busy-session', provider: 'claude', providerSessionId: null, connection: null, userId: null,
    });
    assert.ok(run);

    const tasks = [task('agent', 5_000)];
    const scheduled = [scheduledTask('report', 3_000)];
    await withClaudeCliRegistry([], async () => await withProviders(
      { claude: { run: async () => undefined, abort: () => false, listBackgroundWork: () => [{ sessionId: 'busy-session', tasks, scheduled }] } },
      async () => {
        assert.deepEqual(await sessionsService.listRunningSessions(), [{
          sessionId: 'busy-session',
          provider: 'claude',
          startedAt: run.startedAt,
          lastSeq: 0,
          tasks,
          scheduled,
        }]);
      },
    ));
  });
});

test('running sessions with no background work are the chat runs alone', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('plain-session', 'codex', '/tmp/running-project');
    const run = chatRunRegistry.startRun({
      appSessionId: 'plain-session', provider: 'codex', providerSessionId: null, connection: null, userId: null,
    });
    assert.ok(run);

    await withClaudeCliRegistry([], async () => await withProviders(
      { codex: { run: async () => undefined, abort: () => false } },
      async () => {
        assert.deepEqual(await sessionsService.listRunningSessions(), [{
          sessionId: 'plain-session', provider: 'codex', startedAt: run.startedAt, lastSeq: 0,
        }]);
      },
    ));
  });
});

test('running sessions report a turn driven by the Claude CLI', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('cli-session', 'claude', '/tmp/running-project');
    sessionsDb.assignProviderSessionId('cli-session', 'claude-native-1');

    // `process.pid` is the one pid guaranteed to be alive; omitting procStart
    // keeps the fixture portable, since the start-time cross-check is Linux-only.
    await withClaudeCliRegistry(
      [{ pid: process.pid, sessionId: 'claude-native-1', status: 'busy', entrypoint: 'cli', startedAt: 4_000 }],
      async () => await withProviders(
        { claude: { run: async () => undefined, abort: () => false } },
        async () => {
          assert.deepEqual(await sessionsService.listRunningSessions(), [{
            sessionId: 'cli-session',
            provider: 'claude',
            startedAt: 4_000,
            lastSeq: 0,
            canInterrupt: false,
            statusText: 'Running in the Claude CLI',
          }]);
        },
      ),
    );
  });
});

test('running sessions ignore registry files a crash left behind', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('stale-session', 'claude', '/tmp/running-project');
    sessionsDb.assignProviderSessionId('stale-session', 'claude-native-stale');

    await withClaudeCliRegistry(
      [
        // The process is gone: signal 0 cannot find this pid.
        { pid: 4_194_302, sessionId: 'claude-native-stale', status: 'busy', startedAt: 1_000 },
        // Alive, but waiting for input rather than producing a response.
        { pid: process.pid, sessionId: 'claude-native-idle', status: 'idle', startedAt: 2_000 },
      ],
      async () => await withProviders(
        { claude: { run: async () => undefined, abort: () => false } },
        async () => {
          assert.deepEqual(await sessionsService.listRunningSessions(), []);
        },
      ),
    );
  });
});

test('a CLI turn does not duplicate a session already running a chat run', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('both-session', 'claude', '/tmp/running-project');
    sessionsDb.assignProviderSessionId('both-session', 'claude-native-both');
    const run = chatRunRegistry.startRun({
      appSessionId: 'both-session', provider: 'claude', providerSessionId: 'claude-native-both', connection: null, userId: null,
    });
    assert.ok(run);

    await withClaudeCliRegistry(
      [{ pid: process.pid, sessionId: 'claude-native-both', status: 'busy', startedAt: 3_000 }],
      async () => await withProviders(
        { claude: { run: async () => undefined, abort: () => false } },
        async () => {
          const sessions = await sessionsService.listRunningSessions();
          assert.equal(sessions.length, 1, 'the chat run already covers this session');
          assert.equal(sessions[0].canInterrupt, undefined, 'the interruptible chat run entry wins');
        },
      ),
    );
  });
});

test('a session waiting on background work is listed once while its CLI registers as busy', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('waiting-session', 'claude', '/tmp/running-project');
    sessionsDb.assignProviderSessionId('waiting-session', 'claude-native-waiting');

    const tasks = [task('agent', 6_000)];
    await withClaudeCliRegistry(
      [{ pid: process.pid, sessionId: 'claude-native-waiting', status: 'busy', entrypoint: 'cli', startedAt: 5_000 }],
      async () => await withProviders(
        { claude: { run: async () => undefined, abort: () => false, listBackgroundWork: () => [{ sessionId: 'waiting-session', tasks }] } },
        async () => {
          // A second entry claiming a turn would replace this one in the
          // client, which then dropped the session as idle on its next
          // subscribe.
          assert.deepEqual(await sessionsService.listRunningSessions(), [{
            sessionId: 'waiting-session',
            provider: 'claude',
            startedAt: 6_000,
            lastSeq: 0,
            background: true,
            canInterrupt: false,
            tasks,
          }]);
        },
      ),
    );
  });
});

test('a Claude process Codey launched is left to the runtime to report', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('codey-session', 'claude', '/tmp/running-project');
    sessionsDb.assignProviderSessionId('codey-session', 'claude-native-codey');

    // Busy between turns, while it waits for its background work.
    await withClaudeCliRegistry(
      [{ pid: process.pid, sessionId: 'claude-native-codey', status: 'busy', entrypoint: 'sdk-ts', startedAt: 7_000 }],
      async () => await withProviders(
        { claude: { run: async () => undefined, abort: () => false } },
        async () => {
          assert.deepEqual(await sessionsService.listRunningSessions(), []);
        },
      ),
    );
  });
});

test('a run held on a question or permission prompt is waiting for its user', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('asking-session', 'codex', '/tmp/running-project');
    sessionsDb.createAppSession('working-session', 'claude', '/tmp/running-project');
    const startRuns = () => {
      chatRunRegistry.clearAll();
      for (const sessionId of ['asking-session', 'working-session']) {
        assert.ok(chatRunRegistry.startRun({
          appSessionId: sessionId, provider: sessionId === 'asking-session' ? 'codex' : 'claude', providerSessionId: null, connection: null, userId: null,
        }));
      }
    };
    startRuns();
    const permissions = (...asking: string[]) => ({
      resolve: () => undefined,
      listPending: (sessionId: string) => (asking.includes(sessionId) ? [{ requestId: 'r1', toolName: 'AskUserQuestion' }] : []),
    });
    const allowing = {
      resolve: () => undefined,
      listPending: (sessionId: string) => (sessionId === 'working-session' ? [{ requestId: 'r2', toolName: 'Bash' }] : []),
    };

    await withClaudeCliRegistry([], async () => await withProviders(
      {
        claude: { run: async () => undefined, abort: () => false, permissions: permissions() },
        codex: { run: async () => undefined, abort: () => false, permissions: permissions('asking-session', 'working-session') },
      },
      async () => {
        const sessions = await sessionsService.listRunningSessions();
        // Only the provider that runs a session is asked about it.
        assert.deepEqual(sessions.map((session) => [session.sessionId, session.waitingForUser, session.waitingKind]), [
          ['asking-session', true, 'question'],
          ['working-session', undefined, undefined],
        ]);
      },
    ));
    startRuns();
    await withClaudeCliRegistry([], async () => await withProviders(
      {
        claude: { run: async () => undefined, abort: () => false, permissions: allowing },
        codex: { run: async () => undefined, abort: () => false, permissions: permissions() },
      },
      async () => {
        const sessions = await sessionsService.listRunningSessions();
        assert.deepEqual(sessions.map((session) => [session.sessionId, session.waitingForUser, session.waitingKind]), [
          ['asking-session', undefined, undefined],
          ['working-session', true, 'permission'],
        ], 'anything else held for the user is a permission');
      },
    ));
  });
});

test('a Claude CLI turn waiting for its user is reported as waiting', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('desktop-session', 'claude', '/tmp/running-project');
    sessionsDb.assignProviderSessionId('desktop-session', 'claude-native-desktop');

    await withClaudeCliRegistry(
      [{ pid: process.pid, sessionId: 'claude-native-desktop', status: 'waiting', entrypoint: 'claude-desktop-3p', startedAt: 8_000 }],
      async () => await withProviders(
        { claude: { run: async () => undefined, abort: () => false } },
        async () => {
          assert.deepEqual(await sessionsService.listRunningSessions(), [{
            sessionId: 'desktop-session',
            provider: 'claude',
            startedAt: 8_000,
            lastSeq: 0,
            canInterrupt: false,
            statusText: 'Waiting for input in the Claude CLI',
            waitingForUser: true,
          }]);
        },
      ),
    );
  });
});

test('running sessions report a turn driven by the Copilot CLI, until it is over', { concurrency: false }, async () => {
  const nativeId = '26f4e54c-14d8-4cb0-a8fc-73e1747fb626';
  const promptedAt = '2026-12-24T09:00:00.000Z';
  const event = (type: string, timestamp: string) => `${JSON.stringify({ type, data: { content: 'x' }, id: `${type}-1`, timestamp })}\n`;
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('copilot-session', 'copilot', '/tmp/running-project');
    sessionsDb.assignProviderSessionId('copilot-session', nativeId);

    await withClaudeCliRegistry([], async () => {
      const directory = path.join(process.env.COPILOT_HOME!, 'session-state', nativeId);
      const transcript = path.join(directory, 'events.jsonl');
      await mkdir(directory, { recursive: true });
      await writeFile(transcript, event('user.message', promptedAt) + event('assistant.message', '2026-12-24T09:00:05.000Z'));
      await withProviders({}, async () => {
        assert.deepEqual(await sessionsService.listRunningSessions(), [], 'no process has the session open');

        // Like the registry fixture above: the one pid guaranteed to be alive.
        await writeFile(path.join(directory, `inuse.${process.pid}.lock`), String(process.pid));
        const running = [{
          sessionId: 'copilot-session',
          provider: 'copilot',
          startedAt: Date.parse(promptedAt),
          lastSeq: 0,
          canInterrupt: false,
          statusText: 'Running in the Copilot CLI',
        }];
        assert.deepEqual(await sessionsService.listRunningSessions(), running);

        assert.ok(chatRunRegistry.startRun({
          appSessionId: 'copilot-session', provider: 'copilot', providerSessionId: nativeId, connection: null, userId: null,
        }));
        const own = await sessionsService.listRunningSessions();
        assert.deepEqual(own.map((session) => [session.sessionId, session.statusText]), [['copilot-session', undefined]], 'a chat run is listed as itself');
        chatRunRegistry.clearAll();

        await appendFile(transcript, event('session.usage_checkpoint', '2026-12-24T09:00:06.000Z'));
        assert.deepEqual(await sessionsService.listRunningSessions(), [], 'the turn is over, though the terminal stays open');
      });
    });
  });
});

test('an unreadable registry never fails the running-sessions poll', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('safe-session', 'claude', '/tmp/running-project');
    sessionsDb.assignProviderSessionId('safe-session', 'claude-native-safe');

    await withClaudeCliRegistry(
      [{ pid: process.pid, sessionId: 'claude-native-safe', status: 'busy', startedAt: 5_000 }],
      async () => {
        // A half-written file sits alongside the good one; it must be skipped
        // rather than abort the whole poll.
        await writeFile(path.join(os.homedir(), '.claude', 'sessions', 'broken.json'), '{"pid":', 'utf8');
        await withProviders(
          { claude: { run: async () => undefined, abort: () => false } },
          async () => {
            const sessions = await sessionsService.listRunningSessions();
            assert.deepEqual(sessions.map((session) => session.sessionId), ['safe-session']);
          },
        );
      },
    );
  });
});

test('a foreign Claude Desktop session whose parent turn ended with a resumed subagent reports as background work', { concurrency: false }, async () => {
  const transcriptDirectory = await mkdtemp(path.join(os.tmpdir(), 'sessions-service-foreign-bg-'));
  const providerSessionId = 'claude-native-desktop-bg';
  const agentId = 'accfe0fed22de1b11';
  const transcriptPath = path.join(transcriptDirectory, `${providerSessionId}.jsonl`);
  const subagentDir = path.join(transcriptDirectory, providerSessionId, 'subagents');
  const processStartedAt = Date.parse('2026-08-21T09:59:00.000Z');
  const resumedAt = Date.parse('2026-08-21T10:10:01.000Z');

  try {
    await mkdir(subagentDir, { recursive: true });
    await writeFile(
      path.join(subagentDir, `agent-${agentId}.jsonl`),
      `${JSON.stringify({ type: 'assistant', isSidechain: true, agentId, timestamp: '2026-08-21T10:10:05.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Working' }] } })}\n`,
      'utf8',
    );
    await writeFile(
      path.join(subagentDir, `agent-${agentId}.meta.json`),
      JSON.stringify({ agentType: 'general-purpose', description: 'Portal voice-files upload UI' }),
      'utf8',
    );
    await writeFile(
      transcriptPath,
      [
        {
          type: 'assistant',
          uuid: 'a-send',
          sessionId: providerSessionId,
          timestamp: '2026-08-21T10:10:00.000Z',
          message: {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'toolu_send_1', name: 'SendMessage', input: { to: agentId, summary: 'Resume upload UI' } }],
          },
        },
        {
          type: 'user',
          uuid: 'u-send',
          sessionId: providerSessionId,
          timestamp: '2026-08-21T10:10:01.000Z',
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'toolu_send_1', content: `Resuming agent ${agentId}` }],
          },
          toolUseResult: { success: true, resumedAgentId: agentId, revivedAgentId: agentId },
        },
        {
          type: 'system',
          subtype: 'stop_hook_summary',
          uuid: 's-stop',
          sessionId: providerSessionId,
          timestamp: '2026-08-21T10:11:00.000Z',
        },
      ].map((row) => JSON.stringify(row)).join('\n') + '\n',
      'utf8',
    );

    await withIsolatedDatabase(async () => {
      sessionsDb.createSession(
        'desktop-bg-session',
        'claude',
        '/tmp/running-project',
        'Desktop background session',
        '2026-08-21T09:59:00.000Z',
        '2026-08-21T10:11:00.000Z',
        transcriptPath,
      );
      sessionsDb.assignProviderSessionId('desktop-bg-session', providerSessionId);

      await withClaudeCliRegistry(
        [{ pid: process.pid, sessionId: providerSessionId, status: 'busy', entrypoint: 'claude-desktop-3p', startedAt: processStartedAt }],
        async () => await withProviders(
          { claude: { run: async () => undefined, abort: () => false } },
          async () => {
            assert.deepEqual(await sessionsService.listRunningSessions(), [{
              sessionId: 'desktop-bg-session',
              provider: 'claude',
              startedAt: resumedAt,
              lastSeq: 0,
              background: true,
              canInterrupt: false,
              tasks: [{
                taskId: agentId,
                toolUseId: 'toolu_send_1',
                taskType: 'local_agent',
                description: 'Portal voice-files upload UI',
                startedAt: resumedAt,
                canStop: false,
              }],
            }]);
          },
        ),
      );

      // When the foreign CLI is waiting on user input, waitingForUser takes
      // precedence over background-only while keeping the open tasks attached.
      await withClaudeCliRegistry(
        [{ pid: process.pid, sessionId: providerSessionId, status: 'waiting', entrypoint: 'claude-desktop-3p', startedAt: processStartedAt }],
        async () => await withProviders(
          { claude: { run: async () => undefined, abort: () => false } },
          async () => {
            assert.deepEqual(await sessionsService.listRunningSessions(), [{
              sessionId: 'desktop-bg-session',
              provider: 'claude',
              startedAt: processStartedAt,
              lastSeq: 0,
              canInterrupt: false,
              statusText: 'Waiting for input in the Claude CLI',
              waitingForUser: true,
              tasks: [{
                taskId: agentId,
                toolUseId: 'toolu_send_1',
                taskType: 'local_agent',
                description: 'Portal voice-files upload UI',
                startedAt: resumedAt,
                canStop: false,
              }],
            }]);
          },
        ),
      );
    });
  } finally {
    await rm(transcriptDirectory, { recursive: true, force: true });
  }
});


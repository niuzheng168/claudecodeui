import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  closeConnection,
  initializeDatabase,
  sessionsDb,
} from '@/modules/database/index.js';

import {
  buildNotificationPayload,
  setProviderDisplayNameResolver,
} from '../services/notification-orchestrator.service.js';

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), 'notification-orchestrator-'));
  const databasePath = path.join(temporaryDirectory, 'auth.db');

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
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
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

test('notification payload uses the app session id for a provider session id', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-session-1', 'claude', '/workspace/demo');
    sessionsDb.assignProviderSessionId('app-session-1', 'claude-native-1');

    const payload = buildNotificationPayload({
      provider: 'claude',
      sessionId: 'claude-native-1',
      kind: 'stop',
      code: 'run.stopped',
      meta: { stopReason: 'completed' },
    });

    assert.equal(payload.data.sessionId, 'app-session-1');
    assert.match(payload.data.tag, /app-session-1/);
  });
});

test('notification payload formats display names for all built-in and custom ACP providers', () => {
  const cases: Array<[string, string]> = [
    ['opencode', 'OpenCode'],
    ['antigravity', 'Google Antigravity'],
    ['gemini', 'Gemini CLI'],
    ['copilot', 'GitHub Copilot'],
    ['kiro', 'Kiro CLI'],
    ['system', 'System'],
  ];

  for (const [provider, expectedLabel] of cases) {
    const payload = buildNotificationPayload({
      provider,
      sessionId: null,
      kind: 'stop',
      code: 'run.stopped',
      meta: { stopReason: 'completed' },
    });
    assert.ok(
      payload.body.startsWith(`${expectedLabel}: `),
      `expected body "${payload.body}" to start with "${expectedLabel}: "`,
    );
  }

  // Dynamic resolver wired by providerRegistry supplies custom ACP agent display names
  setProviderDisplayNameResolver((provider) => (provider === 'acp-goose' ? 'Goose Agent' : null));
  try {
    const customPayload = buildNotificationPayload({
      provider: 'acp-goose',
      sessionId: null,
      kind: 'stop',
      code: 'run.stopped',
      meta: { stopReason: 'completed' },
    });
    assert.ok(customPayload.body.startsWith('Goose Agent: '));
  } finally {
    setProviderDisplayNameResolver(null);
  }
});

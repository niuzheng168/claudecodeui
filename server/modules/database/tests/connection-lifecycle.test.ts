import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { authenticateWebSocket } from '@/modules/auth/index.js';
import {
  appConfigDb,
  closeConnection,
  getConnection,
  initializeDatabase,
  projectsDb,
  userDb,
} from '@/modules/database/index.js';
import { getPublicKey } from '@/modules/notifications/index.js';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const jwt = require('jsonwebtoken') as {
  sign(payload: Record<string, unknown>, secret: string, options: { expiresIn: string }): string;
};
const tsxLoader = require.resolve('tsx');
const cloudcliRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const serverTsconfig = path.join(cloudcliRoot, 'server', 'tsconfig.json');

test('importing server modules does not eagerly open or create DATABASE_PATH', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-lazy-db-'));
  const nestedDbPath = path.join(tempDir, 'never-created', 'auth.db');

  try {
    const script = [
      "await import('@/modules/database/index.js');",
      "await import('@/modules/notifications/index.js');",
      "await import('@/modules/auth/index.js');",
      "await import('@/modules/providers/services/sessions.service.js');",
      "await import('@/modules/providers/list/claude/claude-sessions.provider.js');",
      "await import('@/modules/providers/services/session-pull-requests.service.js');",
    ].join('\n');

    await execFileAsync(
      process.execPath,
      ['--import', tsxLoader, '--input-type=module', '-e', script],
      {
        cwd: cloudcliRoot,
        env: {
          ...process.env,
          DATABASE_PATH: nestedDbPath,
          CODEY_PORTAL_SSO: 'false',
          TSX_TSCONFIG_PATH: serverTsconfig,
        },
        timeout: 30_000,
      },
    );

    assert.equal(
      existsSync(nestedDbPath),
      false,
      'importing database, auth, notifications, and provider modules must not create the SQLite file',
    );
    assert.equal(
      existsSync(path.dirname(nestedDbPath)),
      false,
      'importing modules must not even create the database parent directory',
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('getConnection switches automatically when DATABASE_PATH changes without closeConnection()', { concurrency: false }, async () => {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const previousJwtSecret = process.env.JWT_SECRET;
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-db-switch-'));
  const dbPathA = path.join(tempDir, 'a.db');
  const dbPathB = path.join(tempDir, 'b.db');

  try {
    await writeFile(dbPathA, '');
    await writeFile(dbPathB, '');
    delete process.env.JWT_SECRET;

    closeConnection();
    process.env.DATABASE_PATH = dbPathA;
    await initializeDatabase();
    const connA = getConnection();
    projectsDb.createProjectPath('/tmp/project-a', 'Project A');
    const userA = userDb.createUser('alice', 'hash-a');
    const secretA = appConfigDb.getOrCreateJwtSecret();
    const vapidA = getPublicKey();
    const tokenA = jwt.sign({ userId: userA.id, username: userA.username }, secretA, { expiresIn: '1h' });
    assert.equal(authenticateWebSocket(tokenA)?.username, 'alice');

    // Switch DATABASE_PATH without calling closeConnection().
    process.env.DATABASE_PATH = dbPathB;
    const connB = getConnection();
    assert.notEqual(connB, connA);
    assert.equal(connA.open, false, 'previous connection must be closed when DATABASE_PATH changes');
    await initializeDatabase();
    projectsDb.createProjectPath('/tmp/project-b', 'Project B');
    const userB = userDb.createUser('bob', 'hash-b');
    const secretB = appConfigDb.getOrCreateJwtSecret();
    const vapidB = getPublicKey();
    const tokenB = jwt.sign({ userId: userB.id, username: userB.username }, secretB, { expiresIn: '1h' });

    assert.notEqual(secretB, secretA, 'new database should have its own JWT secret');
    assert.notEqual(vapidB, vapidA, 'VAPID cache must invalidate when the DB connection switches');
    assert.equal(authenticateWebSocket(tokenA), null, 'token signed with DB A secret must not verify against DB B');
    assert.equal(authenticateWebSocket(tokenB)?.username, 'bob', 'auth middleware must pick up DB B secret lazily');

    // Verify dbPathA was NOT polluted by writes made after switching to dbPathB.
    assert.deepEqual(
      projectsDb.getProjectPaths().map((project) => project.project_path),
      ['/tmp/project-b'],
    );
    process.env.DATABASE_PATH = dbPathA;
    assert.deepEqual(
      projectsDb.getProjectPaths().map((project) => project.project_path),
      ['/tmp/project-a'],
    );
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    if (previousJwtSecret === undefined) {
      delete process.env.JWT_SECRET;
    } else {
      process.env.JWT_SECRET = previousJwtSecret;
    }
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('getConnection supports :memory: without creating a file on disk', { concurrency: false }, () => {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const previousCwd = process.cwd();
  const tempDir = path.join(os.tmpdir(), `cloudcli-mem-db-${Date.now()}`);

  try {
    closeConnection();
    process.env.DATABASE_PATH = ':memory:';
    const first = getConnection();
    const second = getConnection();
    assert.equal(first, second, 'repeated :memory: calls should reuse the same in-memory connection');
    assert.equal(existsSync(path.join(previousCwd, ':memory:')), false);
    assert.equal(existsSync(path.join(tempDir, ':memory:')), false);
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
  }
});

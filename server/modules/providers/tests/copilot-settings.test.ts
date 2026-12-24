import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  copilotHome, copilotSessionDirectory, copilotSessionHolders, copilotTranscriptPath, isCopilotSessionId, readCopilotWorkspace,
} from '@/modules/providers/list/copilot/copilot-settings.service.js';

import { withCopilotHome } from './fixtures/fake-copilot-runtime.js';

const ID = '15a64b20-9c44-4f0c-bb59-2d5253b77e0c';

test('only a session ID becomes a path', () => {
  assert.equal(isCopilotSessionId(ID), true);
  assert.equal(isCopilotSessionId(ID.toUpperCase()), true);
  for (const id of ['', '..', '../../etc/passwd', `${ID}/../..`, `../${ID}`, `${ID}\n`, ` ${ID}`, ID.slice(1), ID.replaceAll('-', '')]) {
    assert.equal(isCopilotSessionId(id), false, JSON.stringify(id));
    assert.throws(() => copilotSessionDirectory(id), /Invalid Copilot session ID/);
    assert.throws(() => copilotTranscriptPath(id), /Invalid Copilot session ID/);
  }
});

test('COPILOT_HOME moves everything, as in Copilot itself', async () => {
  await withCopilotHome(async ({ home, transcript }) => {
    assert.equal(copilotTranscriptPath(ID), transcript(ID));
    process.env.COPILOT_HOME = '  ';
    assert.equal(copilotHome(), path.join(os.homedir(), '.copilot'));
    process.env.COPILOT_HOME = home;
  });
});

test('workspace.yaml gives a session its directory, name and dates', async () => {
  await withCopilotHome(async ({ writeSession, workspace, directory }) => {
    await writeSession(ID, [], { name: 'Request to Reply OK (fork)', user_named: true, branch: 'master' });
    assert.deepEqual(await readCopilotWorkspace(ID), {
      id: ID, cwd: workspace, name: 'Request to Reply OK (fork)', userNamed: true,
      createdAt: '2026-12-24T10:00:00.000Z', updatedAt: '2026-12-24T10:00:00.000Z',
    });
    await writeSession(ID, []);
    assert.deepEqual([(await readCopilotWorkspace(ID))?.name, (await readCopilotWorkspace(ID))?.userNamed], [null, false]);

    // What cannot be trusted or understood is no session, and is read again when it changes.
    const file = path.join(directory(ID), 'workspace.yaml');
    for (const text of ['', 'id: [', `id: 00000000-0000-4000-8000-000000000000\ncwd: ${workspace}\n`, `id: ${ID}\n`, `id: ${ID}\ncwd: relative/path\n`]) {
      await writeFile(file, text);
      assert.equal(await readCopilotWorkspace(ID), null, JSON.stringify(text));
    }
    assert.equal(await readCopilotWorkspace('26b6e499-f6e3-4fa4-abc7-fffd7074eb3c'), null, 'no such session');
  });
});

test('a session is held by the living processes that locked it, not by what a crash left behind', async () => {
  await withCopilotHome(async ({ directory }) => {
    assert.deepEqual(await copilotSessionHolders(ID), []);
    assert.deepEqual(await copilotSessionHolders('../elsewhere'), []);
    await mkdir(directory(ID), { recursive: true });
    const lock = (name: string) => path.join(directory(ID), name);
    const gone = spawnSync(process.execPath, ['--version']).pid;
    for (const name of [`inuse.${gone}.lock`, 'inuse.0.lock', 'inuse.x.lock', 'inuse.lock', `inuse.${process.pid}.lock.tmp`]) await writeFile(lock(name), '');
    assert.deepEqual(await copilotSessionHolders(ID), []);
    await writeFile(lock(`inuse.${process.pid}.lock`), '');
    assert.deepEqual(await copilotSessionHolders(ID), [process.pid]);
    // The machine was restarted since, and the lock's process ID now names another program.
    await utimes(lock(`inuse.${process.pid}.lock`), 1_000_000_000, 1_000_000_000);
    assert.deepEqual(await copilotSessionHolders(ID), []);
  });
});

test('a lock older than the process that now has its ID is nobody\'s', { skip: process.platform !== 'linux' }, async () => {
  await withCopilotHome(async ({ directory }) => {
    await mkdir(directory(ID), { recursive: true });
    const lock = path.join(directory(ID), `inuse.${process.pid}.lock`);
    await writeFile(lock, '');
    const started = Date.now() / 1000 - process.uptime();
    await utimes(lock, started - 60, started - 60);
    assert.deepEqual(await copilotSessionHolders(ID), []);
    await utimes(lock, started + 1, started + 1);
    assert.deepEqual(await copilotSessionHolders(ID), [process.pid]);
  });
});

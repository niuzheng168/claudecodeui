import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { AcpRpcError } from '@/modules/providers/acp/transport/acp-errors.js';
import { AcpWorkspaceCapabilitiesHandler } from '@/modules/providers/acp/transport/acp-workspace-capabilities.js';

let tempRoot = '';
let workspaceDir = '';
let outsideDir = '';
let assetsDir = '';

before(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'acp-workspace-caps-'));
  workspaceDir = path.join(tempRoot, 'workspace');
  outsideDir = path.join(tempRoot, 'outside');
  assetsDir = path.join(tempRoot, 'assets');
  await Promise.all([mkdir(workspaceDir), mkdir(outsideDir), mkdir(assetsDir)]);

  await writeFile(path.join(workspaceDir, 'hello.txt'), 'line1\nline2\nline3\nline4\n', 'utf8');
  await writeFile(path.join(outsideDir, 'secret.txt'), 'TOP_SECRET', 'utf8');
  await writeFile(path.join(assetsDir, 'upload.txt'), 'UPLOADED_CONTENT', 'utf8');

  // Symlink inside workspace pointing outside workspace.
  await symlink(path.join(outsideDir, 'secret.txt'), path.join(workspaceDir, 'escape-file.txt'));
  await symlink(outsideDir, path.join(workspaceDir, 'escape-dir'));
});

after(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

test('fs/read_text_file and fs/write_text_file operate inside workspace and honour line/limit slicing', async () => {
  const handler = new AcpWorkspaceCapabilitiesHandler({
    workspaceRoot: workspaceDir,
    readOnlyAssetsDir: assetsDir,
    enableFs: true,
    enableTerminal: false,
  });

  const full = (await handler.handleRequest('fs/read_text_file', { path: 'hello.txt' })) as { content: string };
  assert.equal(full.content, 'line1\nline2\nline3\nline4\n');

  const sliced = (await handler.handleRequest('fs/read_text_file', {
    path: 'hello.txt',
    line: 2,
    limit: 2,
  })) as { content: string };
  assert.equal(sliced.content, 'line2\nline3');

  await handler.handleRequest('fs/write_text_file', {
    path: 'nested/out.txt',
    content: 'written-ok',
  });
  const onDisk = await readFile(path.join(workspaceDir, 'nested', 'out.txt'), 'utf8');
  assert.equal(onDisk, 'written-ok');

  // Uploaded assets directory is read-only allowed.
  const uploaded = (await handler.handleRequest('fs/read_text_file', {
    path: path.join(assetsDir, 'upload.txt'),
  })) as { content: string };
  assert.equal(uploaded.content, 'UPLOADED_CONTENT');

  await assert.rejects(
    handler.handleRequest('fs/write_text_file', {
      path: path.join(assetsDir, 'evil.txt'),
      content: 'nope',
    }),
    (err: unknown) => err instanceof AcpRpcError && err.code === -32602,
  );
});

test('rejects path traversal and symlink escapes with JSON-RPC -32602 on both read and write', async () => {
  const handler = new AcpWorkspaceCapabilitiesHandler({
    workspaceRoot: workspaceDir,
    readOnlyAssetsDir: assetsDir,
    enableFs: true,
  });

  // Lexical traversal outside workspace.
  await assert.rejects(
    handler.handleRequest('fs/read_text_file', { path: '../outside/secret.txt' }),
    (err: unknown) => err instanceof AcpRpcError && err.code === -32602,
  );

  // Symlink file escape on read.
  await assert.rejects(
    handler.handleRequest('fs/read_text_file', { path: 'escape-file.txt' }),
    (err: unknown) => err instanceof AcpRpcError && err.code === -32602,
  );

  // Symlink file escape on write (existing symlink target).
  await assert.rejects(
    handler.handleRequest('fs/write_text_file', { path: 'escape-file.txt', content: 'pwned' }),
    (err: unknown) => err instanceof AcpRpcError && err.code === -32602,
  );

  // Symlink directory escape on write (new file under symlinked dir).
  await assert.rejects(
    handler.handleRequest('fs/write_text_file', { path: 'escape-dir/new.txt', content: 'pwned' }),
    (err: unknown) => err instanceof AcpRpcError && err.code === -32602,
  );

  // Original outside secret remains untouched.
  assert.equal(await readFile(path.join(outsideDir, 'secret.txt'), 'utf8'), 'TOP_SECRET');
});

test('terminal/* strips internal server env vars, enforces output truncation, and kills entire process tree', async () => {
  const prevDbPath = process.env.DATABASE_PATH;
  const prevJwt = process.env.JWT_SECRET;
  const prevPortal = process.env.CODEY_PORTAL_TOKEN;
  process.env.DATABASE_PATH = '/var/lib/codey/auth.db';
  process.env.JWT_SECRET = 'super-secret-jwt';
  process.env.CODEY_PORTAL_TOKEN = 'portal-secret';

  const handler = new AcpWorkspaceCapabilitiesHandler({
    workspaceRoot: workspaceDir,
    enableFs: false,
    enableTerminal: true,
    maxTerminalOutputBytes: 64,
    killGraceMs: 250,
  });

  try {
    // 1. Verify internal server env vars are stripped (from both inherited env and request env).
    const { terminalId: envTerm } = (await handler.handleRequest('terminal/create', {
      command: process.execPath,
      args: [
        '-e',
        'console.log(JSON.stringify({ db: process.env.DATABASE_PATH ?? null, jwt: process.env.JWT_SECRET ?? null, portal: process.env.CODEY_PORTAL_TOKEN ?? null, ok: process.env.SAFE_VAR ?? null }))',
      ],
      cwd: workspaceDir,
      env: [
        { name: 'SAFE_VAR', value: 'visible' },
        { name: 'DATABASE_PATH', value: 'blocked' },
        { name: 'CODEY_PORTAL_TOKEN', value: 'blocked' },
      ],
    })) as { terminalId: string };

    const envExit = (await handler.handleRequest('terminal/wait_for_exit', {
      terminalId: envTerm,
    })) as { exitCode: number };
    assert.equal(envExit.exitCode, 0);

    const envOut = (await handler.handleRequest('terminal/output', {
      terminalId: envTerm,
    })) as { output: string; truncated: boolean };
    assert.deepEqual(JSON.parse(envOut.output.trim()), {
      db: null,
      jwt: null,
      portal: null,
      ok: 'visible',
    });
    await handler.handleRequest('terminal/release', { terminalId: envTerm });

    // 2. Verify output truncation preserves valid UTF-8.
    const { terminalId: truncTerm } = (await handler.handleRequest('terminal/create', {
      command: process.execPath,
      args: ['-e', 'process.stdout.write("你好世界".repeat(20))'],
      cwd: workspaceDir,
    })) as { terminalId: string };
    await handler.handleRequest('terminal/wait_for_exit', { terminalId: truncTerm });
    const truncOut = (await handler.handleRequest('terminal/output', {
      terminalId: truncTerm,
    })) as { output: string; truncated: boolean };
    assert.equal(truncOut.truncated, true);
    assert.ok(Buffer.byteLength(truncOut.output, 'utf8') <= 64);
    assert.equal(truncOut.output.includes('\uFFFD'), false);
    await handler.handleRequest('terminal/release', { terminalId: truncTerm });

    // 3. Verify process-tree kill terminates spawned grandchild as well.
    const pidFile = path.join(workspaceDir, 'grandchild.pid');
    const { terminalId: treeTerm } = (await handler.handleRequest('terminal/create', {
      command: process.execPath,
      args: [
        '-e',
        `const { spawn } = require('node:child_process');
         const fs = require('node:fs');
         const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
         fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
         setInterval(() => {}, 1000);`,
      ],
      cwd: workspaceDir,
    })) as { terminalId: string };

    // Wait for grandchild PID file.
    let grandchildPid = 0;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const raw = await readFile(pidFile, 'utf8').catch(() => '');
      if (/^\d+$/.test(raw.trim())) {
        grandchildPid = Number(raw.trim());
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    assert.ok(grandchildPid > 0, 'expected grandchild process to spawn');

    await handler.handleRequest('terminal/kill', { terminalId: treeTerm });
    await handler.handleRequest('terminal/release', { terminalId: treeTerm });

    // Confirm grandchild is dead.
    let grandchildAlive = true;
    const checkDeadline = Date.now() + 3000;
    while (Date.now() < checkDeadline) {
      try {
        process.kill(grandchildPid, 0);
        await new Promise((resolve) => setTimeout(resolve, 30));
      } catch {
        grandchildAlive = false;
        break;
      }
    }
    assert.equal(grandchildAlive, false, 'grandchild process must be killed with process group');
  } finally {
    await handler.disposeAll();
    if (prevDbPath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = prevDbPath;
    }
    if (prevJwt === undefined) {
      delete process.env.JWT_SECRET;
    } else {
      process.env.JWT_SECRET = prevJwt;
    }
    if (prevPortal === undefined) {
      delete process.env.CODEY_PORTAL_TOKEN;
    } else {
      process.env.CODEY_PORTAL_TOKEN = prevPortal;
    }
  }
});

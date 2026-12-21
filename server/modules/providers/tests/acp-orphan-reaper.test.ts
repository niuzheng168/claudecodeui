import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { reapOrphanedAcpServers } from '@/modules/providers/acp/pool/acp-orphan-reaper.js';

async function createFakeProcEntry(
  procRoot: string,
  pid: string,
  opts: { environ: string; cmdline: string; pidNsTarget?: string },
): Promise<void> {
  const dir = path.join(procRoot, pid);
  await mkdir(path.join(dir, 'ns'), { recursive: true });
  await writeFile(path.join(dir, 'environ'), opts.environ, 'utf8');
  await writeFile(path.join(dir, 'cmdline'), opts.cmdline, 'utf8');
  if (opts.pidNsTarget) {
    await symlink(opts.pidNsTarget, path.join(dir, 'ns', 'pid'));
  }
}

test('reaps dead-owner ACP and legacy OpenCode servers while sparing alive owners and foreign PID namespaces', async () => {
  const procRoot = await mkdtemp(path.join(os.tmpdir(), 'fake-acp-proc-'));
  try {
    await mkdir(path.join(procRoot, 'self', 'ns'), { recursive: true });
    await symlink('pid:[4026531836]', path.join(procRoot, 'self', 'ns', 'pid'));

    // 1001: ACP server whose owner (9001) is dead -> MUST be reaped (process group).
    await createFakeProcEntry(procRoot, '1001', {
      environ: 'PATH=/usr/bin\0CLOUDCLI_ACP_OWNER_PID=9001\0CLOUDCLI_ACP_DIALECT=opencode\0',
      cmdline: 'opencode\0acp\0',
      pidNsTarget: 'pid:[4026531836]',
    });

    // 1002: ACP server whose owner (9002) is still alive -> MUST be spared.
    await createFakeProcEntry(procRoot, '1002', {
      environ: 'CLOUDCLI_ACP_OWNER_PID=9002\0CLOUDCLI_ACP_DIALECT=cursor\0',
      cmdline: 'cursor-agent\0acp\0',
      pidNsTarget: 'pid:[4026531836]',
    });

    // 1003: ACP server in a different PID namespace (container) -> MUST be skipped.
    await createFakeProcEntry(procRoot, '1003', {
      environ: 'CLOUDCLI_ACP_OWNER_PID=9001\0CLOUDCLI_ACP_DIALECT=gemini\0',
      cmdline: 'gemini\0--acp\0',
      pidNsTarget: 'pid:[4026539999]',
    });

    // 1004: Legacy OpenCode turn server with dead owner -> MUST be reaped.
    await createFakeProcEntry(procRoot, '1004', {
      environ: 'CLOUDCLI_OPENCODE_OWNER_PID=9001\0',
      cmdline: 'opencode\0serve\0--hostname=127.0.0.1\0--port=45123\0',
      pidNsTarget: 'pid:[4026531836]',
    });

    // 1005: Unrelated background command inheriting legacy env var -> MUST be spared.
    await createFakeProcEntry(procRoot, '1005', {
      environ: 'CLOUDCLI_OPENCODE_OWNER_PID=9001\0',
      cmdline: 'node\0dev-server.js\0',
      pidNsTarget: 'pid:[4026531836]',
    });

    // 1006: Unreadable PID namespace -> MUST be skipped.
    await createFakeProcEntry(procRoot, '1006', {
      environ: 'CLOUDCLI_ACP_OWNER_PID=9001\0',
      cmdline: 'copilot\0--acp\0',
    });

    const killed: Array<{ pid: number; signal: NodeJS.Signals; processGroup: boolean }> = [];
    const alivePids = new Set([9002]);

    const count = await reapOrphanedAcpServers(procRoot, {
      selfPid: 7777,
      isProcessAlive: (pid) => alivePids.has(pid),
      killProcess: (pid, signal, processGroup) => {
        killed.push({ pid, signal, processGroup });
      },
    });

    assert.equal(count, 2);
    assert.deepEqual(
      killed.sort((a, b) => a.pid - b.pid),
      [
        { pid: 1001, signal: 'SIGTERM', processGroup: true },
        { pid: 1004, signal: 'SIGTERM', processGroup: false },
      ],
    );
  } finally {
    await rm(procRoot, { recursive: true, force: true });
  }
});

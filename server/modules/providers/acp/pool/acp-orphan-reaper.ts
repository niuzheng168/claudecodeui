import { readdir, readFile, readlink } from 'node:fs/promises';
import path from 'node:path';

import { ACP_OWNER_PID_ENV } from './acp-server-key.js';

/** Legacy OpenCode owner marker preserved for seamless migration compatibility. */
const LEGACY_OPENCODE_OWNER_PID_ENV = 'CLOUDCLI_OPENCODE_OWNER_PID';

export type ReapOrphanedAcpServersOptions = {
  /** Override liveness check for deterministic offline tests. */
  isProcessAlive?: (pid: number) => boolean;
  /** Override signal delivery for deterministic offline tests. */
  killProcess?: (pid: number, signal: NodeJS.Signals, processGroup: boolean) => void;
  /** Override current PID (defaults to `process.pid`). */
  selfPid?: number;
};

function defaultIsProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists and belongs to another user.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function defaultKillProcess(pid: number, signal: NodeJS.Signals, processGroup: boolean): void {
  if (processGroup) {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Fall back to signalling the PID directly if it is not a process group leader.
    }
  }
  process.kill(pid, signal);
}

/**
 * Reaps pooled ACP child processes (and legacy `opencode serve` turn servers)
 * left behind after a previous CloudCLI process died abruptly (e.g. `SIGKILL`
 * or OOM).
 *
 * Scans Linux `/proc` (or a fake `/proc` directory in tests) within the same
 * PID namespace only — processes in another or unreadable PID namespace are
 * strictly skipped so host CloudCLI never touches container processes.
 */
export async function reapOrphanedAcpServers(
  procRoot = '/proc',
  options: ReapOrphanedAcpServersOptions = {},
): Promise<number> {
  if (procRoot === '/proc' && process.platform !== 'linux') {
    return 0;
  }

  const ownNamespace = await readlink(path.join(procRoot, 'self', 'ns', 'pid')).catch(() => null);
  if (!ownNamespace) {
    return 0;
  }

  const selfPid = options.selfPid ?? process.pid;
  const isAlive = options.isProcessAlive ?? defaultIsProcessAlive;
  const killProcess = options.killProcess ?? defaultKillProcess;

  let reaped = 0;
  const entries = await readdir(procRoot).catch(() => [] as string[]);

  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) {
      continue;
    }
    const pid = Number(entry);
    if (!Number.isInteger(pid) || pid <= 0 || pid === selfPid) {
      continue;
    }

    const [environ, cmdline, namespace] = await Promise.all([
      readFile(path.join(procRoot, entry, 'environ'), 'utf8').catch(() => ''),
      readFile(path.join(procRoot, entry, 'cmdline'), 'utf8').catch(() => ''),
      readlink(path.join(procRoot, entry, 'ns', 'pid')).catch(() => null),
    ]);

    if (namespace !== ownNamespace) {
      continue;
    }

    const envEntries = environ.split('\0');
    const acpOwnerEntry = envEntries.find((variable) => variable.startsWith(`${ACP_OWNER_PID_ENV}=`));
    const legacyOwnerEntry = envEntries.find((variable) =>
      variable.startsWith(`${LEGACY_OPENCODE_OWNER_PID_ENV}=`),
    );

    let ownerPid = Number.NaN;
    let useProcessGroup = true;

    if (acpOwnerEntry) {
      ownerPid = Number(acpOwnerEntry.slice(ACP_OWNER_PID_ENV.length + 1));
      useProcessGroup = true;
    } else if (legacyOwnerEntry) {
      const args = cmdline.split('\0');
      const isLegacyOpenCodeServer = args.includes('serve')
        && args.includes('--hostname=127.0.0.1')
        && args.some((arg) => arg.startsWith('--port='));
      if (!isLegacyOpenCodeServer) {
        continue;
      }
      ownerPid = Number(legacyOwnerEntry.slice(LEGACY_OPENCODE_OWNER_PID_ENV.length + 1));
      useProcessGroup = false;
    } else {
      continue;
    }

    if (!Number.isInteger(ownerPid) || ownerPid <= 0 || isAlive(ownerPid)) {
      continue;
    }

    try {
      killProcess(pid, 'SIGTERM', useProcessGroup);
      reaped += 1;
    } catch {
      // Already exited.
    }
  }

  return reaped;
}

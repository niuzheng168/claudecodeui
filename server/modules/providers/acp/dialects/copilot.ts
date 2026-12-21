import path from 'node:path';

import { readObjectRecord } from '@/shared/utils.js';

import {
  DEFAULT_ACP_CAPABILITIES,
  type AcpDialect,
  type AcpToolCallUpdate,
} from './acp-dialect.js';

const COPILOT_SCRUBBED_ENV_KEYS = [
  'COPILOT_ALLOW_ALL',
  'COPILOT_ASSISTED_APPROVAL',
] as const;

const SHELL_FOOTER_PATTERN = /\s*<shellId:\s*[^>]+\s+completed with exit code\s+(-?\d+)\s*>\s*$/i;

function stripShellFooter(text: string): { cleaned: string; exitCode?: number } {
  const match = SHELL_FOOTER_PATTERN.exec(text);
  if (!match) {
    return { cleaned: text };
  }
  const exitCode = Number.parseInt(match[1], 10);
  return {
    cleaned: text.slice(0, match.index),
    ...(Number.isFinite(exitCode) ? { exitCode } : {}),
  };
}

function normalizeCopilotToolUpdate(update: AcpToolCallUpdate): AcpToolCallUpdate {
  let detectedExitCode: number | undefined;
  let nextContent = update.content;

  if (Array.isArray(update.content)) {
    let changed = false;
    const mapped = update.content.map((block) => {
      if (!block || typeof block !== 'object') {
        return block;
      }
      if (block.type === 'text' && typeof block.text === 'string') {
        const stripped = stripShellFooter(block.text);
        if (stripped.exitCode !== undefined) {
          detectedExitCode = stripped.exitCode;
          changed = true;
          return { ...block, text: stripped.cleaned };
        }
      }
      if (block.type === 'content' && block.content && typeof block.content === 'object') {
        const inner = block.content as Record<string, unknown>;
        if (typeof inner.text === 'string') {
          const stripped = stripShellFooter(inner.text);
          if (stripped.exitCode !== undefined) {
            detectedExitCode = stripped.exitCode;
            changed = true;
            return { ...block, content: { ...inner, text: stripped.cleaned } };
          }
        }
      }
      return block;
    });
    if (changed) {
      nextContent = mapped;
    }
  }

  let nextRawOutput = update.rawOutput;
  if (typeof update.rawOutput === 'string') {
    const stripped = stripShellFooter(update.rawOutput);
    if (stripped.exitCode !== undefined) {
      detectedExitCode = stripped.exitCode;
      nextRawOutput = {
        stdout: stripped.cleaned,
        exitCode: stripped.exitCode,
      };
    }
  } else {
    const rawRec = readObjectRecord(update.rawOutput);
    if (rawRec) {
      let rawChanged = false;
      const copy: Record<string, unknown> = { ...rawRec };
      for (const field of ['stdout', 'output'] as const) {
        if (typeof copy[field] === 'string') {
          const stripped = stripShellFooter(copy[field]);
          if (stripped.exitCode !== undefined) {
            detectedExitCode = stripped.exitCode;
            copy[field] = stripped.cleaned;
            rawChanged = true;
          }
        }
      }
      if (detectedExitCode !== undefined && typeof copy.exitCode !== 'number') {
        copy.exitCode = detectedExitCode;
        rawChanged = true;
      }
      if (rawChanged) {
        nextRawOutput = copy;
      }
    } else if (detectedExitCode !== undefined) {
      nextRawOutput = { exitCode: detectedExitCode };
    }
  }

  if (nextContent === update.content && nextRawOutput === update.rawOutput) {
    return update;
  }

  return {
    ...update,
    ...(nextContent ? { content: nextContent } : {}),
    rawOutput: nextRawOutput,
  };
}

/**
 * GitHub Copilot CLI ACP v1 dialect (`shared-multi-cwd`, orthogonal `allow_all`
 * permission config + `agent`/`plan` interaction modes, env scrubbing).
 */
export const COPILOT_ACP_DIALECT: AcpDialect = {
  id: 'copilot',
  displayName: 'GitHub Copilot',
  source: 'builtin',
  command: 'copilot',
  buildArgs: () => ['--acp'],
  scrubEnvironment: (env) => {
    const removed: string[] = [];
    for (const key of COPILOT_SCRUBBED_ENV_KEYS) {
      if (key in env) {
        delete env[key];
        removed.push(key);
      }
    }
    return removed;
  },
  poolPolicy: {
    cwdScope: 'shared-multi-cwd',
    idleTtlMs: 60_000,
    resolveAccountKey: ({ homeDir, env }) => env.COPILOT_HOME?.trim() || path.join(homeDir, '.copilot'),
    getConfigFingerprintPaths: ({ homeDir, env }) => {
      const root = env.COPILOT_HOME?.trim() || path.join(homeDir, '.copilot');
      return [path.join(root, 'config.json'), path.join(root, 'mcp-config.json')];
    },
  },
  clientCapabilities: {
    elicitationForm: true,
  },
  capabilities: DEFAULT_ACP_CAPABILITIES,
  permissionMapping: {
    permissionConfig: {
      category: 'permission',
      id: 'allow_all',
      values: {
        default: 'off',
        acceptEdits: 'auto',
        bypassPermissions: 'on',
        plan: 'off',
      },
    },
    interactionModes: {
      default: 'agent',
      acceptEdits: 'agent',
      bypassPermissions: 'agent',
      plan: 'plan',
    },
  },
  historyMode: 'codey-jsonl',
  normalizeToolUpdate: normalizeCopilotToolUpdate,
};

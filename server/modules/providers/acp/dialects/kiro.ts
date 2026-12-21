import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { readObjectRecord } from '@/shared/utils.js';

import {
  DEFAULT_ACP_CAPABILITIES,
  type AcpDialect,
  type AcpDialectNotificationResult,
  type AcpToolCallUpdate,
} from './acp-dialect.js';

function normalizeFileUriPath(rawPath: string): string {
  if (!rawPath.startsWith('file://')) {
    return rawPath;
  }
  try {
    return fileURLToPath(rawPath);
  } catch {
    return rawPath.replace(/^file:\/\//, '');
  }
}

function normalizeKiroToolUpdate(update: AcpToolCallUpdate): AcpToolCallUpdate {
  let changed = false;

  let nextDiff = update.diff;
  if (nextDiff && typeof nextDiff.path === 'string' && nextDiff.path.startsWith('file://')) {
    nextDiff = { ...nextDiff, path: normalizeFileUriPath(nextDiff.path) };
    changed = true;
  }

  let nextContent = update.content;
  if (Array.isArray(update.content)) {
    let contentChanged = false;
    const mapped = update.content.map((block) => {
      if (
        block
        && typeof block === 'object'
        && block.type === 'diff'
        && typeof block.path === 'string'
        && block.path.startsWith('file://')
      ) {
        contentChanged = true;
        return { ...block, path: normalizeFileUriPath(block.path) };
      }
      return block;
    });
    if (contentChanged) {
      nextContent = mapped;
      changed = true;
    }
  }

  let nextLocations = update.locations;
  if (Array.isArray(update.locations)) {
    let locChanged = false;
    const mapped = update.locations.map((loc) => {
      if (loc && typeof loc.path === 'string' && loc.path.startsWith('file://')) {
        locChanged = true;
        return { ...loc, path: normalizeFileUriPath(loc.path) };
      }
      return loc;
    });
    if (locChanged) {
      nextLocations = mapped;
      changed = true;
    }
  }

  if (!changed) {
    return update;
  }

  return {
    ...update,
    ...(nextDiff ? { diff: nextDiff } : {}),
    ...(nextContent ? { content: nextContent } : {}),
    ...(nextLocations ? { locations: nextLocations } : {}),
  };
}

function handleKiroNotification(
  _method: string,
  params: unknown,
): AcpDialectNotificationResult | undefined {
  const record = readObjectRecord(params);
  const update = readObjectRecord(record?.update);
  const meta = readObjectRecord(update?._meta) ?? readObjectRecord(record?._meta);
  const kiro = readObjectRecord(meta?.kiro);
  if (!kiro || kiro.contextUsage === undefined || kiro.contextUsage === null) {
    return undefined;
  }

  const contextUsage = kiro.contextUsage;
  if (typeof contextUsage === 'number' && Number.isFinite(contextUsage) && contextUsage >= 0) {
    const percentage = Math.min(100, contextUsage);
    const total = typeof kiro.contextWindow === 'number' && kiro.contextWindow > 0
      ? Math.floor(kiro.contextWindow)
      : 100;
    const used = Math.round((percentage / 100) * total);
    return {
      usage: {
        used,
        total,
        contextUsageAvailable: true,
      },
    };
  }

  const usageRec = readObjectRecord(contextUsage);
  if (!usageRec) {
    return undefined;
  }

  const explicitUsed = typeof usageRec.used === 'number' && Number.isFinite(usageRec.used)
    ? Math.max(0, Math.floor(usageRec.used))
    : undefined;
  const explicitTotal = typeof usageRec.total === 'number' && usageRec.total > 0
    ? Math.floor(usageRec.total)
    : typeof usageRec.contextWindow === 'number' && usageRec.contextWindow > 0
      ? Math.floor(usageRec.contextWindow)
      : undefined;

  if (explicitUsed !== undefined) {
    return {
      usage: {
        used: explicitUsed,
        ...(explicitTotal !== undefined ? { total: explicitTotal } : {}),
        contextUsageAvailable: explicitTotal !== undefined,
      },
    };
  }

  const pct = typeof usageRec.percentage === 'number'
    ? usageRec.percentage
    : typeof usageRec.percent === 'number'
      ? usageRec.percent
      : undefined;
  if (pct !== undefined && Number.isFinite(pct) && pct >= 0) {
    const total = explicitTotal ?? 100;
    const used = Math.round((Math.min(100, pct) / 100) * total);
    return {
      usage: {
        used,
        total,
        contextUsageAvailable: true,
      },
    };
  }

  return undefined;
}

/**
 * Kiro CLI ACP v1 dialect (`shared-multi-cwd`, `file://` URI path normalization,
 * and `session_info_update._meta.kiro.contextUsage` extraction).
 */
export const KIRO_ACP_DIALECT: AcpDialect = {
  id: 'kiro',
  displayName: 'Kiro CLI',
  source: 'builtin',
  command: 'kiro-cli',
  buildArgs: () => ['acp', '--auth-method', 'cli'],
  poolPolicy: {
    cwdScope: 'shared-multi-cwd',
    idleTtlMs: 60_000,
    resolveAccountKey: ({ homeDir, env }) => env.KIRO_HOME?.trim() || path.join(homeDir, '.kiro'),
    getConfigFingerprintPaths: ({ homeDir, env }) => {
      const root = env.KIRO_HOME?.trim() || path.join(homeDir, '.kiro');
      return [path.join(root, 'settings.json'), path.join(root, 'mcp.json')];
    },
  },
  clientCapabilities: {
    meta: { kiro: { hooks: { enabled: true, v2: true } } },
  },
  capabilities: DEFAULT_ACP_CAPABILITIES,
  historyMode: 'codey-jsonl',
  normalizeToolUpdate: normalizeKiroToolUpdate,
  handleNotification: handleKiroNotification,
};

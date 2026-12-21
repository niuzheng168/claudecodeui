import {
  loadCustomAcpDialects,
  resolveCustomAcpAgentsConfigPath,
  type CustomAcpAgentsLoadOptions,
} from './acp-custom-agents.js';
import type { AcpDialect } from './acp-dialect.js';
import { COPILOT_ACP_DIALECT } from './copilot.js';
import { CURSOR_ACP_DIALECT } from './cursor.js';
import { GEMINI_ACP_DIALECT } from './gemini.js';
import { KIRO_ACP_DIALECT } from './kiro.js';
import { OPENCODE_ACP_DIALECT } from './opencode.js';

/** Built-in ACP v1 dialects shipped with Codey. */
export const BUILTIN_ACP_DIALECTS: readonly AcpDialect[] = [
  OPENCODE_ACP_DIALECT,
  CURSOR_ACP_DIALECT,
  GEMINI_ACP_DIALECT,
  COPILOT_ACP_DIALECT,
  KIRO_ACP_DIALECT,
];

export type AcpDialectReloadResult = {
  added: string[];
  updated: string[];
  removed: string[];
  warnings: string[];
  configPath: string;
  dialects: AcpDialect[];
};

export type AcpDialectSummary = {
  id: string;
  displayName: string;
  source: 'builtin' | 'custom';
  command: string;
  cwdScope: AcpDialect['poolPolicy']['cwdScope'];
  idleTtlMs: number;
  historyMode: AcpDialect['historyMode'];
  hasLegacyFallback: boolean;
};

/**
 * Central registry holding built-in ACP dialects and hot-reloadable user
 * custom ACP dialects loaded from `~/.codey/acp-agents.json`.
 */
export class AcpDialectRegistry {
  private readonly builtins = new Map<string, AcpDialect>();
  private readonly custom = new Map<string, AcpDialect>();
  private readonly customFingerprints = new Map<string, string>();
  private lastWarnings: string[] = [];
  private lastConfigPath: string;

  constructor(
    builtins: readonly AcpDialect[] = BUILTIN_ACP_DIALECTS,
    options: { loadCustom?: boolean; loadOptions?: CustomAcpAgentsLoadOptions } = {},
  ) {
    for (const dialect of builtins) {
      this.builtins.set(dialect.id, dialect);
    }
    this.lastConfigPath = resolveCustomAcpAgentsConfigPath(options.loadOptions);
    if (options.loadCustom !== false) {
      this.reloadCustom(options.loadOptions);
    }
  }

  list(): AcpDialect[] {
    return [...this.builtins.values(), ...this.custom.values()];
  }

  listBuiltin(): AcpDialect[] {
    return [...this.builtins.values()];
  }

  listCustom(): AcpDialect[] {
    return [...this.custom.values()];
  }

  listSummaries(): AcpDialectSummary[] {
    return this.list().map((dialect) => ({
      id: dialect.id,
      displayName: dialect.displayName,
      source: dialect.source,
      command: dialect.command,
      cwdScope: dialect.poolPolicy.cwdScope,
      idleTtlMs: dialect.poolPolicy.idleTtlMs ?? 60_000,
      historyMode: dialect.historyMode,
      hasLegacyFallback: Boolean(dialect.fallback),
    }));
  }

  get(id: string): AcpDialect | undefined {
    return this.builtins.get(id) ?? this.custom.get(id);
  }

  has(id: string): boolean {
    return this.builtins.has(id) || this.custom.has(id);
  }

  getConfigPath(): string {
    return this.lastConfigPath;
  }

  getLastWarnings(): string[] {
    return [...this.lastWarnings];
  }

  /** Programmatically registers a custom ACP dialect (used by tests/extensions). */
  registerCustom(dialect: AcpDialect, fingerprint = ''): void {
    if (this.builtins.has(dialect.id)) {
      throw new Error(`Cannot register custom ACP dialect "${dialect.id}": conflicts with built-in dialect.`);
    }
    this.custom.set(dialect.id, dialect);
    this.customFingerprints.set(dialect.id, fingerprint);
  }

  removeCustom(id: string): boolean {
    this.customFingerprints.delete(id);
    return this.custom.delete(id);
  }

  /**
   * Reloads `~/.codey/acp-agents.json` (or `CODEY_ACP_AGENTS_CONFIG`) and
   * returns the incremental diff so the provider registry and shared pool can
   * update providers and retire modified/removed pooled servers.
   */
  reloadCustom(options: CustomAcpAgentsLoadOptions = {}): AcpDialectReloadResult {
    const loaded = loadCustomAcpDialects(options);
    this.lastConfigPath = loaded.configPath;
    this.lastWarnings = [...loaded.warnings];

    const added: string[] = [];
    const updated: string[] = [];
    const removed: string[] = [];
    const nextIds = new Set<string>();

    for (const { dialect, fingerprint } of loaded.dialects) {
      if (this.builtins.has(dialect.id)) {
        this.lastWarnings.push(`Skipped custom dialect "${dialect.id}": conflicts with built-in dialect.`);
        continue;
      }
      nextIds.add(dialect.id);
      const previousFingerprint = this.customFingerprints.get(dialect.id);
      if (previousFingerprint === undefined) {
        added.push(dialect.id);
      } else if (previousFingerprint !== fingerprint) {
        updated.push(dialect.id);
      }
      this.custom.set(dialect.id, dialect);
      this.customFingerprints.set(dialect.id, fingerprint);
    }

    for (const existingId of [...this.custom.keys()]) {
      if (!nextIds.has(existingId)) {
        removed.push(existingId);
        this.custom.delete(existingId);
        this.customFingerprints.delete(existingId);
      }
    }

    for (const warning of this.lastWarnings) {
      console.warn(`[ACP] ${warning}`);
    }

    return {
      added,
      updated,
      removed,
      warnings: [...this.lastWarnings],
      configPath: this.lastConfigPath,
      dialects: this.list(),
    };
  }
}

/** Shared singleton ACP dialect registry populated with built-in and custom agents. */
export const acpDialectRegistry = new AcpDialectRegistry(BUILTIN_ACP_DIALECTS);

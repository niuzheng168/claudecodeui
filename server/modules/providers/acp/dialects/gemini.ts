import path from 'node:path';

import {
  DEFAULT_ACP_CAPABILITIES,
  type AcpDialect,
} from './acp-dialect.js';

const OAUTH_URL_PATTERN = /https:\/\/[^\s"'<>]+/i;

/**
 * Gemini CLI ACP v1 dialect (`per-cwd` shared pool, non-interactive OAuth URL
 * banner extraction, and Codey JSONL transcript persistence).
 */
export const GEMINI_ACP_DIALECT: AcpDialect = {
  id: 'gemini',
  displayName: 'Gemini CLI',
  source: 'builtin',
  command: 'gemini',
  minimumAcpVersion: '0.68.0',
  buildArgs: () => ['--acp', '--approval-mode', 'default'],
  env: { NO_BROWSER: 'true' },
  poolPolicy: {
    cwdScope: 'per-cwd',
    idleTtlMs: 60_000,
    resolveAccountKey: ({ homeDir, env }) => env.GEMINI_CLI_HOME?.trim() || homeDir,
    getConfigFingerprintPaths: ({ homeDir, env }) => {
      const root = path.join(env.GEMINI_CLI_HOME?.trim() || homeDir, '.gemini');
      return [path.join(root, 'settings.json'), path.join(root, 'oauth_creds.json')];
    },
  },
  capabilities: DEFAULT_ACP_CAPABILITIES,
  historyMode: 'codey-jsonl',
  classifyError: (err) => {
    if (err.code === 401 || err.code === -32000 || /unauthori[sz]ed|authentication|not logged in/i.test(err.message)) {
      return { kind: 'auth_required', message: err.message };
    }
    if (err.code === 429 || /rate[\s_-]*limit|too many requests|resource_exhausted/i.test(err.message)) {
      return { kind: 'rate_limit', message: err.message };
    }
    return undefined;
  },
  parseBannerLine: (line) => {
    const match = OAUTH_URL_PATTERN.exec(line);
    if (!match) {
      return undefined;
    }
    const url = match[0].replace(/[).,;]+$/, '');
    if (/accounts\.google\.com|oauth|auth|login/i.test(line)) {
      return { authUrl: url };
    }
    return { diagnostic: line.trim() };
  },
};

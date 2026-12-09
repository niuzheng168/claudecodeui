import assert from 'node:assert/strict';
import test from 'node:test';

import {
  isServerInternalEnvKey,
  stripServerInternalEnv,
} from '@/shared/index.js';

test('isServerInternalEnvKey identifies CloudCLI and Codey server-only env vars case-insensitively', () => {
  for (const key of [
    'DATABASE_PATH',
    'database_path',
    'SERVER_PORT',
    'JWT_SECRET',
    'CODEY_MANAGED',
    'CODEY_MACHINE_UPDATE_MODULE',
    'CODEY_NODE_VERSION',
    'CLAUDE_CLI_PATH',
    'CODEY_CODEX_EXECUTABLE',
    'CODEY_CODEX_DAEMON_SOCKET',
    'CODEY_CODEX_RUNTIME_TRANSPORT',
    'CODEY_PORTAL_SSO',
    'CODEY_PORTAL_SSO_KEY',
    'Codey_Portal_Sso_Key',
    'CODEY_PORTAL_TLS_CERT',
    'CODEY_PORTAL_TLS_KEY',
    'CODEY_PORTAL_NODE_ID',
    'CODEY_PORTAL_PRINCIPAL_ID',
    'CODEY_PORTAL_USERNAME',
    'CODEY_PORTAL_CLIENT_MODULE',
    'CODEY_PORTAL_FUTURE_SECRET',
    'COPILOT_API_CODEY_ALLOWED_ORIGIN',
    'COPILOT_API_CODEY_HTTPS_HOST',
    'COPILOT_API_CODEY_HTTPS_PORT',
    'COPILOT_API_CODEY_NODE_ID',
    'COPILOT_API_CODEY_SIGNING_KEY_FILE',
    'COPILOT_API_CODEY_TLS_CERT',
    'COPILOT_API_CODEY_TLS_KEY',
    'copilot_api_codey_tls_key',
  ]) {
    assert.equal(isServerInternalEnvKey(key), true, `${key} should be stripped`);
  }
});

test('stripServerInternalEnv removes server-only vars without mutating input or dropping runtime vars', () => {
  const input: NodeJS.ProcessEnv = {
    PATH: '/usr/bin',
    HOME: '/home/user',
    DATABASE_PATH: '/home/user/.local/share/codey-data/cloudcli/auth.db',
    database_path: '/lowercase/windows/auth.db',
    SERVER_PORT: '18443',
    JWT_SECRET: 'server-jwt-secret',
    CODEY_MANAGED: 'true',
    CODEY_PORTAL_SSO: 'true',
    CODEY_PORTAL_SSO_KEY: 'portal-secret',
    CODEY_PORTAL_CLIENT_MODULE: '/opt/codey/lib/session-messages.mjs',
    CODEY_MACHINE_UPDATE_MODULE: '/opt/codey/lib/remote-update.mjs',
    CODEY_NODE_VERSION: '0.4.10',
    CLAUDE_CLI_PATH: '/usr/local/bin/claude',
    CODEY_CODEX_EXECUTABLE: '/usr/local/bin/codex',
    CODEY_CODEX_DAEMON_SOCKET: '/tmp/codex.sock',
    CODEY_CODEX_RUNTIME_TRANSPORT: 'stdio',
    COPILOT_API_CODEY_SIGNING_KEY_FILE: '/etc/codey/signing.key',
    // Legitimate runtime/user variables must stay intact:
    CODEY_MODEL_API_KEY: 'proxy-key',
    CODEY_MODEL_BASE_URL: 'http://127.0.0.1:4141',
    CODEX_HOME: '/home/user/.codex',
    CODEY_SESSION_ID: 'session-123',
    CODEY_MEMORY_LAUNCH_ID: 'launch-456',
    CODEY_ANTIGRAVITY_SESSION_ID: 'ag-789',
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:4141',
    NODE_USE_SYSTEM_CA: '1',
  };
  const snapshot = { ...input };

  const cleaned = stripServerInternalEnv(input);

  assert.deepEqual(input, snapshot, 'input environment must not be mutated');
  assert.equal('DATABASE_PATH' in cleaned, false);
  assert.equal('database_path' in cleaned, false);
  assert.equal('SERVER_PORT' in cleaned, false);
  assert.equal('JWT_SECRET' in cleaned, false);
  assert.equal('CODEY_MANAGED' in cleaned, false);
  assert.equal('CODEY_PORTAL_SSO' in cleaned, false);
  assert.equal('CODEY_PORTAL_SSO_KEY' in cleaned, false);
  assert.equal('CODEY_PORTAL_CLIENT_MODULE' in cleaned, false);
  assert.equal('CODEY_MACHINE_UPDATE_MODULE' in cleaned, false);
  assert.equal('CODEY_NODE_VERSION' in cleaned, false);
  assert.equal('CLAUDE_CLI_PATH' in cleaned, false);
  assert.equal('CODEY_CODEX_EXECUTABLE' in cleaned, false);
  assert.equal('CODEY_CODEX_DAEMON_SOCKET' in cleaned, false);
  assert.equal('CODEY_CODEX_RUNTIME_TRANSPORT' in cleaned, false);
  assert.equal('COPILOT_API_CODEY_SIGNING_KEY_FILE' in cleaned, false);

  assert.equal(cleaned.PATH, '/usr/bin');
  assert.equal(cleaned.HOME, '/home/user');
  assert.equal(cleaned.CODEY_MODEL_API_KEY, 'proxy-key');
  assert.equal(cleaned.CODEY_MODEL_BASE_URL, 'http://127.0.0.1:4141');
  assert.equal(cleaned.CODEX_HOME, '/home/user/.codex');
  assert.equal(cleaned.CODEY_SESSION_ID, 'session-123');
  assert.equal(cleaned.CODEY_MEMORY_LAUNCH_ID, 'launch-456');
  assert.equal(cleaned.CODEY_ANTIGRAVITY_SESSION_ID, 'ag-789');
  assert.equal(cleaned.ANTHROPIC_BASE_URL, 'http://127.0.0.1:4141');
  assert.equal(cleaned.NODE_USE_SYSTEM_CA, '1');
});

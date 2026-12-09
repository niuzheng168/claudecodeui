import assert from 'node:assert/strict';
import test from 'node:test';

import { buildClaudeSdkEnv } from '@/modules/providers/list/claude/claude-runtime.provider.js';

// Claude Code turns the Artifact tools off for SDK-driven sessions unless
// CLAUDE_CODE_ARTIFACT is set, so a UI session would lose them mid-conversation.
test('SDK sessions opt into the Artifact tools by default', () => {
  assert.equal(buildClaudeSdkEnv({}).CLAUDE_CODE_ARTIFACT, '1');
});

test('a host CLAUDE_CODE_ARTIFACT value wins over the default', () => {
  assert.equal(buildClaudeSdkEnv({ CLAUDE_CODE_ARTIFACT: '0' }).CLAUDE_CODE_ARTIFACT, '0');
});

test('SDK sessions are labeled claudecodeui, and a host value wins', () => {
  assert.equal(buildClaudeSdkEnv({}).CLAUDE_CODE_ENTRYPOINT, 'claudecodeui');
  assert.equal(buildClaudeSdkEnv({ CLAUDE_CODE_ENTRYPOINT: 'x' }).CLAUDE_CODE_ENTRYPOINT, 'x');
});

test('host env vars are still forwarded', () => {
  assert.equal(buildClaudeSdkEnv({ ANTHROPIC_BASE_URL: 'http://proxy' }).ANTHROPIC_BASE_URL, 'http://proxy');
});

test('server-internal env vars are stripped before spawning Claude SDK children', () => {
  const env = buildClaudeSdkEnv({
    PATH: '/usr/bin',
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:4141',
    CODEY_MODEL_API_KEY: 'model-key',
    DATABASE_PATH: '/prod/auth.db',
    database_path: '/prod/lower.db',
    SERVER_PORT: '18443',
    JWT_SECRET: 'jwt-secret',
    CODEY_PORTAL_SSO_KEY: 'sso-secret',
    CODEY_PORTAL_CLIENT_MODULE: '/opt/codey/session-messages.mjs',
    CODEY_MACHINE_UPDATE_MODULE: '/opt/codey/remote-update.mjs',
    CLAUDE_CLI_PATH: '/usr/local/bin/claude',
    CODEY_CODEX_EXECUTABLE: '/usr/local/bin/codex',
    COPILOT_API_CODEY_SIGNING_KEY_FILE: '/etc/codey/signing.key',
  });

  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:4141');
  assert.equal(env.CODEY_MODEL_API_KEY, 'model-key');
  assert.equal('DATABASE_PATH' in env, false);
  assert.equal('database_path' in env, false);
  assert.equal('SERVER_PORT' in env, false);
  assert.equal('JWT_SECRET' in env, false);
  assert.equal('CODEY_PORTAL_SSO_KEY' in env, false);
  assert.equal('CODEY_PORTAL_CLIENT_MODULE' in env, false);
  assert.equal('CODEY_MACHINE_UPDATE_MODULE' in env, false);
  assert.equal('CLAUDE_CLI_PATH' in env, false);
  assert.equal('CODEY_CODEX_EXECUTABLE' in env, false);
  assert.equal('COPILOT_API_CODEY_SIGNING_KEY_FILE' in env, false);
});

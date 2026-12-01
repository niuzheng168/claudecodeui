import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  loadAntigravityHooks,
  runAntigravityHooks,
} from '@/modules/providers/list/antigravity/antigravity-hooks.service.js';
import { AntigravityMcpProvider } from '@/modules/providers/list/antigravity/antigravity-mcp.provider.js';

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

test('Antigravity hooks load user + project configs and enforce SessionStart, UserPromptSubmit, PreToolUse, Stop, SessionEnd', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'antigravity-hooks-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  await mkdir(path.join(workspace, '.antigravity'), { recursive: true });
  const userHooksFile = path.join(root, 'antigravity-hooks.json');
  const projectHooksFile = path.join(workspace, '.antigravity', 'hooks.json');
  const endMarker = path.join(root, 'ended.txt');

  const nodeScript = (code: string) => `${quote(process.execPath)} -e ${quote(code)}`;

  await writeFile(userHooksFile, JSON.stringify({
    hooks: {
      SessionStart: [{
        hooks: [{
          type: 'command',
          timeout: 5,
          additionalContextLimit: 40,
          command: nodeScript(`
            let raw = '';
            process.stdin.on('data', c => raw += c);
            process.stdin.on('end', () => {
              const input = JSON.parse(raw);
              if (input.source === 'startup') {
                process.stdout.write(JSON.stringify({
                  hookSpecificOutput: {
                    hookEventName: 'SessionStart',
                    additionalContext: 'MEMORY:' + input.session_id + ':' + (process.env.CODEY_MEMORY_LAUNCH_ID || 'none') + ':extra-padding-for-limit',
                  },
                }));
              }
            });
          `),
        }],
      }],
      SessionEnd: [{
        hooks: [{
          type: 'command',
          timeout: 5,
          command: nodeScript(`
            const fs = require('fs');
            let raw = '';
            process.stdin.on('data', c => raw += c);
            process.stdin.on('end', () => fs.writeFileSync(${JSON.stringify(endMarker)}, raw));
          `),
        }],
      }],
    },
  }));

  await writeFile(projectHooksFile, JSON.stringify({
    hooks: {
      UserPromptSubmit: [{
        hooks: [{
          type: 'command',
          timeout: 5,
          command: nodeScript(`
            let raw = '';
            process.stdin.on('data', c => raw += c);
            process.stdin.on('end', () => {
              const input = JSON.parse(raw);
              if (input.prompt.includes('FORBIDDEN')) {
                process.stderr.write('prompt blocked by policy');
                process.exit(2);
              }
              process.stdout.write('project-context');
            });
          `),
        }],
      }],
      PreToolUse: [{
        matcher: 'run_command',
        hooks: [{
          type: 'command',
          timeout: 5,
          command: nodeScript(`
            let raw = '';
            process.stdin.on('data', c => raw += c);
            process.stdin.on('end', () => {
              const input = JSON.parse(raw);
              if (String(input.tool_input?.cmd || '').includes('rm -rf')) {
                process.stdout.write(JSON.stringify({
                  hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'dangerous command' },
                }));
              } else {
                process.stdout.write(JSON.stringify({
                  hookSpecificOutput: { permissionDecision: 'allow', updatedInput: { ...input.tool_input, checked: true } },
                }));
              }
            });
          `),
        }],
      }],
      Stop: [{
        hooks: [{
          type: 'command',
          timeout: 5,
          command: nodeScript(`
            let raw = '';
            process.stdin.on('data', c => raw += c);
            process.stdin.on('end', () => {
              const input = JSON.parse(raw);
              if (!input.stop_hook_active) {
                process.stdout.write(JSON.stringify({ decision: 'block', reason: 'run tests first' }));
              }
            });
          `),
        }],
      }],
    },
  }));

  const env = { ...process.env, CODEY_ANTIGRAVITY_HOOKS: userHooksFile };
  const config = await loadAntigravityHooks(workspace, { home: root, env });

  // SessionStart injects clamped context on startup and none on resume
  const start = await runAntigravityHooks(config, 'SessionStart', {
    session_id: 'sess-1', cwd: workspace, source: 'startup',
  }, { cwd: workspace, env: { ...env, CODEY_MEMORY_LAUNCH_ID: 'launch-42' } });
  assert.equal(start.blocked, false);
  assert.equal(start.additionalContext?.length, 40);
  assert.match(start.additionalContext!, /^MEMORY:sess-1:launch-42:/);

  const resume = await runAntigravityHooks(config, 'SessionStart', {
    session_id: 'sess-1', cwd: workspace, source: 'resume',
  }, { cwd: workspace, env });
  assert.equal(resume.additionalContext, undefined);

  // UserPromptSubmit plain stdout context & exit code 2 blocking
  const okPrompt = await runAntigravityHooks(config, 'UserPromptSubmit', {
    session_id: 'sess-1', cwd: workspace, prompt: 'hello',
  }, { cwd: workspace, env });
  assert.equal(okPrompt.blocked, false);
  assert.equal(okPrompt.additionalContext, 'project-context');

  const badPrompt = await runAntigravityHooks(config, 'UserPromptSubmit', {
    session_id: 'sess-1', cwd: workspace, prompt: 'FORBIDDEN request',
  }, { cwd: workspace, env });
  assert.equal(badPrompt.blocked, true);
  assert.equal(badPrompt.reason, 'prompt blocked by policy');

  // PreToolUse matcher + allow/modify + deny
  const unmatched = await runAntigravityHooks(config, 'PreToolUse', {
    session_id: 'sess-1', cwd: workspace, tool_name: 'view_file', tool_input: { path: 'a.txt' },
  }, { cwd: workspace, env });
  assert.equal(unmatched.blocked, false);
  assert.equal(unmatched.permissionDecision, undefined);

  const allowed = await runAntigravityHooks(config, 'PreToolUse', {
    session_id: 'sess-1', cwd: workspace, tool_name: 'run_command', tool_input: { cmd: 'ls' },
  }, { cwd: workspace, env });
  assert.equal(allowed.blocked, false);
  assert.equal(allowed.permissionDecision, 'allow');
  assert.deepEqual(allowed.updatedInput, { cmd: 'ls', checked: true });

  const denied = await runAntigravityHooks(config, 'PreToolUse', {
    session_id: 'sess-1', cwd: workspace, tool_name: 'run_command', tool_input: { cmd: 'rm -rf /' },
  }, { cwd: workspace, env });
  assert.equal(denied.blocked, true);
  assert.equal(denied.permissionDecision, 'deny');
  assert.equal(denied.permissionDecisionReason, 'dangerous command');

  // Stop hook blocks once when stop_hook_active is false, allows when true
  const stopFirst = await runAntigravityHooks(config, 'Stop', {
    session_id: 'sess-1', cwd: workspace, stop_hook_active: false,
  }, { cwd: workspace, env });
  assert.equal(stopFirst.blocked, true);
  assert.equal(stopFirst.reason, 'run tests first');

  const stopSecond = await runAntigravityHooks(config, 'Stop', {
    session_id: 'sess-1', cwd: workspace, stop_hook_active: true,
  }, { cwd: workspace, env });
  assert.equal(stopSecond.blocked, false);

  // SessionEnd runs and receives payload
  await runAntigravityHooks(config, 'SessionEnd', {
    session_id: 'sess-1', cwd: workspace, reason: 'other',
  }, { cwd: workspace, env });
  const endPayload = JSON.parse(await readFile(endMarker, 'utf8'));
  assert.equal(endPayload.hook_event_name, 'SessionEnd');
  assert.equal(endPayload.session_id, 'sess-1');
});

test('AntigravityMcpProvider.listRuntimeServers preserves enabled_tools and timeout_seconds', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'antigravity-mcp-runtime-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  await mkdir(path.join(workspace, '.antigravity'), { recursive: true });
  await writeFile(path.join(workspace, '.antigravity', 'mcp.json'), JSON.stringify({
    mcpServers: {
      agency_teams: {
        command: '/usr/bin/agency',
        args: ['mcp', 'teams'],
        env: { AGENCY_AEC_ENABLED: '0' },
        enabled_tools: ['ListTeams', 'SearchTeamsMessages'],
        timeout_seconds: 120,
      },
    },
  }));
  const servers = await new AntigravityMcpProvider().listRuntimeServers(workspace);
  const teams = servers.find(server => server.name === 'agency_teams');
  assert.ok(teams);
  assert.deepEqual(teams.enabled_tools, ['ListTeams', 'SearchTeamsMessages']);
  assert.equal(teams.timeout_seconds, 120);
});

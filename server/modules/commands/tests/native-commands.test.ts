import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import type { AddressInfo } from 'node:net';

import express from 'express';

import { AppError } from '@/shared/index.js';
import type { AnyRecord } from '@/shared/index.js';

import { createCommandsRouter } from '../commands.routes.js';
import { createNativeCommandsRouter } from '../native-commands.routes.js';

test('goal controls validate input and retain native failures without accepting arbitrary RPC methods', async () => {
  const calls: unknown[] = [];
  const app = express().use(express.json()).use(createNativeCommandsRouter(async (id, text) => {
    calls.push([id, text]);
    if (text === 'pause') throw new AppError('Owner unavailable', { code: 'CODEX_DAEMON_REQUIRED', statusCode: 409 });
    return { goal: null, message: 'No goal' };
  }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const post = (body: unknown) => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/goal`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    for (const body of [{}, { arguments: [] }, { arguments: '', sessionId: {} }, { arguments: 'x'.repeat(20001) }]) {
      assert.equal((await post(body)).status, 400);
    }
    assert.equal(calls.length, 0);
    assert.equal((await post({ arguments: '', sessionId: null })).status, 200);
    const failure = await post({ arguments: 'pause', sessionId: 'app' });
    assert.equal(failure.status, 409);
    assert.equal((await failure.json() as AnyRecord).code, 'CODEX_DAEMON_REQUIRED');
    assert.deepEqual(calls, [[null, ''], ['app', 'pause']]);
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});

test('command catalog is harness-scoped across shared and provider-native commands', async () => {
  const missing = async () => { throw Object.assign(new Error('fixture'), { code: 'ENOENT' }); };
  const existingFiles = new Set(['/workspace/AGENTS.md', '/workspace/GEMINI.md']);
  const router = createCommandsRouter({
    fileSystem: {
      access: async (target: string) => {
        if (!existingFiles.has(target)) {
          throw Object.assign(new Error('fixture'), { code: 'ENOENT' });
        }
      },
    } as never,
    homeDirectory: () => '/fixture',
    appRoot: '/fixture',
    models: {} as never,
    runtime: { uptime: () => 0, memoryUsage: () => ({} as NodeJS.MemoryUsage), version: 'test', platform: 'linux', pid: 1 },
  });
  const server = express().use(express.json()).use(router).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const post = async (route: string, body: unknown) => {
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${route}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      assert.equal(response.status, 200);
      return response.json() as Promise<AnyRecord>;
    };
    const namesOf = (result: AnyRecord) => result.builtIn.map((entry: { name: string }) => entry.name);

    const codex = await post('/list', { provider: 'codex' });
    const claude = await post('/list', { provider: 'claude' });
    const antigravity = await post('/list', { provider: 'antigravity' });
    const cursor = await post('/list', { provider: 'cursor' });
    const opencode = await post('/list', { provider: 'opencode' });
    const copilot = await post('/list', { provider: 'copilot' });

    // Harness-specific native commands
    assert.equal(namesOf(codex).includes('/goal'), true);
    assert.equal(namesOf(codex).includes('/review'), true);
    assert.equal(namesOf(codex).includes('/compact'), true);
    assert.equal(namesOf(codex).includes('/plan'), true);
    for (const [provider, result] of [['claude', claude], ['antigravity', antigravity], ['cursor', cursor], ['opencode', opencode]] as const) {
      assert.equal(namesOf(result).includes('/goal'), false, `${provider} should not list /goal`);
      assert.equal(namesOf(result).includes('/review'), false, `${provider} should not list static /review`);
    }
    assert.equal(namesOf(copilot).includes('/goal'), false);

    assert.equal(namesOf(antigravity).includes('/compact'), true);
    assert.equal(namesOf(antigravity).includes('/plan'), true);
    assert.equal(namesOf(antigravity).includes('/swarm'), true);
    assert.deepEqual(
      antigravity.builtIn.find((entry: AnyRecord) => entry.name === '/compact').metadata,
      { type: 'native', provider: 'antigravity' },
    );
    assert.deepEqual(
      antigravity.builtIn.find((entry: AnyRecord) => entry.name === '/swarm').metadata,
      { type: 'native', provider: 'antigravity', completeOnly: true },
    );
    for (const [provider, result] of [['codex', codex], ['claude', claude], ['cursor', cursor], ['opencode', opencode], ['copilot', copilot]] as const) {
      assert.equal(namesOf(result).includes('/swarm'), false, `${provider} should not list /swarm`);
    }

    // Copilot's own commands; the ones that only take a prompt are completed for the user to write it.
    const copilotNative = copilot.builtIn.filter((entry: AnyRecord) => entry.metadata.type === 'native');
    assert.deepEqual(copilotNative.map((entry: AnyRecord) => entry.name), [
      '/plan', '/compact', '/autopilot', '/fleet', '/research', '/review', '/security-review', '/every', '/after', '/init', '/context',
    ]);
    assert.equal(copilotNative.every((entry: AnyRecord) => entry.metadata.provider === 'copilot' && entry.description), true);
    assert.deepEqual(
      copilotNative.filter((entry: AnyRecord) => entry.metadata.completeOnly).map((entry: AnyRecord) => entry.name),
      ['/autopilot', '/fleet', '/research', '/every', '/after'],
    );
    assert.equal(new Set(namesOf(copilot)).size, namesOf(copilot).length, 'no Copilot command is listed twice');
    for (const [provider, result] of [['codex', codex], ['claude', claude], ['antigravity', antigravity], ['cursor', cursor], ['opencode', opencode]] as const) {
      assert.equal(namesOf(result).includes('/autopilot'), false, `${provider} should not list /autopilot`);
    }

    // Capability-gated shared built-ins
    assert.equal(namesOf(claude).includes('/clear'), true);
    assert.equal(namesOf(codex).includes('/clear'), false);
    assert.equal(namesOf(antigravity).includes('/clear'), false);
    assert.equal(namesOf(copilot).includes('/clear'), true);

    assert.equal(namesOf(codex).includes('/cost'), true);
    assert.equal(namesOf(cursor).includes('/cost'), false);
    assert.equal(namesOf(copilot).includes('/cost'), true);

    assert.equal(namesOf(claude).includes('/fork'), true);
    assert.equal(namesOf(codex).includes('/fork'), true);
    assert.equal(namesOf(antigravity).includes('/fork'), true);
    assert.equal(namesOf(cursor).includes('/fork'), false);
    assert.equal(namesOf(copilot).includes('/fork'), true);

    assert.equal(namesOf(claude).includes('/btw'), true);
    assert.equal(namesOf(codex).includes('/btw'), true);
    assert.equal(namesOf(opencode).includes('/btw'), true);
    assert.equal(namesOf(antigravity).includes('/btw'), false);
    assert.equal(namesOf(copilot).includes('/btw'), true);

    // /plan is shared across every harness with plan permission mode
    for (const [provider, result] of [['codex', codex], ['claude', claude], ['antigravity', antigravity], ['cursor', cursor], ['opencode', opencode], ['copilot', copilot]] as const) {
      const plan = result.builtIn.find((entry: AnyRecord) => entry.name === '/plan');
      assert.ok(plan, `${provider} should list /plan`);
      assert.deepEqual(plan.metadata, { type: 'native', provider });
    }

    // Provider-specific /memory file resolution
    const claudeMemory = await post('/execute', { commandName: '/memory', context: { provider: 'claude', projectPath: '/workspace' } });
    assert.equal(claudeMemory.data.file, 'CLAUDE.md');
    assert.equal(claudeMemory.data.exists, false);

    const codexMemory = await post('/execute', { commandName: '/memory', context: { provider: 'codex', projectPath: '/workspace' } });
    assert.equal(codexMemory.data.file, 'AGENTS.md');
    assert.equal(codexMemory.data.exists, true);

    const copilotMemory = await post('/execute', { commandName: '/memory', context: { provider: 'copilot', projectPath: '/workspace' } });
    assert.equal(copilotMemory.data.file, 'AGENTS.md');
    assert.equal(copilotMemory.data.exists, true);
    // A repository set up for Copilot alone keeps its instructions here.
    existingFiles.add('/copilot-only/.github/copilot-instructions.md');
    const copilotOnly = await post('/execute', { commandName: '/memory', context: { provider: 'copilot', projectPath: '/copilot-only' } });
    assert.equal(copilotOnly.data.file, '.github/copilot-instructions.md');
    assert.equal(copilotOnly.data.exists, true);

    // /fork built-in action
    const fork = await post('/execute', { commandName: '/fork', rawArgs: 'Experiment branch', context: { provider: 'codex' } });
    assert.equal(fork.action, 'fork');
    assert.equal(fork.data.title, 'Experiment branch');

    const help = await post('/execute', { commandName: '/help', context: { provider: 'codex' } });
    assert.match(help.data.content, /^# Codex Commands/);
    assert.match(help.data.content, /\/goal/);
    assert.match(help.data.content, /\/plan/);
    assert.match(help.data.content, /\/compact/);
    assert.match(help.data.content, /\/review/);

    const agHelp = await post('/execute', { commandName: '/help', context: { provider: 'antigravity' } });
    assert.match(agHelp.data.content, /^# Google Antigravity Commands/);
    assert.match(agHelp.data.content, /\/swarm/);

    const copilotHelp = await post('/execute', { commandName: '/help', context: { provider: 'copilot' } });
    assert.match(copilotHelp.data.content, /^# GitHub Copilot Commands/);
    assert.match(copilotHelp.data.content, /\/autopilot/);
    assert.match(copilotHelp.data.content, /\/security-review/);
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});

test('swarm status route validates sessionId and optional memberName', async () => {
  const calls: unknown[] = [];
  const app = express().use(express.json()).use(createNativeCommandsRouter(
    async () => ({ goal: null, message: 'No goal' }),
    async (sessionId, memberName) => {
      calls.push([sessionId, memberName]);
      return {
        swarm: sessionId ? { title: 'Demo', source: 'sdk', boardHead: 2, channels: ['main'], members: [], posts: [], overview: null } : null,
        memberMessages: memberName ? [{ stepIndex: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'hi' }] : undefined,
      };
    },
  ));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const post = (body: unknown) => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/swarm`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    for (const body of [{ sessionId: {} }, { sessionId: 's1', memberName: 42 }, { sessionId: 's1', memberName: 'x'.repeat(200) }]) {
      assert.equal((await post(body)).status, 400);
    }
    assert.equal(calls.length, 0);
    const ok = await post({ sessionId: 'app-1', memberName: 'auditor' });
    assert.equal(ok.status, 200);
    const payload = await ok.json() as AnyRecord;
    assert.equal(payload.swarm.title, 'Demo');
    assert.equal(payload.memberMessages[0].content, 'hi');
    assert.deepEqual(calls, [['app-1', 'auditor']]);
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});

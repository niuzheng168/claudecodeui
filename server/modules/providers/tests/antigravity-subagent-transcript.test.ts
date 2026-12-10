import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { AntigravitySessionsProvider } from '@/modules/providers/list/antigravity/antigravity-sessions.provider.js';

async function withIsolatedRuntime(run: (dirs: { antigravityHome: string; desktopHome: string }) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ag-viewer-'));
  const antigravityHome = path.join(root, 'ag-home');
  const desktopHome = path.join(root, 'ag-desktop');
  await mkdir(antigravityHome, { recursive: true });
  await mkdir(desktopHome, { recursive: true });
  const previous = {
    DATABASE_PATH: process.env.DATABASE_PATH,
    CODEY_ANTIGRAVITY_HOME: process.env.CODEY_ANTIGRAVITY_HOME,
    CODEY_ANTIGRAVITY_DESKTOP_HOME: process.env.CODEY_ANTIGRAVITY_DESKTOP_HOME,
  };
  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  process.env.CODEY_ANTIGRAVITY_HOME = antigravityHome;
  process.env.CODEY_ANTIGRAVITY_DESKTOP_HOME = desktopHome;
  await initializeDatabase();
  try {
    await run({ antigravityHome, desktopHome });
  } finally {
    closeConnection();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
}

const NATIVE_ID = '22222222-2222-4222-8222-222222222222';
const AUDITOR = '5f54e846f8796384ff0d5797a37bfa6d';
const ANALYST = '477b01c02d2c71bf2a60dc718adff561';
const NESTED = '0123456789abcdef0123456789abcdef';

async function writeTrajectory(brainRoot: string, conversationId: string, rows: Array<Record<string, unknown>>): Promise<void> {
  const logs = path.join(brainRoot, conversationId, '.system_generated', 'logs');
  await mkdir(logs, { recursive: true });
  // Steps land when they finish, so the file is not in step order.
  await writeFile(path.join(logs, 'transcript_full.jsonl'), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
}

const message = (sender: string, content: string) =>
  `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-03T07:40:42Z sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=${content}\n</SYSTEM_MESSAGE>`;

const PROMPTS = ['Audit all files in public/ and their references.', 'Compare the old UI with Workbench feature by feature.'];

test('an Antigravity invoke_subagent call is a card listing the agents it started, each readable whole', { concurrency: false }, async () => {
  await withIsolatedRuntime(async ({ antigravityHome }) => {
    const sessionDir = path.join(antigravityHome, 'sessions', NATIVE_ID);
    const brainRoot = path.join(sessionDir, 'sdk', 'app', 'brain');
    await mkdir(sessionDir, { recursive: true });
    await writeFile(path.join(sessionDir, 'metadata.json'), JSON.stringify({
      id: NATIVE_ID, projectPath: '/tmp/ag-viewer-project', title: 'Viewer', model: 'gemini-test', createdAt: '2026-12-03T07:40:00.000Z',
    }));
    const journal = [
      { id: 'u1', provider: 'antigravity', sessionId: NATIVE_ID, kind: 'text', role: 'user', content: 'Audit the UI', timestamp: '2026-12-03T07:40:00.000Z' },
      { id: 'call-1:call', provider: 'antigravity', sessionId: NATIVE_ID, kind: 'tool_use', toolId: 'call-1', toolName: 'invoke_subagent', toolInput: { Subagents: PROMPTS.map((Prompt) => ({ Model: 'inherit', Prompt })) }, timestamp: '2026-12-03T07:40:42.000Z' },
      { id: 'call-1:result', provider: 'antigravity', sessionId: NATIVE_ID, kind: 'tool_result', toolId: 'call-1', toolName: 'invoke_subagent', content: 'UI parity audit', isError: false, timestamp: '2026-12-03T07:40:42.100Z' },
    ];
    await writeFile(path.join(sessionDir, 'messages.jsonl'), `${journal.map((row) => JSON.stringify(row)).join('\n')}\n`);

    await writeTrajectory(brainRoot, NATIVE_ID, [
      { step_index: 6, source: 'MODEL', type: 'INVOKE_SUBAGENT', status: 'DONE', content: `Created the following subagents:\n{\n  "conversationId": "${AUDITOR}"\n}\n{\n  "conversationId": "${ANALYST}"\n}` },
      { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'invoke_subagent', args: { Subagents: PROMPTS.map((Prompt) => ({ Model: 'inherit', Prompt })) } }] },
      { step_index: 7, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: `You have 2 active subagent(s):\n[{"role":"Dependency Auditor","conversationId":"${AUDITOR}","state":"running"},{"role":"Parity Analyst","conversationId":"${ANALYST}","state":"running"}]` },
      { step_index: 8, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: message(ANALYST, '# Parity report\nAll features found.') },
    ]);
    // The analyst reported back; the auditor is still waiting on its tools.
    await writeTrajectory(brainRoot, ANALYST, [
      { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-12-03T07:40:42Z', content: message(NATIVE_ID, PROMPTS[1]) },
      { step_index: 2, source: 'MODEL', type: 'VIEW_FILE', status: 'DONE', created_at: '2026-12-03T07:40:45Z', content: 'Created At: 2026-12-03T07:40:45Z\nCompleted At: 2026-12-03T07:40:45Z\n1: <!doctype html>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-03T07:40:43Z', thinking: 'Read the page first.', tool_calls: [{ name: 'view_file', args: { AbsolutePath: '/tmp/ag-viewer-project/public/index.html' } }] },
      { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-03T07:40:50Z', tool_calls: [{ name: 'invoke_subagent', args: { Subagents: [{ Prompt: 'Check deeper' }] } }] },
      { step_index: 4, source: 'MODEL', type: 'INVOKE_SUBAGENT', status: 'DONE', created_at: '2026-12-03T07:40:51Z', content: `Created the following subagents:\n{\n  "conversationId": "${NESTED}"\n}` },
      { step_index: 5, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-12-03T07:41:00Z', content: message(NATIVE_ID, 'Include settings.html too.') },
      { step_index: 6, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-03T07:42:00Z', content: 'Comparison complete and sent to the parent agent.' },
    ]);
    await writeTrajectory(brainRoot, AUDITOR, [
      { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: message(NATIVE_ID, PROMPTS[0]) },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'ls public' } }] },
    ]);
    await writeTrajectory(brainRoot, NESTED, [
      { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: message(ANALYST, 'Check deeper') },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Deeper is fine.' },
    ]);

    const now = new Date().toISOString();
    sessionsDb.createSession(NATIVE_ID, 'antigravity', '/tmp/ag-viewer-project', 'Viewer', now, now, path.join(sessionDir, 'messages.jsonl'));
    const provider = new AntigravitySessionsProvider();

    const history = await provider.fetchHistory(NATIVE_ID, { limit: null });
    const card = history.messages.find((entry) => entry.kind === 'tool_use' && entry.toolName === 'invoke_subagent');
    assert.ok(card?.subagent, 'invoke_subagent must become a subagent card');
    assert.equal(card.subagent.id, AUDITOR);
    assert.equal(card.subagent.description, 'UI parity audit');
    assert.equal(card.subagent.name, '2 agents');
    // The auditor's tools have not answered and its trajectory is fresh.
    assert.equal(card.subagent.status, 'running');
    assert.deepEqual(card.subagentTools?.map((entry) => [entry.agentId, (entry.toolInput as { description?: string }).description]), [
      [AUDITOR, 'Dependency Auditor'],
      [ANALYST, 'Parity Analyst'],
    ]);
    assert.equal(card.subagentTools?.[1].toolResult?.content, '# Parity report\nAll features found.');

    const analyst = await provider.readSubagentTranscript(NATIVE_ID, ANALYST, { offset: 0, limit: 500 });
    assert.ok(analyst);
    assert.equal(analyst.status, 'completed');
    assert.equal(analyst.prompt, PROMPTS[1]);
    assert.equal(analyst.description, 'Parity Analyst');
    assert.deepEqual(analyst.activity.map((entry) => `${entry.kind}:${entry.toolName ?? entry.content}`), [
      `user:${PROMPTS[1]}`,
      'thinking:Read the page first.',
      'tool:view_file',
      'tool:invoke_subagent',
      'user:Include settings.html too.',
      'text:Comparison complete and sent to the parent agent.',
    ]);
    // Paired by step order, with the result step's timestamps stripped.
    assert.equal(analyst.activity[2].toolResult?.content, '1: <!doctype html>');
    assert.equal(analyst.activity[3].agentId, NESTED);

    const nested = await provider.readSubagentTranscript(NATIVE_ID, NESTED, { offset: 0, limit: 500 });
    assert.equal(nested?.status, 'completed');
    assert.equal(nested?.prompt, 'Check deeper');

    assert.equal(await provider.readSubagentTranscript(NATIVE_ID, NATIVE_ID, { offset: 0, limit: 500 }), null);
    assert.equal(await provider.readSubagentTranscript(NATIVE_ID, 'ffffffffffffffffffffffffffffffff', { offset: 0, limit: 500 }), null);
  });
});

test('a Desktop invoke_subagent quotes its agents, and only agents traced back to the conversation are readable', { concurrency: false }, async () => {
  await withIsolatedRuntime(async ({ desktopHome }) => {
    const conversationId = '33333333-3333-4333-8333-333333333333';
    const otherId = '44444444-4444-4444-8444-444444444444';
    const childId = '55555555-5555-4555-8555-555555555555';
    const strangerChild = '66666666-6666-4666-8666-666666666666';
    const brainRoot = path.join(desktopHome, 'brain');
    await writeTrajectory(brainRoot, conversationId, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>Delegate it</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'invoke_subagent', args: { Subagents: [{ Prompt: 'Do the thing' }] } }] },
      { step_index: 2, source: 'MODEL', type: 'INVOKE_SUBAGENT', status: 'DONE', content: `Created At: 2026-12-03T07:40:42Z\nCreated the following subagents:\n{\n  "conversationId": "${childId}"\n}` },
    ]);
    await writeTrajectory(brainRoot, childId, [
      { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: message(conversationId, 'Do the thing') },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Done.' },
    ]);
    await writeTrajectory(brainRoot, strangerChild, [
      { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: message(otherId, 'Someone else\'s task') },
    ]);

    const now = new Date().toISOString();
    sessionsDb.createSession(conversationId, 'antigravity', '/tmp/ag-desktop-project', 'Desktop', now, now,
      path.join(brainRoot, conversationId, '.system_generated', 'logs', 'transcript_full.jsonl'));
    const provider = new AntigravitySessionsProvider();

    const history = await provider.fetchHistory(conversationId, { limit: null });
    const card = history.messages.find((entry) => entry.kind === 'tool_use' && entry.toolName === 'invoke_subagent');
    assert.equal(card?.subagent?.id, childId);
    assert.equal(card?.subagent?.description, 'Do the thing');

    const child = await provider.readSubagentTranscript(conversationId, childId, { offset: 0, limit: 500 });
    assert.equal(child?.status, 'completed');
    assert.deepEqual(child?.activity.map((entry) => entry.kind), ['user', 'text']);
    assert.equal(await provider.readSubagentTranscript(conversationId, strangerChild, { offset: 0, limit: 500 }), null);
  });
});

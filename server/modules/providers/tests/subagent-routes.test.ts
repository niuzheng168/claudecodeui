import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express, { type NextFunction, type Request, type Response } from 'express';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import providerRouter from '@/modules/providers/provider.routes.js';
import type { SubagentTranscript } from '@/shared/types.js';
import { AppError } from '@/shared/index.js';

const SESSION_ID = 'claude-route-viewer';
const AGENT_ID = 'a00000000000000aa';

async function withRouteServer(run: (baseUrl: string, root: string) => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const root = await mkdtemp(path.join(os.tmpdir(), 'subagent-routes-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  await initializeDatabase();

  const app = express().use(express.json()).use('/api/providers', providerRouter);
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof AppError) {
      res.status(error.statusCode).json({ success: false, error: { code: error.code, message: error.message } });
      return;
    }
    res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR' } });
  });
  const server = createServer(app).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, root);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    closeConnection();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabasePath;
    await rm(root, { recursive: true, force: true });
  }
}

async function writeSession(root: string, agentEntries: number): Promise<string> {
  const projectDir = path.join(root, 'projects', '-workspace');
  const subagentsDir = path.join(projectDir, SESSION_ID, 'subagents');
  await mkdir(subagentsDir, { recursive: true });
  const parentPath = path.join(projectDir, `${SESSION_ID}.jsonl`);
  await writeFile(parentPath, `${JSON.stringify({ type: 'user', uuid: 'u1', sessionId: SESSION_ID, timestamp: '2026-12-10T00:00:00.000Z', message: { role: 'user', content: 'go' } })}\n`);
  const rows = [
    { type: 'user', uuid: 'a0', sessionId: SESSION_ID, isSidechain: true, timestamp: '2026-12-10T00:00:01.000Z', message: { role: 'user', content: 'The task' } },
    ...Array.from({ length: agentEntries }, (_, index) => ({
      type: 'assistant', uuid: `a${index + 1}`, sessionId: SESSION_ID, isSidechain: true, timestamp: '2026-12-10T00:00:02.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: `step ${index}` }] },
    })),
  ];
  await writeFile(path.join(subagentsDir, `agent-${AGENT_ID}.jsonl`), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  await writeFile(path.join(subagentsDir, `agent-${AGENT_ID}.meta.json`), JSON.stringify({ agentType: 'Explore', finished: true }));
  return parentPath;
}

test('the subagent route pages a transcript and refuses ids and pages outside its shapes', async () => {
  await withRouteServer(async (baseUrl, root) => {
    const parentPath = await writeSession(root, 700);
    const now = new Date().toISOString();
    sessionsDb.createSession(SESSION_ID, 'claude', path.join(root, 'workspace'), 'Route session', now, now, parentPath);
    const url = (agentId: string, query = '') => `${baseUrl}/api/providers/sessions/${SESSION_ID}/subagents/${agentId}${query}`;

    const first = await fetch(url(AGENT_ID));
    assert.equal(first.status, 200);
    const firstPage = (await first.json() as { data: SubagentTranscript }).data;
    // 701 entries: the task and 700 steps, 500 to a page by default.
    assert.equal(firstPage.total, 701);
    assert.equal(firstPage.activity.length, 500);
    assert.equal(firstPage.nextOffset, 500);
    assert.equal(firstPage.status, 'completed');
    assert.equal(firstPage.prompt, 'The task');

    const second = (await (await fetch(url(AGENT_ID, '?offset=500&limit=500'))).json() as { data: SubagentTranscript }).data;
    assert.equal(second.activity.length, 201);
    assert.equal(second.nextOffset, null);
    assert.equal(second.activity.at(-1)?.content, 'step 699');

    const tail = (await (await fetch(url(AGENT_ID, '?tail=3'))).json() as { data: SubagentTranscript }).data;
    assert.deepEqual(tail.activity.map((entry) => entry.content), ['step 697', 'step 698', 'step 699']);

    const missing = await fetch(url('a11111111111111aa'));
    assert.equal(missing.status, 404);
    assert.equal((await missing.json() as { error: { code: string } }).error.code, 'SUBAGENT_NOT_FOUND');

    for (const [agentId, query, code] of [
      ['..%2Fagent', '', 'INVALID_SUBAGENT_ID'],
      ['-leading-dash', '', 'INVALID_SUBAGENT_ID'],
      [AGENT_ID, '?limit=5000', 'INVALID_QUERY_PARAMETER'],
      [AGENT_ID, '?offset=-1', 'INVALID_QUERY_PARAMETER'],
    ] as const) {
      const response = await fetch(url(agentId, query));
      assert.equal(response.status, 400, `${agentId}${query}`);
      assert.equal((await response.json() as { error: { code: string } }).error.code, code);
    }
  });
});

test('the background task output route answers only for a command the session launched', async () => {
  await withRouteServer(async (baseUrl, root) => {
    const parentPath = await writeSession(root, 1);
    const now = new Date().toISOString();
    sessionsDb.createSession(SESSION_ID, 'claude', path.join(root, 'workspace'), 'Route session', now, now, parentPath);
    const url = (taskId: string, query = '') => `${baseUrl}/api/providers/sessions/${SESSION_ID}/background-tasks/${taskId}/output${query}`;

    const missing = await fetch(url('bunknown1'));
    assert.equal(missing.status, 404);
    assert.equal((await missing.json() as { error: { code: string } }).error.code, 'BACKGROUND_TASK_OUTPUT_NOT_FOUND');

    for (const [taskId, query, code] of [
      ['..%2F..%2Fetc', '', 'INVALID_BACKGROUND_TASK_ID'],
      ['bunknown1', '?tailBytes=0', 'INVALID_QUERY_PARAMETER'],
      ['bunknown1', `?tailBytes=${2 * 1024 * 1024}`, 'INVALID_QUERY_PARAMETER'],
    ] as const) {
      const response = await fetch(url(taskId, query));
      assert.equal(response.status, 400, `${taskId}${query}`);
      assert.equal((await response.json() as { error: { code: string } }).error.code, code);
    }

    const unknownSession = await fetch(`${baseUrl}/api/providers/sessions/no-such-session/background-tasks/bunknown1/output`);
    assert.equal(unknownSession.status, 404);
  });
});

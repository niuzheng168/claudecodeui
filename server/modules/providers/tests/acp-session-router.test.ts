import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AcpSharedServerSessionRouter } from '@/modules/providers/acp/pool/acp-session-router.js';
import { AcpRpcError } from '@/modules/providers/acp/transport/acp-errors.js';

test('routes concurrent session/update notifications with zero cross-talk', () => {
  const router = new AcpSharedServerSessionRouter();
  const eventsA: unknown[] = [];
  const eventsB: unknown[] = [];

  router.register('sess-a', {
    onNotification: (_method, params) => eventsA.push(params),
    onRequest: () => ({ ok: 'a' }),
  });
  router.register('sess-b', {
    onNotification: (_method, params) => eventsB.push(params),
    onRequest: () => ({ ok: 'b' }),
  });

  router.routeNotification('session/update', { sessionId: 'sess-a', update: { n: 1 } });
  router.routeNotification('session/update', { sessionId: 'sess-b', update: { n: 2 } });
  router.routeNotification('session/update', { sessionId: 'sess-a', update: { n: 3 } });

  assert.deepEqual(
    eventsA.map((e) => (e as { update: { n: number } }).update.n),
    [1, 3],
  );
  assert.deepEqual(
    eventsB.map((e) => (e as { update: { n: number } }).update.n),
    [2],
  );
});

test('buffers early notifications during session/new and replays synchronously in FIFO order on register', () => {
  const router = new AcpSharedServerSessionRouter({
    maxEarlySessions: 2,
    maxEarlyEventsPerSession: 3,
  });

  const endCreate = router.beginSessionCreate();
  // Arrive before session/new response returns.
  router.routeNotification('session/update', { sessionId: 'early-1', update: { seq: 1 } });
  router.routeNotification('session/update', { sessionId: 'early-1', update: { seq: 2 } });
  router.routeNotification('session/update', { sessionId: 'early-1', update: { seq: 3 } });
  router.routeNotification('session/update', { sessionId: 'early-1', update: { seq: 4 } }); // evicts seq 1 (cap 3)

  // Fill session cap to verify FIFO session eviction too.
  router.routeNotification('session/update', { sessionId: 'early-2', update: { seq: 10 } });
  assert.equal(router.bufferedSessionCount, 2);

  const replayed: number[] = [];
  router.register('early-1', {
    onNotification: (_method, params) => {
      replayed.push((params as { update: { seq: number } }).update.seq);
    },
    onRequest: () => ({}),
  });
  endCreate();

  assert.deepEqual(replayed, [2, 3, 4]);
  assert.equal(router.bufferedSessionCount, 0);
});

test('cancels orphan permission/question requests for closed sessions instead of hanging', async () => {
  const router = new AcpSharedServerSessionRouter();
  const abortController = new AbortController();

  router.register('sess-closed', {
    onNotification: () => {},
    onRequest: () => ({ outcome: { outcome: 'selected', optionId: 'allow' } }),
  });
  router.unregister('sess-closed');

  const permReply = await router.routeRequest(
    'session/request_permission',
    { sessionId: 'sess-closed', options: [{ optionId: 'allow', kind: 'allow_once' }] },
    { id: 1, signal: abortController.signal },
  );
  assert.deepEqual(permReply, { outcome: { outcome: 'cancelled' } });

  const questionReply = await router.routeRequest(
    'cursor/ask_question',
    { sessionId: 'sess-closed', questions: [] },
    { id: 2, signal: abortController.signal },
  );
  assert.deepEqual(questionReply, { outcome: { outcome: 'cancelled' } });

  await assert.rejects(
    router.routeRequest(
      'fs/read_text_file',
      { sessionId: 'sess-closed', path: 'README.md' },
      { id: 3, signal: abortController.signal },
    ),
    (err: unknown) => err instanceof AcpRpcError && err.code === -32602,
  );
});

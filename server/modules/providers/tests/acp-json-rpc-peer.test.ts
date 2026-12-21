import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { test } from 'node:test';

import {
  AcpClient,
  filterMcpServersForCapabilities,
} from '@/modules/providers/acp/transport/acp-client.js';
import {
  AcpAgentError,
  AcpAuthRequiredError,
  AcpConnectionClosedError,
  AcpFrameTooLargeError,
  AcpRequestTimeoutError,
} from '@/modules/providers/acp/transport/acp-errors.js';
import { AcpJsonRpcPeer } from '@/modules/providers/acp/transport/acp-json-rpc-peer.js';
import { DEFAULT_MAX_LINE_BYTES } from '@/modules/providers/acp/transport/acp-ndjson-framer.js';
import { DEFAULT_MAX_QUEUED_WRITE_BYTES } from '@/modules/providers/acp/transport/acp-write-queue.js';

function createDuplexPair() {
  const clientToServer = new PassThrough();
  const serverToClient = new PassThrough();
  return {
    clientStreams: { input: serverToClient, output: clientToServer },
    serverToClient,
    clientToServer,
  };
}

function readSentFrames(stream: PassThrough): Record<string, unknown>[] {
  const frames: Record<string, unknown>[] = [];
  let buf = '';
  stream.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8');
    let idx = buf.indexOf('\n');
    while (idx !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) {
        frames.push(JSON.parse(line) as Record<string, unknown>);
      }
      idx = buf.indexOf('\n');
    }
  });
  return frames;
}

test('default transport limits match 31 MiB line and 62 MiB write queue', () => {
  assert.equal(DEFAULT_MAX_LINE_BYTES, 31 * 1024 * 1024);
  assert.equal(DEFAULT_MAX_QUEUED_WRITE_BYTES, 62 * 1024 * 1024);
});

test('handles cross-chunk multi-byte UTF-8 NDJSON framing and non-JSON startup banners', async () => {
  const { clientStreams, serverToClient, clientToServer } = createDuplexPair();
  const peer = new AcpJsonRpcPeer(clientStreams);
  const otherLines: string[] = [];
  peer.onOtherLine((line) => otherLines.push(line));

  clientToServer.on('data', (chunk: Buffer) => {
    const req = JSON.parse(chunk.toString('utf8').trim()) as { id: number };
    // Write non-JSON banner lines + CRLF + multi-byte UTF-8 split mid-character.
    serverToClient.write('WARNING: CLI banner line\r\n');
    serverToClient.write('Please sign in at https://example.test/oauth\n');
    const jsonBuf = Buffer.from(
      `${JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { greeting: '你好🚀ACP' } })}\r\n`,
      'utf8',
    );
    // Split right in the middle of the multi-byte emoji sequence.
    serverToClient.write(jsonBuf.subarray(0, 35));
    serverToClient.write(jsonBuf.subarray(35, 42));
    serverToClient.write(jsonBuf.subarray(42));
  });

  const result = await peer.request<{ greeting: string }>('ping', { ok: true });
  assert.equal(result.greeting, '你好🚀ACP');
  assert.deepEqual(otherLines, [
    'WARNING: CLI banner line',
    'Please sign in at https://example.test/oauth',
  ]);
  peer.close();
});

test('rejects oversized inbound line by extracted id without breaking sibling calls', async () => {
  const { clientStreams, serverToClient, clientToServer } = createDuplexPair();
  const peer = new AcpJsonRpcPeer(clientStreams, { maxLineBytes: 256 });
  const received: Array<{ id: number; method: string }> = [];

  clientToServer.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString('utf8').split('\n').filter(Boolean)) {
      const req = JSON.parse(line) as { id: number; method: string };
      received.push(req);
      if (req.method === 'big') {
        const huge = 'x'.repeat(1024);
        serverToClient.write(`${JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { huge } })}\n`);
      } else if (req.method === 'small') {
        serverToClient.write(`${JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { ok: true } })}\n`);
      }
    }
  });

  const bigPromise = peer.request('big');
  const smallPromise = peer.request<{ ok: boolean }>('small');

  await assert.rejects(bigPromise, (error: unknown) => {
    assert.ok(error instanceof AcpFrameTooLargeError);
    assert.equal(error.direction, 'inbound');
    return true;
  });

  const small = await smallPromise;
  assert.equal(small.ok, true);
  assert.equal(peer.isClosed, false);
  peer.close();
});

test('replies -32600 to oversized incoming request and rejects oversized outbound frame locally', async () => {
  const { clientStreams, serverToClient, clientToServer } = createDuplexPair();
  const peer = new AcpJsonRpcPeer(clientStreams, { maxLineBytes: 200 });
  const sent = readSentFrames(clientToServer);

  peer.setRequestHandler(() => ({ ok: true }));

  // Outbound frame exceeding 200 bytes is rejected locally before hitting stdin.
  await assert.rejects(
    peer.request('echo', { data: 'a'.repeat(400) }),
    (error: unknown) => error instanceof AcpFrameTooLargeError && error.direction === 'outbound',
  );
  assert.equal(sent.length, 0);

  // Oversized inbound request with id 99 gets targeted -32600 error reply.
  serverToClient.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'fs/write_text_file', params: { content: 'z'.repeat(400) } })}\n`,
  );

  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, 99);
  assert.equal((sent[0].error as { code: number }).code, -32600);
  peer.close();
});

test('sends $/cancel_request on outbound timeout and aborts incoming handler on inbound $/cancel_request', async () => {
  const { clientStreams, serverToClient, clientToServer } = createDuplexPair();
  const peer = new AcpJsonRpcPeer(clientStreams);
  const sent = readSentFrames(clientToServer);

  // Outbound request times out and emits $/cancel_request.
  await assert.rejects(
    peer.request('slow/op', {}, { timeoutMs: 40 }),
    (error: unknown) => error instanceof AcpRequestTimeoutError && error.method === 'slow/op',
  );

  await new Promise((resolve) => setTimeout(resolve, 20));
  const cancelNotif = sent.find((frame) => frame.method === '$/cancel_request');
  assert.ok(cancelNotif, 'expected $/cancel_request notification');
  assert.equal((cancelNotif.params as { requestId: number }).requestId, 1);

  // Inbound request aborted via remote $/cancel_request.
  let handlerAborted = false;
  peer.setRequestHandler((_method, _params, ctx) => new Promise((resolve) => {
    ctx.signal.addEventListener('abort', () => {
      handlerAborted = true;
      resolve({ outcome: { outcome: 'cancelled' } });
    }, { once: true });
  }));

  serverToClient.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'srv-1', method: 'session/request_permission', params: {} })}\n`);
  await new Promise((resolve) => setTimeout(resolve, 15));
  serverToClient.write(`${JSON.stringify({ jsonrpc: '2.0', method: '$/cancel_request', params: { requestId: 'srv-1' } })}\n`);
  await new Promise((resolve) => setTimeout(resolve, 25));

  assert.equal(handlerAborted, true);
  peer.close();
});

test('enforces bounded write queue under backpressure and batch-rejects pending calls on disconnect', async () => {
  const input = new PassThrough();
  // Stalled writable stream that never invokes write callback (simulates stuck child stdin).
  const stalledOutput = new Writable({
    highWaterMark: 16,
    write(_chunk, _enc, _cb) {
      // Intentionally never drain.
    },
  });

  const peer = new AcpJsonRpcPeer(
    { input, output: stalledOutput },
    { maxQueuedWriteBytes: 120 },
  );

  const first = peer.request('op1', { pad: '123456789012345678901234567890' });
  const second = peer.request('op2', { pad: '12345678901234567890123456789012345678901234567890' });
  const third = peer.request('op3', { pad: '12345678901234567890123456789012345678901234567890' });

  await assert.rejects(third, (err: unknown) => err instanceof AcpConnectionClosedError);
  await assert.rejects(first, (err: unknown) => err instanceof AcpConnectionClosedError);
  await assert.rejects(second, (err: unknown) => err instanceof AcpConnectionClosedError);
  assert.equal(peer.isClosed, true);
});

test('AcpClient filters MCP servers by mcpCapabilities and wraps -32000 into AcpAuthRequiredError', async () => {
  const { clientStreams, serverToClient, clientToServer } = createDuplexPair();
  const peer = new AcpJsonRpcPeer(clientStreams);
  const warnings: string[] = [];
  const client = new AcpClient(peer, { onWarning: (msg) => warnings.push(msg) });

  const capturedMcp: unknown[] = [];
  clientToServer.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString('utf8').split('\n').filter(Boolean)) {
      const req = JSON.parse(line) as { id: number; method: string; params: Record<string, unknown> };
      if (req.method === 'initialize') {
        serverToClient.write(`${JSON.stringify({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            protocolVersion: 1,
            agentCapabilities: { mcpCapabilities: { http: true, sse: false } },
            authMethods: [{ id: 'api_key', name: 'API Key' }],
          },
        })}\n`);
      } else if (req.method === 'session/new') {
        capturedMcp.push(req.params.mcpServers);
        serverToClient.write(`${JSON.stringify({
          jsonrpc: '2.0',
          id: req.id,
          error: { code: -32000, message: 'Login required' },
        })}\n`);
      }
    }
  });

  await client.initialize({
    protocolVersion: 1,
    clientInfo: { name: 'codey-cloudcli', version: '0.4.27' },
    clientCapabilities: {},
  });

  await assert.rejects(
    client.sessionNew({
      cwd: '/tmp/proj',
      mcpServers: [
        { type: 'stdio', name: 'local', command: 'mcp-local' },
        { type: 'http', name: 'remote-http', url: 'https://example.test/mcp' },
        { type: 'sse', name: 'remote-sse', url: 'https://example.test/sse' },
      ],
    }),
    (error: unknown) => {
      assert.ok(error instanceof AcpAuthRequiredError);
      assert.ok(error instanceof AcpAgentError);
      assert.equal(error.authMethods.length, 1);
      assert.equal(error.authMethods[0].id, 'api_key');
      return true;
    },
  );

  // SSE server filtered out; stdio and http preserved.
  assert.deepEqual(
    (capturedMcp[0] as Array<{ name: string }>).map((s) => s.name),
    ['local', 'remote-http'],
  );
  assert.equal(warnings.length, 1);

  // When mcpCapabilities is omitted, all servers pass through.
  const unfiltered = filterMcpServersForCapabilities(
    [
      { type: 'stdio', name: 'a', command: 'x' },
      { type: 'sse', name: 'b', url: 'https://x' },
    ],
    undefined,
  );
  assert.equal(unfiltered.length, 2);

  peer.close();
});

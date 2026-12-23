import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import { createPortPreviewProxy, parsePortPreviewTarget } from '@/modules/port-preview/port-preview.service.js';
import { createWebSocketServer } from '@/modules/websocket/index.js';

async function listen(server: net.Server, host = '127.0.0.1'): Promise<number> {
  server.listen(0, host);
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

async function proxyServer(t: test.TestContext, options: Parameters<typeof createPortPreviewProxy>[0] = {}) {
  const proxy = createPortPreviewProxy(options);
  const server = http.createServer((req, res) => proxy.handleRequest(req, res));
  server.on('upgrade', (req, socket, head) => proxy.handleUpgrade(req, socket, head));
  const port = await listen(server);
  t.after(() => server.close());
  return port;
}

// Reads without an async iterator, whose early exit would destroy the socket.
function readUntil(socket: net.Socket, marker: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let received = '';
    const onData = (chunk: Buffer) => {
      received += chunk.toString('utf8');
      if (!received.includes(marker)) return;
      socket.off('data', onData);
      socket.off('close', onClose);
      resolve(received);
    };
    const onClose = () => reject(new Error(`closed before ${marker}: ${received}`));
    socket.on('data', onData);
    socket.once('close', onClose);
  });
}

test('preview targets carry a scheme, a port and the path the browser asked for', () => {
  assert.deepEqual(parsePortPreviewTarget('/codey-preview/http/5173/src/main.ts?t=1'),
    { scheme: 'http', port: 5173, path: '/src/main.ts?t=1' });
  assert.deepEqual(parsePortPreviewTarget('/codey-preview/https/9445'), { scheme: 'https', port: 9445, path: '/' });
  assert.deepEqual(parsePortPreviewTarget('/codey-preview/http/8000?x=1'), { scheme: 'http', port: 8000, path: '/?x=1' });
  for (const url of ['/codey-preview/http/0/', '/codey-preview/http/65536/', '/codey-preview/http/05173/',
    '/codey-preview/ftp/21/', '/codey-preview/http/80x/', '/api/projects', undefined]) {
    assert.equal(parsePortPreviewTarget(url), null, String(url));
  }
});

test('a preview request reaches the loopback server as its own host and comes back on the preview origin', async (t) => {
  let observed: Record<string, unknown> | undefined;
  const upstream = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    observed = {
      method: req.method, url: req.url, host: req.headers.host, cookie: req.headers.cookie,
      assertion: req.headers['x-codey-workspace-assertion'], prefix: req.headers['x-forwarded-prefix'],
      forwardedHost: req.headers['x-forwarded-host'], body: Buffer.concat(chunks).toString('utf8'),
    };
    res.writeHead(302, {
      location: `http://localhost:${(upstream.address() as AddressInfo).port}/next?a=1`,
      'set-cookie': ['sid=1; Domain=localhost; Path=/; HttpOnly', 'theme=dark; Path=/'],
      'x-codey-preview': 'spoofed',
    });
    res.end('moved');
  });
  const upstreamPort = await listen(upstream);
  t.after(() => upstream.close());
  const port = await proxyServer(t);

  const response = await fetch(`http://127.0.0.1:${port}/codey-preview/http/${upstreamPort}/login?next=%2F`, {
    method: 'POST', body: 'user=a', redirect: 'manual',
    headers: {
      cookie: 'sid=0', 'x-codey-workspace-assertion': 'signed', 'x-forwarded-prefix': '/cloudcli/n',
      'x-forwarded-host': 'p5173-n-0123456789abcdef01234567.codey.example.com',
    },
  });
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), '/next?a=1');
  assert.deepEqual(response.headers.getSetCookie(), ['sid=1; Path=/; HttpOnly', 'theme=dark; Path=/']);
  assert.equal(response.headers.get('x-codey-preview'), '1');
  assert.equal(await response.text(), 'moved');
  assert.deepEqual(observed, {
    method: 'POST', url: '/login?next=%2F', host: `localhost:${upstreamPort}`, cookie: 'sid=0',
    assertion: undefined, prefix: undefined, forwardedHost: 'p5173-n-0123456789abcdef01234567.codey.example.com', body: 'user=a',
  });
});

test('a server listening only on ::1 is reached as well', async (t) => {
  const upstream = http.createServer((_req, res) => res.end('v6'));
  let upstreamPort: number;
  try {
    upstreamPort = await listen(upstream, '::1');
  } catch {
    t.skip('IPv6 loopback is unavailable');
    return;
  }
  t.after(() => upstream.close());
  const port = await proxyServer(t);
  const response = await fetch(`http://127.0.0.1:${port}/codey-preview/http/${upstreamPort}/`);
  assert.equal(await response.text(), 'v6');
});

test('a port with no server, or one of Codey\'s own, answers with a marked page', async (t) => {
  const idle = net.createServer();
  const idlePort = await listen(idle);
  await new Promise((resolve) => idle.close(resolve));
  const port = await proxyServer(t, { deniedPorts: [4141] });

  const refused = await fetch(`http://127.0.0.1:${port}/codey-preview/http/${idlePort}/`);
  assert.equal(refused.status, 502);
  assert.equal(refused.headers.get('x-codey-preview'), '1');
  assert.match(await refused.text(), new RegExp(`端口 ${idlePort} 上没有服务`));

  const denied = await fetch(`http://127.0.0.1:${port}/codey-preview/http/4141/v1/models`);
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get('x-codey-preview'), '1');
});

test('an upgrade is spliced to the loopback server with its own host and origin', async (t) => {
  let seen: { url?: string; host?: string; origin?: string; assertion?: string } = {};
  const upstream = http.createServer();
  upstream.on('upgrade', (req, socket) => {
    // An upgraded server socket is half-open: the test, like a real server, ends it.
    t.after(() => socket.destroy());
    seen = {
      url: req.url, host: req.headers.host, origin: req.headers.origin,
      assertion: req.headers['x-codey-workspace-assertion'] as string | undefined,
    };
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\nREADY');
    socket.on('data', (chunk) => socket.write(`echo:${chunk.toString('utf8')}`));
  });
  const upstreamPort = await listen(upstream);
  t.after(() => upstream.close());
  const port = await proxyServer(t);

  const host = 'p5173-n-0123456789abcdef01234567.codey.example.com';
  const socket = net.connect(port, '127.0.0.1');
  t.after(() => socket.destroy());
  socket.write(`GET /codey-preview/http/${upstreamPort}/?token=abc HTTP/1.1\r\nHost: node.internal\r\n` +
    'Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Protocol: vite-hmr\r\n' +
    `Origin: https://${host}\r\nX-Forwarded-Host: ${host}\r\nX-Codey-Workspace-Assertion: signed\r\n\r\n`);
  const handshake = await readUntil(socket, 'READY');
  assert.match(handshake, /^HTTP\/1\.1 101 Switching Protocols/);
  assert.deepEqual(seen, {
    url: '/?token=abc', host: `localhost:${upstreamPort}`, origin: `http://localhost:${upstreamPort}`, assertion: undefined,
  });
  socket.write('ping');
  assert.match(await readUntil(socket, 'echo:ping'), /echo:ping/);
});

test('the WebSocket server leaves an intercepted upgrade alone and still serves its own', async (t) => {
  const server = http.createServer();
  const intercepted: string[] = [];
  createWebSocketServer(server, {
    verifyClient: { isPlatform: true, authenticateWebSocket: () => ({ id: 1, username: 'owner' }) },
    chat: {} as never,
    shell: {} as never,
    getPluginPort: () => null,
    interceptUpgrade: (request, socket) => {
      if (!request.url?.startsWith('/codey-preview/')) return false;
      intercepted.push(request.url);
      socket.end('HTTP/1.1 418 Teapot\r\nContent-Length: 0\r\n\r\n');
      return true;
    },
  });
  const port = await listen(server);
  t.after(() => server.close());
  const upgrade = (path: string) => {
    const socket = net.connect(port, '127.0.0.1');
    t.after(() => socket.destroy());
    socket.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
      'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n');
    return readUntil(socket, '\r\n\r\n');
  };
  assert.match(await upgrade('/codey-preview/http/5173/'), /^HTTP\/1\.1 418 Teapot/);
  assert.deepEqual(intercepted, ['/codey-preview/http/5173/']);
  assert.match(await upgrade('/not-a-route'), /^HTTP\/1\.1 101 Switching Protocols/);
});

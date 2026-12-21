import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';

/**
 * Port previews: the Portal serves a node's loopback web server on its own
 * `p<port>-<node>.<domain>` origin and forwards each request here as
 * `/codey-preview/<http|https>/<port><path>`, signed like any Workspace
 * request. This node streams it to `localhost:<port>` unchanged, so dev
 * servers keep their root-relative URLs and WebSockets (HMR).
 */
export const PORT_PREVIEW_PREFIX = '/codey-preview/';
// Every response from this route carries the marker, so the Portal can tell
// it from an older node's app page for the same unknown path.
export const PORT_PREVIEW_MARKER = 'x-codey-preview';

export type PortPreviewTarget = { scheme: 'http' | 'https'; port: number; path: string };

const TARGET_PATTERN = /^\/codey-preview\/(https?)\/([1-9]\d{0,4})(\/[^?]*)?(\?.*)?$/;
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);
// The Portal's own signature and routing headers are for this node only.
const PORTAL_HEADERS = new Set(['x-codey-workspace-assertion', 'x-forwarded-prefix']);
const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '[::1]', '0.0.0.0']);
const LOOPBACK_ADDRESSES = [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }];

export function isPortPreviewPath(url: string | undefined): boolean {
  return Boolean(url?.startsWith(PORT_PREVIEW_PREFIX));
}

export function parsePortPreviewTarget(url: string | undefined): PortPreviewTarget | null {
  const match = TARGET_PATTERN.exec(url ?? '');
  const port = Number(match?.[2]);
  if (!match || port > 65535) return null;
  return { scheme: match[1] as 'http' | 'https', port, path: `${match[3] || '/'}${match[4] ?? ''}` };
}

/**
 * Dev servers listen on 127.0.0.1, ::1 or both; `localhost` can resolve to
 * either first. Offer both loopback addresses and let Node try them in turn,
 * so a preview never resolves to anything but this machine.
 */
const loopbackLookup = ((_hostname: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
  if (options?.all) callback(null, LOOPBACK_ADDRESSES);
  else callback(null, LOOPBACK_ADDRESSES[0].address, LOOPBACK_ADDRESSES[0].family);
}) as unknown as net.LookupFunction;

const connectOptions = (target: PortPreviewTarget) => ({
  host: 'localhost',
  port: target.port,
  lookup: loopbackLookup,
  autoSelectFamily: true,
  // A local HTTPS dev server uses its own throwaway certificate.
  ...(target.scheme === 'https' ? { rejectUnauthorized: false, servername: 'localhost' } : {}),
});

function upstreamHost(target: PortPreviewTarget): string {
  return `localhost:${target.port}`;
}

function requestHeaders(headers: IncomingHttpHeaders, target: PortPreviewTarget): http.OutgoingHttpHeaders {
  const result: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP.has(name) || PORTAL_HEADERS.has(name) || name === 'host') continue;
    result[name] = value;
  }
  // Dev servers such as Vite and webpack answer only their own host names.
  // The preview origin still reaches them as X-Forwarded-Host.
  result.host = upstreamHost(target);
  return result;
}

/** A redirect to the server's own loopback address stays on the preview origin. */
function rewriteLocation(value: string, target: PortPreviewTarget): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return value;
  }
  const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
  if (!['http:', 'https:'].includes(parsed.protocol) || !LOOPBACK_NAMES.has(parsed.hostname) || port !== target.port) {
    return value;
  }
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

/** A cookie scoped to the loopback host would never match the preview host. */
function rewriteCookie(value: string): string {
  return value.replace(/;\s*Domain=(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)\s*(?=;|$)/gi, '');
}

function responseHeaders(headers: IncomingHttpHeaders, target: PortPreviewTarget): http.OutgoingHttpHeaders {
  const result: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP.has(name) || name === PORT_PREVIEW_MARKER) continue;
    if (name === 'location' && typeof value === 'string') result[name] = rewriteLocation(value, target);
    else if (name === 'set-cookie' && Array.isArray(value)) result[name] = value.map(rewriteCookie);
    else result[name] = value;
  }
  result[PORT_PREVIEW_MARKER] = '1';
  return result;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
}

function sendError(res: ServerResponse, status: number, title: string, detail: string): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const body = Buffer.from('<!doctype html><meta charset="utf-8"><title>Codey 端口预览</title>' +
    '<body style="font-family:system-ui,sans-serif;max-width:40rem;margin:4rem auto;padding:0 1rem;color:#333">' +
    `<h1 style="font-size:1.25rem">${escapeHtml(title)}</h1><p>${escapeHtml(detail)}</p></body>`);
  res.writeHead(status, {
    'cache-control': 'no-store',
    'content-type': 'text/html; charset=utf-8',
    'content-length': body.length,
    [PORT_PREVIEW_MARKER]: '1',
  });
  res.end(body);
}

function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
  if (socket.destroyed) return;
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n${PORT_PREVIEW_MARKER}: 1\r\n\r\n`);
}

function unreachable(error: NodeJS.ErrnoException, target: PortPreviewTarget): [string, string] {
  // A refused loopback connection reports only the last address tried, or an AggregateError.
  const codes = [error.code, ...((error as { errors?: NodeJS.ErrnoException[] }).errors ?? []).map((entry) => entry.code)];
  if (codes.includes('ECONNREFUSED')) {
    return [`端口 ${target.port} 上没有服务`, `这台机器的 localhost:${target.port} 没有程序在监听。请确认服务已经启动，然后刷新页面。`];
  }
  return [`无法连接端口 ${target.port}`, `连接 localhost:${target.port} 失败（${error.code ?? error.message}）。`];
}

export type PortPreviewOptions = {
  /** Ports of this machine's own Codey services, never offered as previews. */
  deniedPorts?: Iterable<number>;
};

export function createPortPreviewProxy({ deniedPorts = [] }: PortPreviewOptions = {}) {
  const denied = new Set(deniedPorts);

  function resolve(url: string | undefined): PortPreviewTarget | { status: number; title: string; detail: string } {
    const target = parsePortPreviewTarget(url);
    if (!target) return { status: 404, title: '预览地址无效', detail: '端口预览地址的格式不正确。' };
    if (denied.has(target.port)) {
      return { status: 403, title: `端口 ${target.port} 不能预览`, detail: '这是 Codey 自身服务使用的端口。' };
    }
    return target;
  }

  /** Streams one request and its response; the caller has verified the Portal's signature. */
  function handleRequest(req: IncomingMessage, res: ServerResponse): void {
    const target = resolve(req.url);
    if (!('port' in target)) {
      sendError(res, target.status, target.title, target.detail);
      return;
    }
    const transport = target.scheme === 'https' ? https : http;
    const upstream = transport.request({
      ...connectOptions(target),
      agent: false,
      method: req.method,
      path: target.path,
      headers: requestHeaders(req.headers, target),
    }, (response) => {
      res.writeHead(response.statusCode ?? 502, response.statusMessage || undefined, responseHeaders(response.headers, target));
      response.pipe(res);
      response.once('error', () => res.destroy());
    });
    upstream.once('error', (error: NodeJS.ErrnoException) => {
      const [title, detail] = unreachable(error, target);
      sendError(res, 502, title, detail);
    });
    // The browser went away: stop the upstream request or stream too.
    res.once('close', () => {
      if (!res.writableFinished) upstream.destroy();
    });
    req.pipe(upstream);
  }

  /** Splices an upgrade (WebSocket) to the local server byte for byte. */
  function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const target = resolve(req.url);
    if (!('port' in target)) {
      rejectUpgrade(socket, target.status, target.status === 403 ? 'Forbidden' : 'Not Found');
      return;
    }
    const upstream = target.scheme === 'https'
      ? tls.connect(connectOptions(target))
      : net.connect(connectOptions(target));
    let connected = false;
    upstream.once(target.scheme === 'https' ? 'secureConnect' : 'connect', () => {
      connected = true;
      const forwardedHost = req.headers['x-forwarded-host'];
      const previewOrigin = typeof forwardedHost === 'string' ? `https://${forwardedHost}` : null;
      const lines = [`${req.method} ${target.path} HTTP/1.1`];
      for (let index = 0; index < req.rawHeaders.length; index += 2) {
        const name = req.rawHeaders[index];
        const lower = name.toLowerCase();
        let value = req.rawHeaders[index + 1];
        if (PORTAL_HEADERS.has(lower)) continue;
        if (lower === 'host') value = upstreamHost(target);
        // Dev-server sockets compare Origin with their own address. The
        // Portal already admitted only the preview origin's own pages.
        if (lower === 'origin' && value === previewOrigin) value = `${target.scheme}://${upstreamHost(target)}`;
        lines.push(`${name}: ${value}`);
      }
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.once('error', () => {
      if (connected) socket.destroy();
      else rejectUpgrade(socket, 502, 'Bad Gateway');
    });
    upstream.once('close', () => socket.destroy());
    socket.once('error', () => upstream.destroy());
    socket.once('close', () => upstream.destroy());
  }

  return { handleRequest, handleUpgrade };
}

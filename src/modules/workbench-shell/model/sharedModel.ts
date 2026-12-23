import type { WorkbenchMessageAttachment, WorkbenchSharedGrant } from '@/modules/workbench-shell/store';

/**
 * Sessions other users let this user message (docs/codey-api-v1.md §5.3), as
 * 他人共享 lists them from `GET /api/v1/grants?role=user`, and the user's own
 * shared sessions (我共享的), from `GET /api/v1/grants`. What
 * `public/workbench-shared.js` says, with types.
 */

/** The groups' keys, as folding names them. */
export const SHARED_LIST = 'shared';
export const MINE_LIST = 'shared-mine';

const MODE_LABELS: Readonly<Record<string, string>> = { confirm: '对方确认后交给 agent', auto: '直接交给 agent' };
/** The same modes, as the owner reads them. */
const OWNER_MODE_LABELS: Readonly<Record<string, string>> = { confirm: '需要我确认', auto: '自动交给 agent' };

export const MESSAGE_STATUS_LABELS: Readonly<Record<string, string>> = {
  awaiting_confirmation: '等对方确认',
  pending: '等待投递',
  started: '已交给 agent',
  queued: '已排在当前一轮之后',
  handed_off: '已交给对方的 Claude 应用',
  declined: '对方已拒绝',
  failed: '没有送达',
  expired: '已过期',
};

const ADDRESS = /^codey:\/\/([^/]+)\/(.+)$/;

/** A session's address, as messages and grants name it. */
export function sessionAddress(nodeId: string, sessionId: string): string {
  return `codey://${nodeId}/${sessionId}`;
}

export function parseSessionAddress(address: string | undefined): { nodeId: string; sessionId: string } | null {
  const [, nodeId, sessionId] = ADDRESS.exec(address ?? '') ?? [];
  return nodeId && sessionId ? { nodeId, sessionId } : null;
}

const matches = (query: string, values: ReadonlyArray<string | undefined>): boolean =>
  !query || values.some((value) => (value ?? '').toLowerCase().includes(query));

/** The grants that make a row, in the Portal's order (newest first); `query` is lowercased. */
export function sharedSessions(grants: readonly WorkbenchSharedGrant[] | null | undefined, query = ''): WorkbenchSharedGrant[] {
  return (Array.isArray(grants) ? grants as WorkbenchSharedGrant[] : [])
    .filter((grant) => typeof grant?.id === 'string' && parseSessionAddress(grant.session?.address))
    .filter((grant) => matches(query, [grant.session.title, grant.owner, grant.session.address]));
}

/** One of the user's sessions with its grants, one per user. */
export type MySharedSession = {
  address: string;
  nodeId: string;
  sessionId: string;
  session: WorkbenchSharedGrant['session'];
  grants: WorkbenchSharedGrant[];
};

/**
 * The user's own shared sessions, in the order the newest grant puts them;
 * `query` also matches the users.
 */
export function mySharedSessions(grants: readonly WorkbenchSharedGrant[] | null | undefined, query = ''): MySharedSession[] {
  const sessions = new Map<string, MySharedSession>();
  for (const grant of Array.isArray(grants) ? grants as WorkbenchSharedGrant[] : []) {
    const place = parseSessionAddress(grant?.session?.address);
    if (typeof grant?.id !== 'string' || !place) continue;
    const { address } = grant.session;
    const entry = sessions.get(address) ?? { address, ...place, session: grant.session, grants: [] };
    entry.grants.push(grant);
    sessions.set(address, entry);
  }
  return [...sessions.values()]
    .filter((entry) => matches(query, [entry.session.title, entry.address, ...entry.grants.map((grant) => grant.user)]));
}

/** Whom a session is shared with: with one user, also how and until when. */
export function mySharedMeta(entry: MySharedSession): string {
  const users = entry.grants.map((grant) => grant.user ?? '未知用户');
  if (users.length > 1) return `共享给 ${users.join('、')}`;
  const [grant] = entry.grants;
  return [`共享给 ${users[0]}`, OWNER_MODE_LABELS[grant?.mode ?? ''] ?? '', expiryText(grant?.expiresAt)].filter(Boolean).join(' · ');
}

export function sharedTitle(grant: { session?: { title?: string } }): string {
  return grant.session?.title?.trim() || '未命名会话';
}

/** Who shared it, whether the user may read it or only message it, what happens to a message, and until when. */
export function sharedMeta(grant: WorkbenchSharedGrant, now = Date.now()): string {
  return [
    grant.owner ?? '未知用户',
    grant.access === 'chat' ? '可看历史' : '',
    activePreviewPorts(grant.previews, now).length ? '可开网页' : '',
    MODE_LABELS[grant.mode ?? ''] ?? '',
    expiryText(grant.expiresAt),
  ].filter(Boolean).join(' · ');
}

/** A grant as the share dialog lists it: with whom, what they may do, and until when. */
export function grantDescription(grant: WorkbenchSharedGrant, now = Date.now()): string {
  const chat = grant.access === 'chat';
  return [
    grant.user,
    chat ? '看历史并对话' : '只发消息',
    OWNER_MODE_LABELS[grant.mode === 'auto' ? 'auto' : 'confirm'],
    chat ? (grant.approvals === 'user' ? '对方可批准工具调用' : '工具调用由我批准') : '',
    grant.expiresAt ? `${new Date(grant.expiresAt).toLocaleDateString('zh-CN')} 到期` : '不过期',
    previewSummary(grant.previews, now),
  ].filter(Boolean).join(' · ');
}

// -- port previews a grant shares (docs/codey-port-preview.md §7) --------------

type GrantPreviewPorts = WorkbenchSharedGrant['previews'];

/** How long a share dialog shares ports: hours, or null for as long as the share itself. */
export const PREVIEW_DURATIONS: ReadonlyArray<readonly [label: string, hours: number | null]> = [
  ['2 小时', 2], ['8 小时', 8], ['1 天', 24], ['7 天', 168], ['和共享一样长', null],
];
const MAX_PREVIEW_PORTS = 10;
const PREVIEW_TOKEN = /^(?:(https?):\/\/)?(?:(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):|:)?(\d{1,5})(s?)\/?$/i;

/**
 * The ports a share dialog's field names (`5173, 8000 9445s`, `:3000`,
 * `localhost:5173`, `https://127.0.0.1:9445/`) as the grant API takes them:
 * `"9445s"` is a local HTTPS server. `error` names the first entry it cannot read.
 */
export function parsePreviewPorts(text: string): { ports: string[]; error: string | null } {
  const ports: string[] = [];
  for (const token of text.split(/[\s,，、;；]+/).filter(Boolean)) {
    const match = PREVIEW_TOKEN.exec(token);
    const port = Number(match?.[2]);
    if (!match || port < 1 || port > 65535) return { ports, error: `看不懂“${token.slice(0, 40)}”，请写端口号，如 5173` };
    const value = `${port}${match[1]?.toLowerCase() === 'https' || match[3] ? 's' : ''}`;
    if (!ports.includes(value)) ports.push(value);
  }
  return ports.length > MAX_PREVIEW_PORTS ? { ports, error: `最多共享 ${MAX_PREVIEW_PORTS} 个端口` } : { ports, error: null };
}

/** A grant's shared ports while they still are, `[]` once they ended. */
export function activePreviewPorts(previews: GrantPreviewPorts, now = Date.now()): string[] {
  if (!previews || !Array.isArray(previews.ports)) return [];
  const until = previews.expiresAt ? Date.parse(previews.expiresAt) : Infinity;
  return until > now ? previews.ports.filter((port) => /^\d{1,5}s?$/.test(port)) : [];
}

/** `5173` or `9445（HTTPS）`, as the dialogs name a shared port. */
export function previewPortLabel(port: string): string {
  return port.endsWith('s') ? `${port.slice(0, -1)}（HTTPS）` : port;
}

/** What a grant shares besides the session, for the owner's list: `网页 5173、8000 · 到 12/21 18:00`; '' for nothing. */
export function previewSummary(previews: GrantPreviewPorts, now = Date.now()): string {
  if (!previews?.ports?.length) return '';
  const ports = activePreviewPorts(previews, now);
  if (!ports.length) return '网页预览已到期';
  const until = previews.expiresAt ? Date.parse(previews.expiresAt) : NaN;
  const when = Number.isFinite(until)
    ? ` · 到 ${new Date(until).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`
    : '';
  return `网页 ${ports.map(previewPortLabel).join('、')}${when}`;
}

/** The Portal address that opens a shared port of the session's machine. */
export function previewHref(address: string | undefined, port: string): string | null {
  const place = parseSessionAddress(address);
  return place ? `/preview/${encodeURIComponent(place.nodeId)}/${port}/` : null;
}

/**
 * When a share's previews end, as the grant API takes it: `hours` from now, or
 * null (as long as the share) when that reaches the share's own end anyway.
 */
export function previewExpiry(hours: number | null, grantExpiresAt: string | null | undefined, now = Date.now()): string | null {
  if (hours === null) return null;
  const until = now + hours * 3_600_000;
  const grantEnd = grantExpiresAt ? Date.parse(grantExpiresAt) : Infinity;
  return until >= grantEnd ? null : new Date(until).toISOString();
}

/** A received message on one line, with the names of the files sent along. */
export function messagePreview(message: { text?: string; attachments?: readonly WorkbenchMessageAttachment[] }): string {
  const text = (message.text ?? '').replace(/\s+/g, ' ').trim();
  const names = (message.attachments ?? []).map((attachment) => attachment.name);
  return [text, names.length ? `附件：${names.join('、')}` : ''].filter(Boolean).join(' · ');
}

const SHOWN_IMAGES: ReadonlySet<string> = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);

/** Where the owner of the session a message went to looks at one of its attachments: a picture opens, anything else downloads. */
export function attachmentHref(address: string | undefined, attachment: WorkbenchMessageAttachment): string | null {
  const place = parseSessionAddress(address);
  if (!place || !attachment.file) return null;
  const kind = SHOWN_IMAGES.has(attachment.mimeType ?? '') ? 'images' : 'files';
  return `/cloudcli/${encodeURIComponent(place.nodeId)}/api/assets/${kind}/${encodeURIComponent(attachment.file)}`;
}

function expiryText(expiresAt: string | null | undefined): string {
  if (!expiresAt) return '不过期';
  const time = Date.parse(expiresAt);
  return Number.isFinite(time) ? `${new Date(time).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })} 到期` : '';
}

/** A sent message's status as the dialog shows it, with why it failed. */
export function messageStatusText(message: { status?: string; error?: { message?: string } | null } | null | undefined): string {
  const label = MESSAGE_STATUS_LABELS[message?.status ?? ''] ?? message?.status ?? '';
  return message?.status === 'failed' && message.error?.message ? `${label}：${message.error.message}` : label;
}

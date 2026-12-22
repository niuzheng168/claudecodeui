import { describe, expect, it } from 'vitest';

import {
  activePreviewPorts,
  grantDescription,
  messageStatusText,
  mySharedMeta,
  mySharedSessions,
  parsePreviewPorts,
  parseSessionAddress,
  previewExpiry,
  previewHref,
  previewSummary,
  sessionAddress,
  sharedMeta,
  sharedSessions,
  sharedTitle,
} from '@/modules/workbench-shell/model/sharedModel';
import type { WorkbenchSharedGrant } from '@/modules/workbench-shell/store';

const NODE = `n-${'a'.repeat(24)}`;

function grant(id: string, overrides: Partial<WorkbenchSharedGrant> = {}): WorkbenchSharedGrant {
  return {
    id,
    session: { address: `codey://${NODE}/s-${id}`, provider: 'codex', title: `Parser ${id}` },
    owner: 'bob',
    user: 'alice',
    mode: 'confirm',
    createdAt: '2026-11-09T00:00:00.000Z',
    expiresAt: '2026-11-17T00:00:00.000Z',
    ...overrides,
  };
}

describe('sessions shared between users', () => {
  it('lists the grants with an address, narrowed by title, owner or address', () => {
    const grants = [
      grant('1'),
      grant('2', { owner: 'carol' }),
      grant('3', { session: { address: 'nope' } }),
    ];
    expect(sharedSessions(grants).map(({ id }) => id)).toEqual(['1', '2']);
    expect(sharedSessions(grants, 'carol').map(({ id }) => id)).toEqual(['2']);
    expect(sharedSessions(grants, 'parser 1').map(({ id }) => id)).toEqual(['1']);
    expect(sharedSessions(null)).toEqual([]);
  });

  it('says who shared a session, what the user may do and until when', () => {
    expect(sharedTitle(grant('1'))).toBe('Parser 1');
    expect(sharedTitle(grant('1', { session: { address: 'codey://n/s', title: '  ' } }))).toBe('未命名会话');
    expect(sharedMeta(grant('1'))).toMatch(/^bob · 对方确认后交给 agent · \d+\/\d+ 到期$/);
    expect(sharedMeta(grant('1', { access: 'chat', mode: 'auto', expiresAt: null }))).toBe('bob · 可看历史 · 直接交给 agent · 不过期');
  });

  it('puts the grants on one session together', () => {
    const session = { address: `codey://${NODE}/s-1`, title: 'Parser 1' };
    const entries = mySharedSessions([
      grant('1', { session, user: 'bob' }),
      grant('2', { user: 'carol', mode: 'auto', expiresAt: null }),
      grant('3', { session, user: 'carol' }),
    ]);
    expect(entries.map(({ nodeId, sessionId, grants }) => [nodeId, sessionId, grants.length])).toEqual([[NODE, 's-1', 2], [NODE, 's-2', 1]]);
    expect(mySharedMeta(entries[0])).toBe('共享给 bob、carol');
    expect(mySharedMeta(entries[1])).toBe('共享给 carol · 自动交给 agent · 不过期');
  });

  it('describes a grant to the owner', () => {
    expect(grantDescription(grant('1', { expiresAt: null }))).toBe('alice · 只发消息 · 需要我确认 · 不过期');
    expect(grantDescription(grant('1', { access: 'chat', approvals: 'user', mode: 'auto', expiresAt: null })))
      .toBe('alice · 看历史并对话 · 自动交给 agent · 对方可批准工具调用 · 不过期');
    expect(grantDescription(grant('1', { access: 'chat', expiresAt: null, previews: { ports: ['5173'], expiresAt: null } })))
      .toBe('alice · 看历史并对话 · 需要我确认 · 工具调用由我批准 · 不过期 · 网页 5173');
  });

  it('reads and writes session addresses', () => {
    expect(parseSessionAddress(sessionAddress('n-1', 's/2'))).toEqual({ nodeId: 'n-1', sessionId: 's/2' });
    expect(parseSessionAddress('https://n-1/s')).toBe(null);
    expect(parseSessionAddress(undefined)).toBe(null);
  });

  it('says where a sent message is, and why one failed', () => {
    expect(messageStatusText({ status: 'awaiting_confirmation' })).toBe('等对方确认');
    expect(messageStatusText({ status: 'failed', error: { message: '对方已撤销授权' } })).toBe('没有送达：对方已撤销授权');
  });
});

describe('shared web ports', () => {
  it('reads ports the way people write them', () => {
    expect(parsePreviewPorts('5173, 8000 :3000，localhost:5173 https://127.0.0.1:9445/ 0.0.0.0:8080 [::1]:9000、9445s'))
      .toEqual({ ports: ['5173', '8000', '3000', '9445s', '8080', '9000'], error: null });
    expect(parsePreviewPorts('  ')).toEqual({ ports: [], error: null });
    expect(parsePreviewPorts('5173 example.com:80').error).toBe('看不懂“example.com:80”，请写端口号，如 5173');
    expect(parsePreviewPorts('70000').error).toMatch(/看不懂/);
    expect(parsePreviewPorts(Array.from({ length: 11 }, (_, index) => 3000 + index).join(' ')).error).toBe('最多共享 10 个端口');
  });

  it('counts them until their own end', () => {
    const now = Date.parse('2026-12-21T08:00:00.000Z');
    const previews = { ports: ['5173', '9445s'], expiresAt: '2026-12-21T10:00:00.000Z' };
    expect(activePreviewPorts(previews, now)).toEqual(['5173', '9445s']);
    expect(activePreviewPorts(previews, Date.parse(previews.expiresAt))).toEqual([]);
    expect(previewSummary(previews, now)).toMatch(/^网页 5173、9445（HTTPS） · 到 /);
    expect(previewSummary(previews, Date.parse(previews.expiresAt))).toBe('网页预览已到期');
    expect(previewSummary(null, now)).toBe('');
    expect(sharedMeta(grant('1', { previews }), now)).toMatch(/^bob · 可开网页 · /);
    expect(previewHref(`codey://${NODE}/s-1`, '9445s')).toBe(`/preview/${NODE}/9445s/`);
    expect(previewHref('nope', '5173')).toBe(null);
  });

  it('ends them after the chosen hours, or with the share when that comes first', () => {
    const now = Date.parse('2026-12-21T08:00:00.000Z');
    expect(previewExpiry(2, null, now)).toBe('2026-12-21T10:00:00.000Z');
    expect(previewExpiry(168, '2026-12-22T08:00:00.000Z', now)).toBe(null);
    expect(previewExpiry(null, '2026-12-22T08:00:00.000Z', now)).toBe(null);
  });
});

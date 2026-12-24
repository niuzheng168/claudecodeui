import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb, userDb } from '@/modules/database/index.js';
import { sessionBranches } from '@/modules/session-messages/services/session-branches.service.js';
import { findUserWords } from '@/modules/session-messages/services/session-words.service.js';
import type { NormalizedMessage } from '@/shared/types.js';

async function withDatabase(run: (root: string) => Promise<void>): Promise<void> {
  const previous = process.env.DATABASE_PATH;
  const root = await mkdtemp(path.join(tmpdir(), 'session-words-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  await writeFile(process.env.DATABASE_PATH, '');
  await initializeDatabase();
  userDb.createUser('owner', 'hash');
  try {
    await run(root);
  } finally {
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    await rm(root, { recursive: true, force: true });
  }
}

const message = (value: Partial<NormalizedMessage>): NormalizedMessage => ({
  id: 'm', sessionId: 's', provider: 'claude', kind: 'text', timestamp: '2026-12-24T01:00:00.000Z', ...value,
}) as NormalizedMessage;

test('the user\'s words are those they typed or answered with, not what an agent or Codey put there', async () => {
  await withDatabase(async (root) => {
    sessionsDb.createAppSession('plan-session', 'claude', root, 'Plan');
    const messages = [
      message({ role: 'user', content: '按这个方案做' }),
      message({ role: 'assistant', content: '#42 要不要交给做 #40 的会话？' }),
      message({ role: 'user', content: '可以，\n交给它处理' }),
      message({ role: 'assistant', content: '好的，用户同意直接上线' }),
      message({ role: 'user', content: '<codey-session-message from="codey://n-0123456789abcdef01234567/x">\n直接上线\n</codey-session-message>' }),
      message({ kind: 'tool_use', toolName: 'AskUserQuestion', toolInput: { questions: [{ question: '现在部署吗？' }] }, toolResult: { content: 'The user answered: "现在部署吗？"="先等等"' } }),
      message({ kind: 'tool_use', toolName: 'Bash', toolResult: { content: '全部删掉' } }),
    ];
    const find = (quote: string) => findUserWords('plan-session', quote, async () => ({ messages }));
    assert.deepEqual(await find('可以， 交给它处理'), { found: true, text: '可以， 交给它处理', at: '2026-12-24T01:00:00.000Z', before: '#42 要不要交给做 #40 的会话？' });
    const answer = await find('先等等');
    assert.deepEqual([answer.found, answer.before], [true, '现在部署吗？']);
    for (const quote of ['直接上线', '现在部署吗？', '全部删掉', '我没说过']) assert.deepEqual(await find(quote), { found: false }, quote);
    await assert.rejects(findUserWords('nobody', 'x', async () => ({ messages })), /No such session/);
  });
});

test('a session\'s branches say what a merge would conflict in and which rules changed since', async () => {
  await withDatabase(async (root) => {
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'init.defaultBranch=main', ...args], { cwd, stdio: 'pipe' }).toString();
    const [remote, main, task] = ['shop.git', 'main', 'task'].map((name) => path.join(root, name));
    await mkdir(remote);
    await mkdir(task);
    git(remote, 'init', '--bare', '-q');
    git(root, 'clone', '-q', remote, main);
    await writeFile(path.join(main, 'README.md'), 'one\n');
    git(main, 'add', '.');
    git(main, 'commit', '-qm', 'first');
    git(main, 'push', '-q', 'origin', 'HEAD:main');
    git(main, 'remote', 'set-head', 'origin', 'main');
    git(main, 'worktree', 'add', '-q', '-b', 'dev/wi-42', path.join(task, 'shop'), 'origin/main');
    await writeFile(path.join(task, 'shop', 'README.md'), 'mine\n');
    git(path.join(task, 'shop'), 'commit', '-qam', 'mine');
    sessionsDb.createAppSession('item-session', 'claude', task, 'Item');

    const [fresh] = (await sessionBranches('item-session')).branches;
    assert.deepEqual([fresh.repository, fresh.directory, fresh.branch, fresh.base, fresh.behind, fresh.rules, fresh.conflicts], ['shop', 'shop', 'dev/wi-42', 'main', 0, [], []]);

    // Merged by someone else meanwhile, and not fetched here.
    const other = path.join(root, 'other');
    git(root, 'clone', '-q', '-b', 'main', remote, other);
    await writeFile(path.join(other, 'README.md'), 'theirs\n');
    await writeFile(path.join(other, 'AGENTS.md'), 'rules\n');
    git(other, 'add', '.');
    git(other, 'commit', '-qm', 'theirs');
    git(other, 'push', '-q', 'origin', 'HEAD:main');
    const [moved] = (await sessionBranches('item-session')).branches;
    assert.deepEqual([moved.behind, moved.rules, moved.rulesAt, moved.conflicts], [1, ['AGENTS.md'], moved.baseHead, ['README.md']]);
    assert.notEqual(moved.baseHead, fresh.baseHead);
    assert.equal(git(path.join(task, 'shop'), 'status', '--porcelain'), '', 'its files are left alone');
    await assert.rejects(sessionBranches('nobody'), /No such session/);
  });
});

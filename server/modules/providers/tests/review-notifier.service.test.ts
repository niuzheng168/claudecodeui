import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';

import { prAutoDriveFeatures } from '@/modules/providers/services/pr-auto-drive.service.js';
import { reviewNotifierService } from '@/modules/providers/services/review-notifier.service.js';

const chat = { chatId: 'room-1', topic: 'Reviews' };
const pullRequest = { url: 'https://github.com/acme/codey/pull/7', platform: 'github' as const, number: 7, title: 'Fix' };

/** Has the node use a notifier whose answer is `body`, a function body over `action` and `input`. */
async function notifier(t: TestContext, body: string): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'review-notifier-'));
  const script = path.join(directory, 'notifier.mjs');
  await writeFile(script, `let text = '';
for await (const chunk of process.stdin) text += chunk;
const answer = await (async (action, input) => { ${body} })(process.argv[2], JSON.parse(text));
console.log(JSON.stringify(answer));
if (answer.error) process.exitCode = 1;
`);
  const before = process.env.CODEY_REVIEW_NOTIFIER;
  process.env.CODEY_REVIEW_NOTIFIER = script;
  t.after(async () => {
    if (before === undefined) delete process.env.CODEY_REVIEW_NOTIFIER;
    else process.env.CODEY_REVIEW_NOTIFIER = before;
    await rm(directory, { recursive: true, force: true });
  });
}

test('a node without a notifier offers no review requests', async (t) => {
  await notifier(t, 'return {};');
  assert.ok(prAutoDriveFeatures().includes('review-request'));
  for (const value of ['', 'relative/notifier.mjs']) {
    process.env.CODEY_REVIEW_NOTIFIER = value;
    assert.equal(reviewNotifierService.isConfigured(), false);
    assert.equal(await reviewNotifierService.isAvailable(), false);
    assert.ok(!prAutoDriveFeatures().includes('review-request'));
    await assert.rejects(reviewNotifierService.requestReview(chat, pullRequest), /no way to ask for a review/);
  }
});

test('the notifier finds chats and posts, with JSON in and out', async (t) => {
  await notifier(t, `
    if (action === 'info') return { available: true, name: 'Rooms' };
    if (action === 'find') return { chats: [{ chatId: 'room-1', topic: input.topic }, { topic: 'no id' }, null] };
    return { state: 'sent', messageId: input.chat.chatId, messageUrl: 'https://chat.example/' + input.pullRequest.number };`);
  assert.equal(await reviewNotifierService.isAvailable(), true);
  assert.deepEqual(await reviewNotifierService.findChats(' Reviews '), [chat]);
  assert.deepEqual(await reviewNotifierService.findChats('  '), []);
  assert.deepEqual(await reviewNotifierService.requestReview(chat, pullRequest), { state: 'sent', messageId: 'room-1', messageUrl: 'https://chat.example/7' });
});

test('a notifier that cannot work is asked again later, and what it says went wrong is told', async (t) => {
  await notifier(t, `return action === 'info' ? { available: false } : { error: 'Sign in first.' };`);
  assert.equal(await reviewNotifierService.isAvailable(1_000), false);
  await writeFile(process.env.CODEY_REVIEW_NOTIFIER!, 'console.log(JSON.stringify({ available: true }));');
  assert.equal(await reviewNotifierService.isAvailable(2_000), false, 'still remembered');
  assert.equal(await reviewNotifierService.isAvailable(1_000 + 11 * 60_000), true);
  await notifier(t, `return { error: 'Sign in first.' };`);
  await assert.rejects(reviewNotifierService.requestReview(chat, pullRequest), /^Error: Sign in first\.$/);
  await notifier(t, `process.exit(3);`);
  await assert.rejects(reviewNotifierService.requestReview(chat, pullRequest), /exited \(3\)/);
  await notifier(t, `return { state: 'already_posted' };`);
  assert.deepEqual(await reviewNotifierService.requestReview(chat, pullRequest), { state: 'already_posted' });
});

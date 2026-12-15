import assert from 'node:assert/strict';
import test from 'node:test';

import {
  agencyExecutableCandidates,
  buildReviewRequestHtml,
  messagesMentionPr,
  readToolData,
  teamsMessageUrl,
  teamsReviewService,
} from '@/modules/providers/services/teams-review.service.js';

const ADO_PR = {
  url: 'https://dev.azure.com/msdata/Vienna/_git/vienna/pullrequest/2465805',
  platform: 'ado' as const,
  number: 2465805,
  title: 'feat(voice): connect <GPT Live> & WebRTC',
};

const chat = { chatId: '19:c17c@thread.v2', topic: 'Voice agent automated PR review' };

function textResult(payload: unknown) {
  return {
    content: [
      { type: 'text', text: JSON.stringify(payload) },
      { type: 'text', text: 'CorrelationId: 4f42, TimeStamp: 2026-12-15_06:57:01' },
    ],
    isError: false,
  };
}

test('buildReviewRequestHtml posts the link the way Teams shows a pasted PR, escaped', () => {
  assert.equal(
    buildReviewRequestHtml(ADO_PR),
    '<p><a href="https://dev.azure.com/msdata/Vienna/_git/vienna/pullrequest/2465805">Pull Request 2465805</a>: feat(voice): connect &lt;GPT Live&gt; &amp; WebRTC</p>',
  );
  assert.equal(
    buildReviewRequestHtml({ url: 'https://github.com/acme/codey/pull/7', platform: 'github', number: 7 }),
    '<p><a href="https://github.com/acme/codey/pull/7">Pull Request 7</a></p>',
  );
});

test('buildReviewRequestHtml says when a new commit needs approval again', () => {
  assert.equal(
    buildReviewRequestHtml({ url: 'https://github.com/acme/codey/pull/7', platform: 'github', number: 7, title: 'Fix', again: true, headSha: '0123456789abcdef' }),
    '<p><a href="https://github.com/acme/codey/pull/7">Pull Request 7</a>: Fix</p><p>Updated with new commits (01234567); approval needed again.</p>',
  );
});

test('messagesMentionPr finds the PR in a pasted link or a review note, not a longer number', () => {
  const pasted = [{ body: { content: '<p><a href="https://dev.azure.com/msdata/Vienna/_git/vienna/pullrequest/2465805" rel="noreferrer">Pull Request 2465805</a></p>' } }];
  assert.equal(messagesMentionPr(pasted, ADO_PR), true);
  const reviewed = [{ body: { content: 'Reviewed vienna PR 2465805:\nhttps://dev.azure.com/msdata/Vienna/_git/Vienna/pullrequest/2465805\n' } }];
  assert.equal(messagesMentionPr(reviewed, ADO_PR), true);
  const longer = [{ body: { content: 'https://dev.azure.com/msdata/Vienna/_git/vienna/pullrequest/24658051' } }];
  assert.equal(messagesMentionPr(longer, ADO_PR), false);
  const otherRepo = [{ body: { content: 'https://dev.azure.com/msdata/Vienna/_git/other/pullrequest/2465805' } }];
  assert.equal(messagesMentionPr(otherRepo, ADO_PR), false);
  const github = { url: 'https://github.com/acme/codey/pull/7', platform: 'github' as const, number: 7 };
  assert.equal(messagesMentionPr([{ body: { content: 'see https://github.com/Acme/Codey/pull/7.' } }], github), true);
  assert.equal(messagesMentionPr(null, ADO_PR), false);
});

test('readToolData unwraps Agency text, rawResponse wrappers and reports tool errors', () => {
  assert.deepEqual(readToolData('ListChats', textResult({ chats: [] })), { chats: [] });
  assert.deepEqual(
    readToolData('SendMessageToChat', textResult({ rawResponse: JSON.stringify({ id: '1797' }) })),
    { id: '1797' },
  );
  assert.throws(
    () => readToolData('ListChats', { content: [{ type: 'text', text: 'HTTP 429 Too Many Requests' }], isError: true }),
    /ListChats failed: HTTP 429/,
  );
  assert.throws(() => readToolData('ListChats', textResult({ error: { code: 'Forbidden' } })), /Forbidden/);
});

test('requestReview posts the PR as HTML unless the chat already links it', async () => {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  let recent: unknown[] = [];
  const callTool = async (name: string, args: Record<string, unknown>) => {
    calls.push({ name, args });
    if (name === 'ListChatMessages') return { messages: recent };
    return { id: '1797316759572' };
  };

  const sent = await teamsReviewService.requestReview(chat, ADO_PR, callTool);
  assert.deepEqual(sent, {
    state: 'sent',
    messageId: '1797316759572',
    messageUrl: teamsMessageUrl(chat.chatId, '1797316759572'),
  });
  assert.deepEqual(calls.map((call) => call.name), ['ListChatMessages', 'SendMessageToChat']);
  assert.equal(calls[1]!.args.contentType, 'html');
  assert.equal(calls[1]!.args.chatId, chat.chatId);
  assert.equal(calls[1]!.args.content, buildReviewRequestHtml(ADO_PR));

  calls.length = 0;
  recent = [{ body: { content: `<a href="${ADO_PR.url}">Pull Request 2465805</a>` } }];
  assert.deepEqual(await teamsReviewService.requestReview(chat, ADO_PR, callTool), { state: 'already_posted' });
  assert.deepEqual(calls.map((call) => call.name), ['ListChatMessages']);

  // Asking again after new commits posts even though the chat links the PR already.
  calls.length = 0;
  const again = await teamsReviewService.requestReview(chat, { ...ADO_PR, again: true, headSha: 'abcdef0123' }, callTool);
  assert.equal(again.state, 'sent');
  assert.deepEqual(calls.map((call) => call.name), ['SendMessageToChat']);

  // Reading the chat can be throttled; the post still goes out.
  calls.length = 0;
  const throttled = async (name: string, args: Record<string, unknown>) => {
    calls.push({ name, args });
    if (name === 'ListChatMessages') throw new Error('ListChatMessages failed: HTTP 429');
    return { id: 42 };
  };
  const afterThrottle = await teamsReviewService.requestReview(chat, ADO_PR, throttled);
  assert.equal(afterThrottle.state, 'sent');
  assert.deepEqual(calls.map((call) => call.name), ['ListChatMessages', 'SendMessageToChat']);
});

test('findChats prefers the chat whose name matches exactly', async () => {
  const callTool = async () => ({
    chats: [
      { id: '19:a@thread.v2', topic: 'Voice agent automated PR review (old)' },
      { id: '19:b@thread.v2', topic: 'voice agent automated PR review' },
      { id: 'not-a-chat', topic: 'Voice agent automated PR review' },
    ],
  });
  assert.deepEqual(await teamsReviewService.findChats('Voice agent automated PR review', callTool), [
    { chatId: '19:b@thread.v2', topic: 'voice agent automated PR review' },
  ]);
  assert.deepEqual(await teamsReviewService.findChats('Voice agent', callTool), [
    { chatId: '19:a@thread.v2', topic: 'Voice agent automated PR review (old)' },
    { chatId: '19:b@thread.v2', topic: 'voice agent automated PR review' },
  ]);
  assert.deepEqual(await teamsReviewService.findChats('  ', callTool), []);
});

test('agencyExecutableCandidates looks where Agency installs per platform', () => {
  const linux = agencyExecutableCandidates({ env: { PATH: '/usr/bin:relative' }, platform: 'linux', home: '/home/u' });
  assert.equal(linux[0], '/home/u/.config/agency/CurrentVersion/agency');
  assert.ok(linux.includes('/usr/bin/agency'));
  assert.ok(!linux.some((candidate) => candidate.startsWith('relative')));

  const windows = agencyExecutableCandidates({
    env: { APPDATA: 'C:\\Users\\u\\AppData\\Roaming', Path: 'C:\\Tools' },
    platform: 'win32',
    home: 'C:\\Users\\u',
  });
  assert.equal(windows[0], 'C:\\Users\\u\\AppData\\Roaming\\agency\\CurrentVersion\\agency.exe');
  assert.ok(windows.includes('C:\\Tools\\agency.exe'));

  const explicit = agencyExecutableCandidates({ env: { CODEY_AGENCY_PATH: '/opt/agency/agency' }, platform: 'darwin', home: '/Users/u' });
  assert.equal(explicit[0], '/opt/agency/agency');
});

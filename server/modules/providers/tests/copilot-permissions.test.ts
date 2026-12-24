import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { PermissionRequest } from '@microsoft/copilot-sdk';

import {
  approvesCopilotRequest, createCopilotPromptBoard, describeCopilotRequest, toCopilotDecision,
} from '@/modules/providers/list/copilot/copilot-permissions.service.js';
import type { CopilotApprovalPolicy } from '@/modules/providers/list/copilot/copilot-permissions.service.js';
import { mapCopilotToolCall } from '@/modules/providers/list/copilot/copilot-tools.service.js';

const WORKSPACE = path.resolve('/ws/project');
const SESSION = path.resolve('/home/me/.copilot/session-state/3e475a0d-08a7-4f89-8089-7b8edbf118f7');
const UPLOADS = path.resolve('/home/me/.cloudcli/assets');
const inWorkspace = (...names: string[]) => path.join(WORKSPACE, ...names);

const policy = (fields: Partial<CopilotApprovalPolicy> = {}): CopilotApprovalPolicy => (
  { cwd: WORKSPACE, sessionDirectory: SESSION, readableRoots: [UPLOADS], approveReads: true, approveEdits: false, ...fields }
);
const read = (file: string, fields = {}) => ({ kind: 'read', intention: 'Read file', path: file, ...fields }) as PermissionRequest;
const write = (fileName: string, fields = {}) => (
  { kind: 'write', intention: 'Edit file', fileName, diff: '--- a\n+++ b', canOfferSessionApproval: true, ...fields }
) as PermissionRequest;
const shell = (fullCommandText: string, commands: Array<[string, boolean]>, fields = {}) => ({
  kind: 'shell', intention: 'Run it', fullCommandText, commands: commands.map(([identifier, readOnly]) => ({ identifier, readOnly })),
  possiblePaths: [], possibleUrls: [], hasWriteFileRedirection: false, canOfferSessionApproval: true, ...fields,
}) as PermissionRequest;

const approved = (request: PermissionRequest, fields?: Partial<CopilotApprovalPolicy>) => approvesCopilotRequest(request, policy(fields));

test('looking around the workspace is never asked about, looking elsewhere is', () => {
  assert.equal(approved(read(WORKSPACE)), true);
  assert.equal(approved(read(inWorkspace('src', 'a.ts'))), true);
  assert.equal(approved(read('src/a.ts')), true);
  assert.equal(approved(read(path.join(SESSION, 'plan.md'))), true);
  assert.equal(approved(read(path.join(UPLOADS, 'red.png'))), true);
  // Copilot parks long tool output there and tells the model to read it.
  assert.equal(approved(read(path.join(os.tmpdir(), '1798108705587-copilot-tool-output-a1b2.txt'))), true);

  assert.equal(approved(read('../other/secret')), false);
  assert.equal(approved(read(`${WORKSPACE}-private/a.ts`)), false, 'a sibling that starts the same');
  assert.equal(approved(read(path.join(os.tmpdir(), 'notes.txt'))), false);
  assert.equal(approved(read(path.join(os.tmpdir(), 'x', '1-copilot-tool-output-a.txt'))), false);
  assert.equal(approved(read(inWorkspace('link'), { resolvedPath: path.resolve('/etc/shadow') })), false, 'a link out of the workspace');
  assert.equal(approved(read(inWorkspace('a.ts')), { approveReads: false }), false);
});

test('edits are asked about until the user accepts them, and then only inside the workspace', () => {
  assert.equal(approved(write(inWorkspace('a.ts'))), false);
  assert.equal(approved(write(inWorkspace('a.ts')), { approveEdits: true }), true);
  assert.equal(approved(write(path.resolve('/etc/hosts')), { approveEdits: true }), false);
  assert.equal(approved(write(inWorkspace('link'), { resolvedPath: path.resolve('/etc/hosts') }), { approveEdits: true }), false);
  // The plan it writes in plan mode is Copilot's own file.
  assert.equal(approved(write(path.join(SESSION, 'plan.md'))), true);
});

test('a command runs unasked only when every part of it just reads the workspace', () => {
  assert.equal(approved(shell('cat a.ts | sort', [['cat', true], ['sort', true]], { possiblePaths: ['a.ts'] })), true);
  assert.equal(approved(shell('cat a.ts && rm a.ts', [['cat', true], ['rm', false]])), false);
  assert.equal(approved(shell('cat a.ts > b.ts', [['cat', true]], { hasWriteFileRedirection: true })), false);
  assert.equal(approved(shell('cat /etc/shadow', [['cat', true]], { possiblePaths: ['/etc/shadow'] })), false);
  assert.equal(approved(shell('cat link', [['cat', true]], { possiblePaths: ['link'], resolvedPaths: { link: '/etc/shadow' } })), false);
  assert.equal(approved(shell('curl x', [['curl', true]], { possibleUrls: [{ url: 'https://example.com' }] })), false);
  assert.equal(approved(shell('cat a.ts', [['cat', true]], { warning: 'This looks risky.' })), false);
  assert.equal(approved(shell('$(what)', [])), false, 'a command nobody could take apart');
  assert.equal(approved(shell('touch a.ts', [['touch', false]]), { approveEdits: true }), false, 'accepting edits is not accepting commands');
});

test('what a policy or the sandbox wants a person for always reaches one', () => {
  assert.equal(approved(read(inWorkspace('a.ts'), { managedApprovalRequired: true })), false);
  assert.equal(approved(write(inWorkspace('a.ts'), { requestSandboxBypass: true }), { approveEdits: true }), false);
  assert.equal(approved({ kind: 'mcp', serverName: 'probe', toolName: 'probe-whoami', toolTitle: 'whoami', readOnly: true } as PermissionRequest, { approveEdits: true }), false);
  assert.equal(approved({ kind: 'url', intention: 'Fetch', url: 'https://example.com' } as PermissionRequest), false);
});

/** What Copilot is told when the user picks "allow for this session" on a request. */
const remembered = (request: PermissionRequest) => {
  const { sessionApproval, context } = describeCopilotRequest(request, []);
  return { answer: toCopilotDecision({ allow: true, rememberEntry: true }, sessionApproval), always: context.always, canRemember: context.canRemember };
};

test('"allow for this session" sends the narrowest rule Copilot has for the request', () => {
  assert.deepEqual(remembered(shell('git add . && git commit && rm x', [['git', false], ['git', false], ['rm', false]])), {
    answer: { kind: 'approve-for-session', approval: { kind: 'commands', commandIdentifiers: ['git', 'rm'] } }, always: ['git', 'rm'], canRemember: undefined,
  });
  assert.deepEqual(remembered(write(inWorkspace('a.ts'))).answer, { kind: 'approve-for-session', approval: { kind: 'write' } });
  assert.deepEqual(remembered(read('/etc/hosts')).answer, { kind: 'approve-for-session', approval: { kind: 'read' } });
  // The model sees `<server>-<tool>`, the rule is about `<tool>`.
  assert.deepEqual(remembered({ kind: 'mcp', serverName: 'probe', toolName: 'probe-whoami', toolTitle: 'whoami', args: {}, readOnly: false } as PermissionRequest).answer,
    { kind: 'approve-for-session', approval: { kind: 'mcp', serverName: 'probe', toolName: 'whoami' } });
  assert.deepEqual(remembered({ kind: 'url', intention: 'Fetch', url: 'https://docs.example.com/a?b' } as PermissionRequest).answer, { kind: 'approve-for-session', domain: 'docs.example.com' });
});

test('what Copilot will not remember is not offered, and is approved once even if it was asked for', () => {
  for (const request of [
    shell('sleep 20', [['sleep', false]], { canOfferSessionApproval: false }), write(inWorkspace('a.ts'), { canOfferSessionApproval: false }),
    { kind: 'url', intention: 'Fetch', url: 'not a url' } as PermissionRequest, { kind: 'memory', subject: 's', fact: 'f', reason: 'r' } as unknown as PermissionRequest,
  ]) {
    assert.deepEqual(remembered(request), { answer: { kind: 'approve-once' }, always: undefined, canRemember: false });
  }
});

test('a plain yes counts once, a no carries what the user said, no answer is not a no', () => {
  const { sessionApproval } = describeCopilotRequest(write(inWorkspace('a.ts')), []);
  assert.deepEqual(toCopilotDecision({ allow: true }, sessionApproval), { kind: 'approve-once' });
  assert.deepEqual(toCopilotDecision({ allow: false, message: 'Do not delete anything.' }, sessionApproval), { kind: 'reject', feedback: 'Do not delete anything.' });
  assert.deepEqual(toCopilotDecision({ allow: false }, sessionApproval), { kind: 'reject' });
  assert.deepEqual(toCopilotDecision(null, sessionApproval), { kind: 'user-not-available' });
});

const patch = (...files: string[]) => mapCopilotToolCall({
  toolCallId: 'call_1', toolName: 'apply_patch',
  arguments: ['*** Begin Patch', ...files.flatMap((file) => [`*** Update File: ${file}`, '@@', `-old ${file}`, `+new ${file}`]), '*** End Patch'].join('\n'),
});

test('an approval shows the very change it is about', () => {
  const card = describeCopilotRequest(write(inWorkspace('src', 'b.ts')), patch('src/a.ts', 'src/b.ts'));
  assert.deepEqual([card.toolName, card.input], ['Edit', { file_path: 'src/b.ts', old_string: 'old src/b.ts', new_string: 'new src/b.ts' }]);
  assert.deepEqual(card.context.patterns, [inWorkspace('src', 'b.ts')]);
  // Without a card for the call, Copilot's own diff is what there is to show.
  assert.deepEqual(describeCopilotRequest(write(inWorkspace('b.ts')), []).input, { file_path: inWorkspace('b.ts'), diff: '--- a\n+++ b' });
  const command = describeCopilotRequest(shell('npm test', [['npm', false]]), mapCopilotToolCall({ toolCallId: 'call_1', toolName: 'bash', arguments: { command: 'npm test', description: 'Test' } }));
  assert.deepEqual([command.toolName, command.input], ['Bash', { command: 'npm test', description: 'Test' }]);
});

test('an approval never shows another file\'s change', () => {
  const shown = (file: string, files: string[]) => describeCopilotRequest(write(file), patch(...files)).input as { file_path: string; new_string?: string; diff?: string };
  assert.equal(shown(inWorkspace('lib', 'index.ts'), ['src/index.ts', 'lib/index.ts']).new_string, 'new lib/index.ts', 'files of the same name');
  assert.equal(shown(inWorkspace('src', 'index.ts'), ['index.ts', 'src/index.ts']).new_string, 'new src/index.ts');
  assert.equal(shown(inWorkspace('src', 'index.ts'), [inWorkspace('src', 'index.ts')]).new_string, `new ${inWorkspace('src', 'index.ts')}`);
  // Where a patch moves a file to has no card of its own.
  assert.deepEqual(shown(inWorkspace('src', 'renamed.ts'), ['src/index.ts']), { file_path: inWorkspace('src', 'renamed.ts'), diff: '--- a\n+++ b' });
  assert.equal(shown(inWorkspace('myindex.ts'), ['index.ts']).diff, '--- a\n+++ b', 'a name that only ends the same');
});

test('a prompt is answered once, by its ID alone, and withdrawn only with its own session', async () => {
  const board = createCopilotPromptBoard();
  const log: string[] = [];
  const ask = (sessionId: string) => {
    let id = '';
    const answer = board.ask(sessionId, { toolName: 'Bash', input: { command: 'x' } }, {
      asked: ({ requestId }) => { id = requestId; }, answered: () => { log.push(`${sessionId} answered`); }, cancelled: (_id, reason) => { log.push(`${sessionId} ${reason}`); },
    });
    return { id, answer };
  };
  const [first, second, other] = [ask('one'), ask('one'), ask('two')];
  assert.deepEqual(board.list('one').map((prompt) => [prompt.requestId, prompt.toolName]), [[first.id, 'Bash'], [second.id, 'Bash']]);
  board.answer(first.id, { allow: true });
  board.answer(first.id, { allow: false });
  board.answer('unknown', { allow: true });
  assert.deepEqual(await first.answer, { allow: true });
  board.withdraw('one', 'aborted');
  assert.equal(await second.answer, null);
  assert.deepEqual([board.isWaiting('one'), board.isWaiting('two')], [false, true]);
  board.withdraw('two', 'cancelled');
  assert.equal(await other.answer, null);
  assert.deepEqual(log, ['one answered', 'one aborted', 'two cancelled']);
});

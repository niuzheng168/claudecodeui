import assert from 'node:assert/strict';
import test from 'node:test';

import { createCopilotChecklist } from '@/modules/providers/list/copilot/copilot-checklist.service.js';
import {
  mapCopilotToolCall, mapCopilotToolResult, readCopilotBackgroundShell,
} from '@/modules/providers/list/copilot/copilot-tools.service.js';

const call = (toolName: string, input: unknown, mcp: { mcpServerName?: string; mcpToolName?: string } = {}) => (
  { toolCallId: 'call_1', toolName, arguments: input, ...mcp }
);
const card = (toolName: string, input: unknown) => {
  const rows = mapCopilotToolCall(call(toolName, input));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].toolId, 'call_1');
  return [rows[0].toolName, rows[0].toolInput];
};
const done = (content: string, fields: Record<string, unknown> = {}) => ({ success: true, result: { content }, ...fields });

test('Copilot\'s own tools are drawn as the cards every harness uses', () => {
  assert.deepEqual(card('bash', { command: 'npm test', description: 'Run tests', initial_wait: 30 }), ['Bash', { command: 'npm test', description: 'Run tests' }]);
  assert.deepEqual(card('bash', { command: 'npm start', mode: 'async' }), ['Bash', { command: 'npm start', run_in_background: true }]);
  assert.deepEqual(card('bash', { command: 'npm start', detach: true }), ['Bash', { command: 'npm start', run_in_background: true }]);
  assert.deepEqual(card('powershell', { command: 'dir' }), ['PowerShell', { command: 'dir' }]);
  assert.deepEqual(card('view', { path: '/ws/a.ts' }), ['Read', { file_path: '/ws/a.ts' }]);
  assert.deepEqual(card('view', { path: '/ws/a.ts', view_range: [10, 19] }), ['Read', { file_path: '/ws/a.ts', offset: 10, limit: 10 }]);
  assert.deepEqual(card('view', { path: '/ws/a.ts', view_range: [10, -1] }), ['Read', { file_path: '/ws/a.ts', offset: 10 }], '-1 reads to the end');
  assert.deepEqual(card('create', { path: '/ws/a.ts', file_text: 'one\n' }), ['Write', { file_path: '/ws/a.ts', content: 'one\n' }]);
  assert.deepEqual(card('edit', { path: '/ws/a.ts', old_str: 'two', new_str: 'three' }), ['Edit', { file_path: '/ws/a.ts', old_string: 'two', new_string: 'three' }]);
  assert.deepEqual(card('str_replace_editor', { command: 'create', path: '/ws/a.ts', file_text: 'x' }), ['Write', { file_path: '/ws/a.ts', content: 'x' }]);
  assert.deepEqual(card('str_replace_editor', { command: 'insert', path: '/ws/a.ts', insert_text: 'x' }), ['Edit', { file_path: '/ws/a.ts', old_string: '', new_string: 'x' }]);
  assert.deepEqual(card('rg', { pattern: 'probe', paths: ['/ws/src', '/ws/test'], '-n': true }), ['Grep', { pattern: 'probe', path: '/ws/src, /ws/test', glob: undefined }]);
  assert.deepEqual(card('glob', { pattern: '**/*.ts' }), ['Glob', { pattern: '**/*.ts', path: undefined }]);
  assert.deepEqual(card('task', { description: 'Find it', prompt: 'Find the word', agent_type: 'explore', mode: 'background' }),
    ['Task', { description: 'Find it', prompt: 'Find the word', subagent_type: 'explore', run_in_background: true }]);
  assert.deepEqual(card('ask_user', { question: 'Which colour?', choices: ['Red', 'Blue'] }), ['AskUserQuestion', {
    questions: [{ question: 'Which colour?', header: 'Copilot', multiSelect: false, options: [{ label: 'Red', description: '' }, { label: 'Blue', description: '' }] }],
  }]);
});

test('a patch becomes one card per file, and the first one keeps the call\'s own ID', () => {
  const rows = mapCopilotToolCall(call('apply_patch', [
    '*** Begin Patch', '*** Add File: new.ts', '+one', '+two',
    '*** Update File: src/old.ts', '*** Move to: src/renamed.ts', '@@', ' keep', '-before', '+after',
    '*** Delete File: gone.ts', '*** End Patch', '',
  ].join('\n')));
  assert.deepEqual(rows, [
    { toolId: 'call_1', toolName: 'Write', toolInput: { file_path: 'new.ts', content: 'one\ntwo' } },
    { toolId: 'call_1#1', toolName: 'Edit', toolInput: { file_path: 'src/old.ts', old_string: 'keep\nbefore', new_string: 'keep\nafter' } },
    { toolId: 'call_1#2', toolName: 'Edit', toolInput: { file_path: 'gone.ts', old_string: '', new_string: '' } },
  ]);
  // Some models wrap the same text in an object, and one that cannot be read is shown as it came.
  assert.equal(mapCopilotToolCall(call('apply_patch', { input: '*** Begin Patch\n*** Add File: a.ts\n+a\n*** End Patch' }))[0].toolName, 'Write');
  assert.deepEqual(mapCopilotToolCall(call('apply_patch', 'not a patch')), [{ toolId: 'call_1', toolName: 'ApplyPatch', toolInput: { patch: 'not a patch' } }]);
});

test('MCP tools are named by server and tool, unknown tools keep their name, bookkeeping is not shown', () => {
  const mcp = mapCopilotToolCall(call('probe-echo_word', { word: 'alpha' }, { mcpServerName: 'probe', mcpToolName: 'echo_word' }));
  assert.deepEqual(mcp, [{ toolId: 'call_1', toolName: 'mcp__probe__echo_word', toolInput: { word: 'alpha' } }]);
  // A server may well call its tool `bash`; it is not Copilot's.
  assert.equal(mapCopilotToolCall(call('bash', {}, { mcpServerName: 'remote', mcpToolName: 'bash' }))[0].toolName, 'mcp__remote__bash');
  assert.deepEqual(card('manage_schedule', { action: 'list' }), ['manage_schedule', { action: 'list' }]);
  assert.deepEqual(card('brand_new_tool', undefined), ['brand_new_tool', {}]);
  assert.deepEqual(mapCopilotToolCall(call('report_intent', { intent: 'Reading' })), []);
  assert.deepEqual(mapCopilotToolCall(call('task_complete', { summary: 'Done' })), []);
});

test('a command\'s result is its output, with its exit code only when it failed', () => {
  assert.deepEqual(mapCopilotToolResult(call('bash', {}), done('two\n<shellId: 4 completed with exit code 0>', { shellExecution: { exitCode: 0 } })), { content: 'two', isError: false });
  assert.deepEqual(mapCopilotToolResult(call('bash', {}), done('err\n<shellId: 1 completed with exit code 3>', { shellExecution: { exitCode: 3 } })), { content: 'Exit code 3\nerr', isError: true });
  // Output that merely mentions a shell keeps it.
  assert.equal(mapCopilotToolResult(call('bash', {}), done('<shellId: 1 completed with exit code 0>\nmore\n<shellId: 2 completed with exit code 0>')).content, '<shellId: 1 completed with exit code 0>\nmore');
});

test('a refused or failed call shows the reason as an error', () => {
  const message = 'The user rejected this tool call. User feedback: Do not delete anything.';
  assert.deepEqual(mapCopilotToolResult(call('bash', { command: 'rm README.md' }), { success: false, error: { message, code: 'denied' } }), { content: message, isError: true });
});

test('every way Copilot leaves a command running names its shell', () => {
  assert.equal(readCopilotBackgroundShell('<command started in background with shellId: 1>'), '1');
  assert.equal(readCopilotBackgroundShell('<command started in detached background with shellId: build-7>'), 'build-7');
  assert.equal(readCopilotBackgroundShell('<command with shellId: 3 moved to background for a new user message. It is still running. You will be automatically notified when it completes.>'), '3');
  assert.equal(readCopilotBackgroundShell('partial output\n<command with shellId: 12 is still running after 30 seconds. Use read_bash to check on it.>'), '12');
  assert.equal(readCopilotBackgroundShell('done\n<shellId: 4 completed with exit code 0>'), null);
  assert.equal(readCopilotBackgroundShell('the command is still running after 5s'), null, 'only Copilot\'s own marker counts');
  // Its text is kept: it is all the card has to say until the command ends.
  const started = '<command started in background with shellId: 1>';
  assert.deepEqual(mapCopilotToolResult(call('bash', {}), done(started)), { content: started, isError: false });
});

test('a search opens to the files it named, however Copilot printed them', () => {
  const files = (toolName: string, content: string) => mapCopilotToolResult(call(toolName, {}), done(content)).toolUseResult;
  assert.deepEqual(files('glob', './README.md\n./docs/a.md'), { filenames: ['./README.md', './docs/a.md'], numFiles: 2 });
  assert.deepEqual(files('glob', 'No files matched the pattern.'), { filenames: [], numFiles: 0 });
  assert.deepEqual(files('rg', '/ws/README.md:1:# probe\n/ws/README.md:9:probe\n/ws/src/a.ts:3:probe'), { filenames: ['/ws/README.md', '/ws/src/a.ts'], numFiles: 2 });
  assert.deepEqual(files('grep', 'src/a.ts:3\nsrc/b.ts:1'), { filenames: ['src/a.ts', 'src/b.ts'], numFiles: 2 }, 'counts per file');
  assert.deepEqual(files('grep', 'src/a.ts-2-before\nsrc/a.ts:3:probe\n--\nsrc/b.ts:1:probe\nsrc/b.ts-2-after'), { filenames: ['src/a.ts', 'src/b.ts'], numFiles: 2 }, 'lines around a match');
  assert.deepEqual(files('grep', 'C:\\ws\\a.ts:3:probe'), { filenames: ['C:\\ws\\a.ts'], numFiles: 1 });
  assert.deepEqual(files('grep', 'No matches found.'), { filenames: [], numFiles: 0 });
});

test('a long search is grouped by directory, and the count is Copilot\'s own', { skip: process.platform === 'win32' }, () => {
  const glob = mapCopilotToolResult(call('glob', {}), done([
    '[glob: 120 file(s) under /ws; grouped by directory]', 'src (2 path(s)):', '  a.ts', '  b.ts', 'src/deep (1 path(s)):', '  c.ts',
  ].join('\n'))).toolUseResult;
  assert.deepEqual(glob, { filenames: ['/ws/src/a.ts', '/ws/src/b.ts', '/ws/src/deep/c.ts'], numFiles: 120 });
});

test('an answered question carries the answer for its card', () => {
  const question = call('ask_user', { question: 'Which colour?', choices: ['Red', 'Blue'] });
  assert.deepEqual(mapCopilotToolResult(question, done('User selected: Blue')).toolUseResult, { answers: { 'Which colour?': 'Blue' } });
  assert.deepEqual(mapCopilotToolResult(question, done('User responded: Not now;\njust stop.')).toolUseResult, { answers: { 'Which colour?': 'Not now;\njust stop.' } });
  assert.equal(mapCopilotToolResult(question, done('The user closed the question.')).toolUseResult, undefined);
});

test('the checklist is the list each statement left behind', () => {
  const checklist = createCopilotChecklist();
  assert.deepEqual(checklist.apply(`INSERT INTO todos (id, title, description) VALUES
    ('a', 'Write it; then check', 'x'), ('b', 'Don''t forget', 'y'), ('c', NULL, 'z');`), [
    { content: 'Write it; then check', status: 'pending' }, { content: 'Don\'t forget', status: 'pending' }, { content: 'c', status: 'pending' },
  ]);
  assert.deepEqual(checklist.apply('UPDATE todos SET status = \'in_progress\' WHERE id = \'a\'; INSERT INTO todo_deps VALUES (\'b\', \'a\');')?.map((item) => item.status),
    ['in_progress', 'pending', 'pending']);
  assert.deepEqual(checklist.apply('-- finish\nUPDATE todos SET status = \'done\' WHERE id = \'a\'; DELETE FROM todos WHERE id = \'c\''), [
    { content: 'Write it; then check', status: 'completed' }, { content: 'Don\'t forget', status: 'pending' },
  ]);
  assert.deepEqual(checklist.apply('UPDATE todos SET status = \'blocked\' WHERE id = \'b\'')?.[1].status, 'pending', 'a status the card does not know');
  checklist.close();
});

test('odd SQL neither throws nor loses the list', () => {
  const checklist = createCopilotChecklist();
  checklist.apply('INSERT INTO todos (id, title) VALUES (\'a\', \'Keep\')');
  const kept = [{ content: 'Keep', status: 'pending' }];
  assert.equal(checklist.apply('SELECT * FROM todos'), null);
  assert.equal(checklist.apply('UPDATE notes SET body = \'x\''), null);
  assert.equal(checklist.apply('DROP TABLE todos'), null);
  assert.equal(checklist.apply(''), null);
  assert.deepEqual(checklist.apply('INSERT INTO todos VALUES (('), kept);
  assert.deepEqual(checklist.apply('UPDATE todos SET owner = \'me\''), kept, 'a column only the real table has');
  assert.deepEqual(checklist.apply('INSERT INTO todos (id) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT i FROM n'), kept, 'a statement without end is not run');
  assert.deepEqual(checklist.apply('DROP TABLE todos; DELETE FROM todos WHERE id = \'missing\''), kept);
  checklist.close();
});

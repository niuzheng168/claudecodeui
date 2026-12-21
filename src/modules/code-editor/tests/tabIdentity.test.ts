import assert from 'node:assert/strict';

import { test } from 'vitest';

import {
  buildEditorTabId,
  extractFileName,
  isSameFileScope,
  normalizeRootKey,
  normalizeTabPath,
} from '@/modules/code-editor/utils/tabIdentity';

test('normalizeRootKey maps nodeId and /cloudcli/<id>/ or /machines/<id>/ to the same canonical key', () => {
  assert.equal(normalizeRootKey('node-alpha'), 'node-alpha');
  assert.equal(normalizeRootKey(undefined, '/cloudcli/node-alpha/'), 'node-alpha');
  assert.equal(normalizeRootKey(undefined, '/cloudcli/node-alpha'), 'node-alpha');
  assert.equal(normalizeRootKey(undefined, '/machines/node-alpha/'), 'node-alpha');
  assert.equal(normalizeRootKey(undefined, '/custom/prefix'), 'base:/custom/prefix/');
  assert.equal(normalizeRootKey(undefined, undefined), 'standalone');
  assert.equal(normalizeRootKey('node-alpha', '/cloudcli/node-beta/', 'explicit-root'), 'explicit-root');
});

test('normalizeTabPath handles POSIX case sensitivity, Windows case insensitivity, and UNC paths', () => {
  assert.equal(normalizeTabPath('  /repo//src/App.tsx/  '), '/repo/src/App.tsx');
  assert.notEqual(normalizeTabPath('/repo/App.tsx'), normalizeTabPath('/repo/app.tsx'));
  assert.equal(normalizeTabPath('C:\\Users\\Dev\\Repo\\Index.ts'), 'c:/users/dev/repo/index.ts');
  assert.equal(normalizeTabPath('c:/users/dev/repo/index.ts/'), 'c:/users/dev/repo/index.ts');
  assert.equal(normalizeTabPath('C:\\'), 'c:/');
  assert.equal(normalizeTabPath('\\\\Server\\Share\\Dir\\File.ts'), '//server/share/dir/file.ts');
});

test('buildEditorTabId uses collision-proof JSON 4-tuple and separates file vs diff modes', () => {
  const fileId = buildEditorTabId({
    nodeId: 'node-1',
    projectId: 'p1',
    filePath: '/repo/a::b/index.ts',
    mode: 'file',
  });
  const gatewayFileId = buildEditorTabId({
    fileApiBasePath: '/cloudcli/node-1/',
    projectId: 'p1',
    filePath: '/repo/a::b/index.ts',
    mode: 'file',
  });
  const diffId = buildEditorTabId({
    nodeId: 'node-1',
    projectId: 'p1',
    filePath: '/repo/a::b/index.ts',
    mode: 'diff',
  });
  const otherProjectId = buildEditorTabId({
    nodeId: 'node-1',
    projectId: 'p2',
    filePath: '/repo/a::b/index.ts',
    mode: 'file',
  });

  assert.equal(fileId, gatewayFileId);
  assert.notEqual(fileId, diffId);
  assert.notEqual(fileId, otherProjectId);
  assert.deepEqual(JSON.parse(fileId), ['node-1', 'p1', '/repo/a::b/index.ts', 'file']);
});

test('isSameFileScope isolates rename/delete notifications across roots and projects', () => {
  const tab = {
    file: {
      name: 'a.ts',
      path: '/repo/a.ts',
      projectId: 'p1',
      fileApiBasePath: '/cloudcli/node-a/',
    },
  };

  assert.equal(isSameFileScope(tab), true);
  assert.equal(isSameFileScope(tab, { nodeId: 'node-a', projectId: 'p1' }), true);
  assert.equal(isSameFileScope(tab, { fileApiBasePath: '/machines/node-a/', projectId: 'p1' }), true);
  assert.equal(isSameFileScope(tab, { nodeId: 'node-b', projectId: 'p1' }), false);
  assert.equal(isSameFileScope(tab, { nodeId: 'node-a', projectId: 'p2' }), false);
});

test('extractFileName handles both POSIX and Windows paths', () => {
  assert.equal(extractFileName('/repo/src/index.ts'), 'index.ts');
  assert.equal(extractFileName('C:\\repo\\src\\index.ts'), 'index.ts');
});

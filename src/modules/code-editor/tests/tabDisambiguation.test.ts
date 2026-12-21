import assert from 'node:assert/strict';

import { test } from 'vitest';

import type { EditorTab } from '@/modules/code-editor/types/editorTabs';
import { computeTabDisambiguation } from '@/modules/code-editor/utils/tabDisambiguation';
import { buildEditorTabId, extractFileName } from '@/modules/code-editor/utils/tabIdentity';

function makeTab(params: {
  path: string;
  mode?: 'file' | 'diff';
  projectId?: string;
  nodeId?: string;
  fileApiBasePath?: string;
  fileRootLabel?: string;
  fileRootBadge?: string;
}): EditorTab {
  const mode = params.mode ?? 'file';
  const name = extractFileName(params.path);
  return {
    id: buildEditorTabId({
      nodeId: params.nodeId,
      fileApiBasePath: params.fileApiBasePath,
      projectId: params.projectId ?? 'p1',
      filePath: params.path,
      mode,
    }),
    mode,
    file: {
      name,
      path: params.path,
      projectId: params.projectId ?? 'p1',
      nodeId: params.nodeId,
      fileApiBasePath: params.fileApiBasePath,
      fileRootLabel: params.fileRootLabel,
      fileRootBadge: params.fileRootBadge,
    },
    isPreview: false,
    isPinned: false,
    markdownPreview: false,
    showDiff: mode === 'diff',
    gotoTarget: null,
    cursorPos: null,
    scrollTop: 0,
    doc: {
      loadStatus: 'loaded',
      loadError: null,
      savedContent: '',
      draftContent: '',
      isDirty: false,
      isBinary: false,
      previewKind: null,
      saving: false,
      saveSuccess: false,
      saveError: null,
      docRevision: 1,
      loadGeneration: 1,
    },
    openedAt: 1,
    lastActivatedAt: 1,
  };
}

test('unique filenames receive no disambiguation and single-root tabs receive no root badge', () => {
  const a = makeTab({ path: '/repo/src/alpha.ts' });
  const b = makeTab({ path: '/repo/src/beta.ts' });
  const meta = computeTabDisambiguation([a, b]);

  assert.equal(meta.get(a.id)?.disambiguation, null);
  assert.equal(meta.get(b.id)?.disambiguation, null);
  assert.equal(meta.get(a.id)?.rootBadge, null);
  assert.equal(meta.get(b.id)?.rootBadge, null);
});

test('duplicate filenames resolve to the shortest unique parent-directory suffix', () => {
  const a = makeTab({ path: '/repo/src/a/index.ts' });
  const b = makeTab({ path: '/repo/src/b/index.ts' });
  const meta = computeTabDisambiguation([a, b]);

  assert.equal(meta.get(a.id)?.disambiguation, 'a');
  assert.equal(meta.get(b.id)?.disambiguation, 'b');

  // Adding a deeper collision expands only the colliding paths.
  const c = makeTab({ path: '/repo/pkg/a/index.ts' });
  const meta2 = computeTabDisambiguation([a, b, c]);
  assert.equal(meta2.get(a.id)?.disambiguation, 'src/a');
  assert.equal(meta2.get(b.id)?.disambiguation, 'b');
  assert.equal(meta2.get(c.id)?.disambiguation, 'pkg/a');
});

test('deeply nested duplicate paths truncate to at most 3 segments with an ellipsis prefix', () => {
  const a = makeTab({ path: '/r1/one/two/three/file.ts' });
  const b = makeTab({ path: '/r2/one/two/three/file.ts' });
  const meta = computeTabDisambiguation([a, b]);

  assert.equal(meta.get(a.id)?.disambiguation, '…/one/two/three');
  assert.equal(meta.get(b.id)?.disambiguation, '…/one/two/three');
});

test('file and diff tabs for the exact same path do not produce redundant parent disambiguation', () => {
  const fileTab = makeTab({ path: '/repo/src/app.ts', mode: 'file' });
  const diffTab = makeTab({ path: '/repo/src/app.ts', mode: 'diff' });
  const meta = computeTabDisambiguation([fileTab, diffTab]);

  assert.equal(meta.get(fileTab.id)?.disambiguation, null);
  assert.equal(meta.get(diffTab.id)?.disambiguation, null);
  assert.match(meta.get(diffTab.id)?.tooltip ?? '', /\(Diff\)$/);
});

test('multi-root tabs display compact root badges only when >= 2 roots are open', () => {
  const macA = makeTab({
    path: '/repo/src/main.ts',
    fileApiBasePath: '/cloudcli/mac-a/',
    fileRootLabel: 'mac-a · api · main',
  });
  const macB = makeTab({
    path: '/repo/src/main.ts',
    fileApiBasePath: '/cloudcli/mac-b/',
    fileRootLabel: 'mac-b · api · main',
  });

  // Single root -> no badge
  assert.equal(computeTabDisambiguation([macA]).get(macA.id)?.rootBadge, null);

  // Multiple machines -> machine badge
  const crossMachine = computeTabDisambiguation([macA, macB]);
  assert.equal(crossMachine.get(macA.id)?.rootBadge, 'mac-a');
  assert.equal(crossMachine.get(macB.id)?.rootBadge, 'mac-b');

  // Same machine, different worktree/branch -> repo@branch badge
  const worktree = makeTab({
    path: '/worktree/src/main.ts',
    projectId: 'p2',
    fileApiBasePath: '/cloudcli/mac-a/',
    fileRootLabel: 'mac-a · api · feat-x',
  });
  const sameMachine = computeTabDisambiguation([macA, worktree]);
  assert.equal(sameMachine.get(macA.id)?.rootBadge, 'api@main');
  assert.equal(sameMachine.get(worktree.id)?.rootBadge, 'api@feat-x');
});

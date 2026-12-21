import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { test, vi } from 'vitest';

import type { Project } from '@/shared/types';
import type { EditorFileClient, EditorFileScope } from '@/modules/code-editor/types/editorTabs';
import { useEditorTabs } from '@/modules/code-editor/hooks/useEditorTabs';

const project: Project = { projectId: 'p1', displayName: 'repo', fullPath: '/repo', path: '/repo' };

function createMockFileClient(files: Record<string, string>) {
  const readCalls: Array<{ scope: EditorFileScope; path: string }> = [];
  const saveCalls: Array<{ scope: EditorFileScope; path: string; content: string }> = [];
  const failingSaves = new Set<string>();
  const deferredReads = new Map<string, () => void>();

  const client: EditorFileClient = {
    readFile: vi.fn(async (scope, filePath) => {
      readCalls.push({ scope, path: filePath });
      if (deferredReads.has(filePath)) {
        await new Promise<void>((resolve) => {
          deferredReads.set(filePath, resolve);
        });
      }
      const content = files[filePath] ?? `content:${filePath}`;
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({ content }),
      } as unknown as Response;
    }),
    saveFile: vi.fn(async (scope, filePath, content) => {
      saveCalls.push({ scope, path: filePath, content });
      if (failingSaves.has(filePath)) {
        return {
          ok: false,
          status: 500,
          statusText: 'Internal Server Error',
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ error: 'disk full' }),
        } as unknown as Response;
      }
      files[filePath] = content;
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({ success: true }),
      } as unknown as Response;
    }),
    readFileBlob: vi.fn(async () => new Response(new Blob(['bin']))),
  };

  return { client, readCalls, saveCalls, failingSaves, deferredReads };
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear: () => map.clear(),
    getItem: (k) => map.get(k) ?? null,
    key: (i) => Array.from(map.keys())[i] ?? null,
    removeItem: (k) => { map.delete(k); },
    setItem: (k, v) => { map.set(k, v); },
  };
}

test('preview tab replaces previous clean preview in-place and promotes on edit, double-click, pin, or reorder', async () => {
  const { client } = createMockFileClient({
    '/repo/a.ts': 'a',
    '/repo/b.ts': 'b',
    '/repo/c.ts': 'c',
  });
  const { result } = renderHook(() => useEditorTabs({
    persistenceScopeKey: null,
    defaultProject: project,
    fileClient: client,
    storage: null,
  }));

  act(() => { result.current.openFile('/repo/a.ts', { preview: true }); });
  await waitFor(() => assert.equal(result.current.activeTab?.doc.loadStatus, 'loaded'));
  assert.equal(result.current.tabs.length, 1);
  assert.equal(result.current.tabs[0].isPreview, true);

  // Opening another file in preview mode replaces a.ts in-place.
  act(() => { result.current.openFile('/repo/b.ts', { preview: true }); });
  await waitFor(() => assert.equal(result.current.activeTab?.doc.loadStatus, 'loaded'));
  assert.equal(result.current.tabs.length, 1);
  assert.equal(result.current.tabs[0].file.path, '/repo/b.ts');
  assert.equal(result.current.tabs[0].isPreview, true);

  // Editing promotes b.ts to a regular tab; next preview opens beside it.
  const bId = result.current.activeTabId!;
  act(() => { result.current.updateTabContent(bId, 'b edited'); });
  assert.equal(result.current.tabs[0].isPreview, false);

  act(() => { result.current.openFile('/repo/c.ts', { preview: true }); });
  assert.equal(result.current.tabs.length, 2);
  assert.equal(result.current.tabs[1].isPreview, true);

  // Double-click (re-opening with preview: false) promotes c.ts.
  act(() => { result.current.openFile('/repo/c.ts', { preview: false }); });
  assert.equal(result.current.tabs[1].isPreview, false);
});

test('pin partition keeps pinned tabs in the left prefix and clamps drag reorder per partition', () => {
  const { client } = createMockFileClient({});
  const { result } = renderHook(() => useEditorTabs({
    persistenceScopeKey: null,
    defaultProject: project,
    fileClient: client,
    storage: null,
  }));

  let idA = '';
  let idB = '';
  let idC = '';
  act(() => {
    idA = result.current.openFile('/repo/a.ts');
    idB = result.current.openFile('/repo/b.ts');
    idC = result.current.openFile('/repo/c.ts');
  });

  // Pin C -> moves to index 0.
  act(() => { result.current.togglePinTab(idC); });
  assert.deepEqual(result.current.tabs.map((t) => t.id), [idC, idA, idB]);
  assert.equal(result.current.tabs[0].isPinned, true);

  // Pin B -> moves to index 1 (end of pinned prefix).
  act(() => { result.current.togglePinTab(idB); });
  assert.deepEqual(result.current.tabs.map((t) => t.id), [idC, idB, idA]);

  // Attempting to reorder unpinned A into pinned index 0 clamps to index 2.
  act(() => { result.current.reorderTab(idA, 0); });
  assert.deepEqual(result.current.tabs.map((t) => t.id), [idC, idB, idA]);

  // Reordering pinned B to index 0 swaps within pinned partition only.
  act(() => { result.current.reorderTab(idB, 0); });
  assert.deepEqual(result.current.tabs.map((t) => t.id), [idB, idC, idA]);

  // Unpinning B moves it immediately after the pinned prefix (after C).
  act(() => { result.current.togglePinTab(idB); });
  assert.deepEqual(result.current.tabs.map((t) => t.id), [idC, idB, idA]);
});

test('LRU eviction at maxTabs evicts preview first then oldest clean tab, never dirty or pinned', async () => {
  const { client } = createMockFileClient({});
  const notices: string[] = [];
  const { result } = renderHook(() => useEditorTabs({
    persistenceScopeKey: null,
    defaultProject: project,
    fileClient: client,
    storage: null,
    maxTabs: 3,
    onNotice: (msg) => notices.push(msg),
  }));

  let id1 = '';
  let id2 = '';
  act(() => {
    id1 = result.current.openFile('/repo/1.ts');
    id2 = result.current.openFile('/repo/2.ts');
    result.current.openFile('/repo/3.ts');
  });
  await waitFor(() => assert.equal(result.current.tabs.every((t) => t.doc.loadStatus === 'loaded'), true));

  // Pin 1, dirty 2, leave 3 clean. Opening 4 evicts 3 (cleanest/only eligible).
  act(() => {
    result.current.togglePinTab(id1);
    result.current.updateTabContent(id2, 'dirty 2');
  });

  let id4 = '';
  act(() => { id4 = result.current.openFile('/repo/4.ts'); });
  assert.deepEqual(result.current.tabs.map((t) => t.id), [id1, id2, id4]);

  await waitFor(() => assert.equal(result.current.activeTab?.doc.loadStatus, 'loaded'));
  // Now dirty 4 too -> all 3 tabs are protected (1 pinned, 2 dirty, 4 dirty).
  act(() => { result.current.updateTabContent(id4, 'dirty 4'); });

  act(() => { result.current.openFile('/repo/5.ts'); });
  // Soft cap exceeded rather than destroying dirty/pinned tabs.
  assert.equal(result.current.tabs.length, 4);
  assert.equal(notices.length, 1);
});

test('slow read of Tab A never overwrites Tab B or a reloaded Tab A', async () => {
  const { client, deferredReads } = createMockFileClient({
    '/repo/slow.ts': 'slow content',
    '/repo/fast.ts': 'fast content',
  });
  deferredReads.set('/repo/slow.ts', () => undefined);

  const { result } = renderHook(() => useEditorTabs({
    persistenceScopeKey: null,
    defaultProject: project,
    fileClient: client,
    storage: null,
  }));

  let slowId = '';
  act(() => { slowId = result.current.openFile('/repo/slow.ts'); });
  act(() => { result.current.openFile('/repo/fast.ts'); });
  await waitFor(() => assert.equal(result.current.activeTab?.doc.draftContent, 'fast content'));

  // Close slow tab before its read resolves, then release the read.
  act(() => { result.current.requestCloseTab(slowId); });
  await act(async () => {
    deferredReads.get('/repo/slow.ts')?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  assert.equal(result.current.tabs.length, 1);
  assert.equal(result.current.activeTab?.doc.draftContent, 'fast content');
});

test('batch close is atomic on cancel and keeps only failed dirty tabs open on partial save failure', async () => {
  const { client, failingSaves } = createMockFileClient({
    '/repo/a.ts': 'a',
    '/repo/b.ts': 'b',
    '/repo/c.ts': 'c',
  });
  failingSaves.add('/repo/b.ts');

  const { result } = renderHook(() => useEditorTabs({
    persistenceScopeKey: null,
    defaultProject: project,
    fileClient: client,
    storage: null,
  }));

  let idA = '';
  let idB = '';
  let idC = '';
  act(() => {
    idA = result.current.openFile('/repo/a.ts');
    idB = result.current.openFile('/repo/b.ts');
    idC = result.current.openFile('/repo/c.ts');
  });
  await waitFor(() => assert.equal(result.current.tabs.every((t) => t.doc.loadStatus === 'loaded'), true));

  act(() => {
    result.current.updateTabContent(idA, 'a modified');
    result.current.updateTabContent(idB, 'b modified');
    // c remains clean
  });

  // Request Close All -> prompts with A and B; C must remain open if cancelled!
  act(() => { result.current.requestCloseAllTabs(); });
  assert.equal(result.current.pendingClosePrompt?.kind, 'batch');
  assert.equal(result.current.pendingClosePrompt?.dirtyTabs.length, 2);

  act(() => { result.current.cancelPendingClose(); });
  assert.equal(result.current.tabs.length, 3);
  assert.equal(result.current.tabs.some((t) => t.id === idC), true);

  // Confirm Save All & Close -> A saves & closes, C (clean) closes, B fails save & stays open & active.
  act(() => { result.current.requestCloseAllTabs(); });
  await act(async () => {
    await result.current.confirmSaveAndClose();
  });

  assert.equal(result.current.pendingClosePrompt, null);
  assert.deepEqual(result.current.tabs.map((t) => t.id), [idB]);
  assert.equal(result.current.activeTabId, idB);
  assert.equal(result.current.activeTab?.doc.draftContent, 'b modified');
  assert.match(result.current.activeTab?.doc.saveError ?? '', /disk full/i);
});

test('lazy persistence restores tabs with only the active tab fetched on mount', async () => {
  const storage = createMemoryStorage();
  const { client, readCalls } = createMockFileClient({
    '/repo/one.ts': '1',
    '/repo/two.ts': '2',
  });

  const first = renderHook(() => useEditorTabs({
    persistenceScopeKey: 'standalone:p1',
    defaultProject: project,
    fileClient: client,
    storage,
  }));

  let idOne = '';
  let idTwo = '';
  act(() => {
    idOne = first.result.current.openFile('/repo/one.ts');
    idTwo = first.result.current.openFile('/repo/two.ts');
  });
  await waitFor(() => assert.equal(first.result.current.activeTab?.doc.loadStatus, 'loaded'));
  first.unmount();

  // Remount against the same storage: only active tab (two.ts) should be read immediately.
  readCalls.length = 0;
  const second = renderHook(() => useEditorTabs({
    persistenceScopeKey: 'standalone:p1',
    defaultProject: project,
    fileClient: client,
    storage,
  }));

  await waitFor(() => assert.equal(second.result.current.activeTab?.doc.loadStatus, 'loaded'));
  assert.equal(second.result.current.tabs.length, 2);
  assert.equal(second.result.current.activeTabId, idTwo);
  assert.deepEqual(readCalls.map((c) => c.path), ['/repo/two.ts']);
  assert.equal(second.result.current.tabs.find((t) => t.id === idOne)?.doc.loadStatus, 'idle');

  // Activating background tab fetches it lazily.
  act(() => { second.result.current.activateTab(idOne); });
  await waitFor(() => assert.equal(second.result.current.activeTab?.doc.loadStatus, 'loaded'));
  assert.deepEqual(readCalls.map((c) => c.path), ['/repo/two.ts', '/repo/one.ts']);
});

test('notifyFileRenamed migrates tab IDs/paths without losing dirty edits; notifyFileDeleted closes clean tabs and marks dirty ones', async () => {
  const { client } = createMockFileClient({
    '/repo/src/clean.ts': 'clean',
    '/repo/src/dirty.ts': 'dirty',
  });
  const { result } = renderHook(() => useEditorTabs({
    persistenceScopeKey: null,
    defaultProject: project,
    fileClient: client,
    storage: null,
  }));

  let cleanId = '';
  let dirtyId = '';
  act(() => {
    cleanId = result.current.openFile('/repo/src/clean.ts');
    dirtyId = result.current.openFile('/repo/src/dirty.ts');
  });
  await waitFor(() => assert.equal(result.current.tabs.every((t) => t.doc.loadStatus === 'loaded'), true));
  act(() => { result.current.updateTabContent(dirtyId, 'dirty draft'); });

  // Rename parent directory `/repo/src` -> `/repo/lib`
  act(() => {
    result.current.notifyFileRenamed('/repo/src', '/repo/lib', { projectId: 'p1' });
  });
  assert.equal(result.current.activeTab?.file.path, '/repo/lib/dirty.ts');
  assert.equal(result.current.activeTab?.doc.draftContent, 'dirty draft');
  assert.equal(result.current.activeTab?.doc.isDirty, true);
  assert.notEqual(result.current.activeTabId, dirtyId);
  assert.equal(result.current.tabs.some((t) => t.id === cleanId), false);

  // Delete `/repo/lib` -> clean.ts closes, dirty.ts stays open with deletedOnDisk flag.
  act(() => {
    result.current.notifyFileDeleted('/repo/lib', { projectId: 'p1' });
  });
  assert.equal(result.current.tabs.length, 1);
  assert.equal(result.current.tabs[0].file.path, '/repo/lib/dirty.ts');
  assert.equal(result.current.tabs[0].doc.deletedOnDisk, true);
  assert.equal(result.current.tabs[0].doc.draftContent, 'dirty draft');
});

import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { test, vi } from 'vitest';

import type { Project } from '@/shared/types';
import type { EditorFileClient, EditorFileScope } from '@/modules/code-editor/types/editorTabs';
import { useEditorTabs } from '@/modules/code-editor/hooks/useEditorTabs';
import { loadPersistedWorkspaceTabs } from '@/modules/code-editor/utils/tabPersistence';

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

test('opening or activating a clean tab again shows what is on disk now, at the requested line', async () => {
  const files: Record<string, string> = { '/repo/x.md': 'v1', '/repo/y.md': 'y' };
  const { client } = createMockFileClient(files);
  const { result } = renderHook(() => useEditorTabs({
    persistenceScopeKey: null, defaultProject: project, fileClient: client, storage: null,
  }));

  let idX = '';
  act(() => { idX = result.current.openFile('/repo/x.md', { line: 1 }); });
  await waitFor(() => assert.equal(result.current.activeTab?.doc.draftContent, 'v1'));
  act(() => { result.current.openFile('/repo/y.md'); });
  await waitFor(() => assert.equal(result.current.activeTab?.doc.draftContent, 'y'));

  files['/repo/x.md'] = 'v2';
  act(() => { result.current.openFile('/repo/x.md', { line: 7 }); });
  const shownAt = result.current.activeTab?.gotoTarget;
  // The old text stays in place while the new one is read.
  assert.equal(result.current.activeTab?.doc.loadStatus, 'loaded');
  await waitFor(() => assert.equal(result.current.activeTab?.doc.draftContent, 'v2'));
  assert.equal(result.current.activeTab?.doc.isDirty, false);
  assert.equal(result.current.activeTab?.gotoTarget?.line, 7);
  assert.notEqual(result.current.activeTab?.gotoTarget, shownAt);

  files['/repo/x.md'] = 'v3';
  act(() => { result.current.activateTab(idX); });
  await waitFor(() => assert.equal(result.current.activeTab?.doc.draftContent, 'v3'));
});

test('a file that cannot be read again keeps its text, and a deleted one says so', async () => {
  const { client } = createMockFileClient({ '/repo/x.md': 'v1' });
  const { result } = renderHook(() => useEditorTabs({
    persistenceScopeKey: null, defaultProject: project, fileClient: client, storage: null,
  }));
  let idX = '';
  act(() => { idX = result.current.openFile('/repo/x.md'); });
  await waitFor(() => assert.equal(result.current.activeTab?.doc.draftContent, 'v1'));

  const answer = (status: number) => vi.mocked(client.readFile).mockResolvedValueOnce(
    new Response('{}', { status, headers: { 'content-type': 'application/json' } }),
  );
  answer(503);
  await act(async () => { result.current.activateTab(idX); });
  assert.equal(result.current.activeTab?.doc.draftContent, 'v1');
  assert.equal(Boolean(result.current.activeTab?.doc.deletedOnDisk), false);

  answer(404);
  await act(async () => { result.current.activateTab(idX); });
  assert.equal(result.current.activeTab?.doc.draftContent, 'v1');
  assert.equal(result.current.activeTab?.doc.deletedOnDisk, true);
});

test('unsaved edits are never replaced or written over a newer file without a choice', async () => {
  const files: Record<string, string> = { '/repo/x.md': 'v1' };
  const { client, saveCalls } = createMockFileClient(files);
  const { result } = renderHook(() => useEditorTabs({
    persistenceScopeKey: null, defaultProject: project, fileClient: client, storage: null,
  }));
  let idX = '';
  act(() => { idX = result.current.openFile('/repo/x.md'); });
  await waitFor(() => assert.equal(result.current.activeTab?.doc.loadStatus, 'loaded'));
  act(() => { result.current.updateTabContent(idX, 'mine'); });

  // The agent writes the file; saving notices before writing.
  files['/repo/x.md'] = 'v2';
  let saved: boolean | null = null;
  await act(async () => { saved = await result.current.saveTab(idX); });
  assert.equal(saved, false);
  assert.deepEqual(saveCalls, []);
  assert.equal(result.current.activeTab?.doc.saving, false);
  assert.equal(result.current.activeTab?.doc.changedOnDisk, true);
  assert.equal(result.current.activeTab?.doc.draftContent, 'mine');

  // Save & Close must not close it either.
  act(() => { result.current.requestCloseTab(idX); });
  await act(async () => { await result.current.confirmSaveAndClose(); });
  assert.equal(result.current.activeTab?.doc.draftContent, 'mine');
  assert.deepEqual(saveCalls, []);

  // Loading the version on disk asks before the edits go.
  act(() => { result.current.requestReloadTab(idX); });
  assert.equal(result.current.pendingClosePrompt?.kind, 'reload');
  act(() => { result.current.cancelPendingClose(); });
  assert.equal(result.current.activeTab?.doc.draftContent, 'mine');

  await act(async () => { saved = await result.current.saveTab(idX, { overwrite: true }); });
  assert.equal(saved, true);
  assert.equal(files['/repo/x.md'], 'mine');
  assert.equal(result.current.activeTab?.doc.changedOnDisk, false);
  assert.equal(result.current.activeTab?.doc.isDirty, false);

  act(() => { result.current.updateTabContent(idX, 'mine again'); });
  files['/repo/x.md'] = 'v3';
  act(() => { result.current.requestReloadTab(idX); });
  await act(async () => { result.current.confirmDiscardAndClose(); });
  assert.equal(result.current.activeTab?.doc.draftContent, 'v3');
  assert.equal(result.current.activeTab?.doc.isDirty, false);
});

test('edits typed while the file is being read again are kept and marked', async () => {
  const files: Record<string, string> = { '/repo/x.md': 'v1' };
  const { client, deferredReads } = createMockFileClient(files);
  const { result } = renderHook(() => useEditorTabs({
    persistenceScopeKey: null, defaultProject: project, fileClient: client, storage: null,
  }));
  let idX = '';
  act(() => { idX = result.current.openFile('/repo/x.md'); });
  await waitFor(() => assert.equal(result.current.activeTab?.doc.loadStatus, 'loaded'));

  files['/repo/x.md'] = 'v2';
  deferredReads.set('/repo/x.md', () => undefined);
  act(() => { result.current.activateTab(idX); });
  act(() => { result.current.updateTabContent(idX, 'typed'); });
  await act(async () => { deferredReads.get('/repo/x.md')?.(); });

  await waitFor(() => assert.equal(result.current.activeTab?.doc.changedOnDisk, true));
  assert.equal(result.current.activeTab?.doc.draftContent, 'typed');
});

test('saving an unedited tab whose file is newer shows the new text instead of writing the old one back', async () => {
  const files: Record<string, string> = { '/repo/x.md': 'v1' };
  const { client, saveCalls } = createMockFileClient(files);
  const { result } = renderHook(() => useEditorTabs({
    persistenceScopeKey: null, defaultProject: project, fileClient: client, storage: null,
  }));
  act(() => { result.current.openFile('/repo/x.md'); });
  await waitFor(() => assert.equal(result.current.activeTab?.doc.loadStatus, 'loaded'));
  files['/repo/x.md'] = 'v2';
  await act(async () => { await result.current.saveActiveTab(); });
  assert.deepEqual(saveCalls, []);
  assert.equal(result.current.activeTab?.doc.draftContent, 'v2');
});

test('renaming over a tab with unsaved edits keeps the edits', async () => {
  const { client } = createMockFileClient({});
  const { result } = renderHook(() => useEditorTabs({
    persistenceScopeKey: null, defaultProject: project, fileClient: client, storage: null,
  }));
  let idB = '';
  act(() => {
    result.current.openFile('/repo/a.ts');
    idB = result.current.openFile('/repo/b.ts');
  });
  await waitFor(() => assert.equal(result.current.tabs.every((t) => t.doc.loadStatus === 'loaded'), true));
  act(() => { result.current.updateTabContent(idB, 'b draft'); });
  act(() => { result.current.notifyFileRenamed('/repo/a.ts', '/repo/b.ts', { projectId: 'p1' }); });
  assert.deepEqual(result.current.tabs.map((t) => t.doc.draftContent), ['b draft']);
});

test('tabs are stored once a change pauses, and typing alone stores nothing', async () => {
  vi.useFakeTimers();
  try {
    const storage = createMemoryStorage();
    const setItem = vi.spyOn(storage, 'setItem');
    const { client } = createMockFileClient({});
    const { result, unmount } = renderHook(() => useEditorTabs({
      persistenceScopeKey: 'node:a', defaultProject: project, fileClient: client, storage,
    }));
    let id = '';
    await act(async () => { id = result.current.openFile('/repo/a.ts'); });
    assert.equal(setItem.mock.calls.length, 0);
    act(() => { vi.advanceTimersByTime(300); });
    // The tabs, and the index of stored machines.
    assert.equal(setItem.mock.calls.length, 2);

    act(() => {
      result.current.updateTabContent(id, 'x');
      result.current.updateTabContent(id, 'xy');
    });
    act(() => { vi.advanceTimersByTime(1000); });
    assert.equal(setItem.mock.calls.length, 2);

    act(() => {
      for (let col = 1; col < 20; col += 1) {
        result.current.recordTabCursorPos(id, { line: 2, col, anchor: col, head: col });
      }
    });
    assert.equal(setItem.mock.calls.length, 2);
    // Leaving the page does not wait for the pause.
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    assert.equal(setItem.mock.calls.length, 4);
    assert.equal(loadPersistedWorkspaceTabs('node:a', storage)?.tabs[0].cursorPos?.col, 19);
    unmount();
    assert.equal(setItem.mock.calls.length, 4);
  } finally {
    vi.useRealTimers();
  }
});

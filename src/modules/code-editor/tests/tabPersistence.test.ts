import assert from 'node:assert/strict';

import { test } from 'vitest';

import type { EditorTab } from '@/modules/code-editor/types/editorTabs';
import { buildEditorTabId, extractFileName } from '@/modules/code-editor/utils/tabIdentity';
import {
  EDITOR_TABS_INDEX_KEY,
  getWorkspaceTabsStorageKey,
  loadPersistedWorkspaceTabs,
  MAX_PERSISTED_WORKSPACES,
  savePersistedWorkspaceTabs,
} from '@/modules/code-editor/utils/tabPersistence';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (key: string) => store.get(key) ?? null,
    key: (index: number) => Array.from(store.keys())[index] ?? null,
    removeItem: (key: string) => {
      store.delete(key);
    },
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
  };
}

function makeTab(path: string, overrides: Partial<EditorTab> = {}): EditorTab {
  const mode = overrides.mode ?? 'file';
  return {
    id: buildEditorTabId({ projectId: 'p1', filePath: path, mode }),
    mode,
    file: {
      name: extractFileName(path),
      path,
      projectId: 'p1',
      diffInfo: mode === 'diff' ? { old_string: 'old', new_string: 'new' } : null,
    },
    isPreview: false,
    isPinned: false,
    markdownPreview: false,
    showDiff: mode === 'diff',
    gotoTarget: null,
    cursorPos: { line: 12, col: 5, anchor: 100, head: 100 },
    scrollTop: 240,
    doc: {
      loadStatus: 'loaded',
      loadError: null,
      savedContent: 'SECRET_SAVED_CONTENT',
      draftContent: 'SECRET_UNSAVED_DRAFT',
      isDirty: true,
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
    ...overrides,
  };
}

test('saves metadata only (never document text or transient diff tabs) and round-trips cleanly', () => {
  const storage = createMemoryStorage();
  const fileTab = makeTab('/repo/src/a.ts', { isPinned: true, markdownPreview: true });
  const diffTab = makeTab('/repo/src/a.ts', { mode: 'diff' });

  savePersistedWorkspaceTabs('node-a:p1', {
    tabs: [fileTab, diffTab],
    activeTabId: diffTab.id,
  }, storage);

  const raw = storage.getItem(getWorkspaceTabsStorageKey('node-a:p1')) ?? '';
  assert.equal(raw.includes('SECRET_SAVED_CONTENT'), false);
  assert.equal(raw.includes('SECRET_UNSAVED_DRAFT'), false);
  assert.equal(raw.includes('old_string'), false);

  const loaded = loadPersistedWorkspaceTabs('node-a:p1', storage);
  assert.ok(loaded);
  assert.equal(loaded.tabs.length, 1);
  assert.equal(loaded.tabs[0].file.path, '/repo/src/a.ts');
  assert.equal(loaded.tabs[0].isPinned, true);
  assert.equal(loaded.tabs[0].markdownPreview, true);
  assert.deepEqual(loaded.tabs[0].cursorPos, { line: 12, col: 5 });
  assert.equal(loaded.tabs[0].scrollTop, 240);
  // Active tab fell back from filtered diff tab to the surviving file tab.
  assert.equal(loaded.activeTabId, fileTab.id);
});

test('corrupt JSON, unknown schema version, and QuotaExceededError degrade gracefully', () => {
  const storage = createMemoryStorage();
  storage.setItem(getWorkspaceTabsStorageKey('ws-corrupt'), '{not-valid-json');
  assert.equal(loadPersistedWorkspaceTabs('ws-corrupt', storage), null);

  storage.setItem(getWorkspaceTabsStorageKey('ws-v99'), JSON.stringify({ version: 99, tabs: [] }));
  assert.equal(loadPersistedWorkspaceTabs('ws-v99', storage), null);

  const throwingStorage: Storage = {
    ...createMemoryStorage(),
    setItem: () => {
      throw new DOMException('QuotaExceededError', 'QuotaExceededError');
    },
  };
  assert.doesNotThrow(() => {
    savePersistedWorkspaceTabs('ws-quota', {
      tabs: [makeTab('/repo/a.ts')],
      activeTabId: null,
    }, throwingStorage);
  });
});

test('enforces the 32-workspace LRU index limit by evicting the oldest workspace keys', () => {
  const storage = createMemoryStorage();
  const baseNow = Date.now();
  const originalNow = Date.now;

  try {
    for (let i = 0; i < MAX_PERSISTED_WORKSPACES + 4; i += 1) {
      Date.now = () => baseNow + i * 1000;
      const tab = makeTab(`/repo/file-${i}.ts`);
      savePersistedWorkspaceTabs(`ws-${i}`, { tabs: [tab], activeTabId: tab.id }, storage);
    }
  } finally {
    Date.now = originalNow;
  }

  const indexRaw = storage.getItem(EDITOR_TABS_INDEX_KEY);
  assert.ok(indexRaw);
  const index = JSON.parse(indexRaw) as Array<{ key: string; updatedAt: number }>;
  assert.equal(index.length, MAX_PERSISTED_WORKSPACES);

  // Oldest 4 workspaces evicted, newest preserved.
  assert.equal(storage.getItem(getWorkspaceTabsStorageKey('ws-0')), null);
  assert.equal(storage.getItem(getWorkspaceTabsStorageKey('ws-3')), null);
  assert.notEqual(storage.getItem(getWorkspaceTabsStorageKey('ws-4')), null);
  assert.notEqual(
    storage.getItem(getWorkspaceTabsStorageKey(`ws-${MAX_PERSISTED_WORKSPACES + 3}`)),
    null,
  );
});

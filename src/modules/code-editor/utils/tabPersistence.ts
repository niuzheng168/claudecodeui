import type {
  EditorTab,
  EditorTabId,
  PersistedEditorTabV1,
  PersistedWorkspaceTabsV1,
} from '@/modules/code-editor/types/editorTabs';
import { buildEditorTabId, extractFileName } from '@/modules/code-editor/utils/tabIdentity';

export const EDITOR_TABS_STORAGE_PREFIX = 'codey.editorTabs.v1:';
export const EDITOR_TABS_INDEX_KEY = 'codey.editorTabs.v1:__index';
export const MAX_PERSISTED_WORKSPACES = 32;

type WorkspaceIndexEntry = {
  key: string;
  updatedAt: number;
};

export function getWorkspaceTabsStorageKey(persistenceScopeKey: string): string {
  return `${EDITOR_TABS_STORAGE_PREFIX}${persistenceScopeKey}`;
}

function getDefaultStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Private browsing or disabled storage.
  }
  return null;
}

function resolveStorage(storage?: Storage | null): Storage | null {
  if (storage === null) {
    return null;
  }
  return storage ?? getDefaultStorage();
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsePersistedTab(raw: unknown): PersistedEditorTabV1 | null {
  if (!isPlainRecord(raw) || !isPlainRecord(raw.file)) {
    return null;
  }

  const path = typeof raw.file.path === 'string' ? raw.file.path.trim() : '';
  if (!path) {
    return null;
  }

  const name = typeof raw.file.name === 'string' && raw.file.name.trim()
    ? raw.file.name
    : extractFileName(path);

  const projectId = typeof raw.file.projectId === 'string' ? raw.file.projectId : undefined;
  const nodeId = typeof raw.file.nodeId === 'string' ? raw.file.nodeId : undefined;
  const rootKey = typeof raw.file.rootKey === 'string' ? raw.file.rootKey : undefined;
  const fileApiBasePath = typeof raw.file.fileApiBasePath === 'string' ? raw.file.fileApiBasePath : undefined;
  const fileRootLabel = typeof raw.file.fileRootLabel === 'string' ? raw.file.fileRootLabel : undefined;
  const fileRootBadge = typeof raw.file.fileRootBadge === 'string' ? raw.file.fileRootBadge : undefined;
  const projectPath = typeof raw.file.projectPath === 'string' ? raw.file.projectPath : undefined;

  // Always recompute canonical ID on read so older/corrupted IDs stay normalized.
  const id = buildEditorTabId({
    nodeId,
    rootKey,
    fileApiBasePath,
    projectId,
    filePath: path,
    mode: 'file',
  });

  const isPinned = Boolean(raw.isPinned);
  // Invariant: a pinned tab can never also be a preview tab.
  const isPreview = isPinned ? false : Boolean(raw.isPreview);

  let cursorPos: { line: number; col: number } | null | undefined;
  if (
    isPlainRecord(raw.cursorPos)
    && typeof raw.cursorPos.line === 'number'
    && Number.isFinite(raw.cursorPos.line)
    && typeof raw.cursorPos.col === 'number'
    && Number.isFinite(raw.cursorPos.col)
  ) {
    cursorPos = { line: raw.cursorPos.line, col: raw.cursorPos.col };
  }

  const scrollTop = typeof raw.scrollTop === 'number' && Number.isFinite(raw.scrollTop)
    ? Math.max(0, raw.scrollTop)
    : undefined;

  const markdownPreview = typeof raw.markdownPreview === 'boolean' ? raw.markdownPreview : undefined;

  return {
    id,
    file: {
      name,
      path,
      ...(projectId !== undefined ? { projectId } : {}),
      ...(nodeId !== undefined ? { nodeId } : {}),
      ...(rootKey !== undefined ? { rootKey } : {}),
      ...(fileApiBasePath !== undefined ? { fileApiBasePath } : {}),
      ...(fileRootLabel !== undefined ? { fileRootLabel } : {}),
      ...(fileRootBadge !== undefined ? { fileRootBadge } : {}),
      ...(projectPath !== undefined ? { projectPath } : {}),
    },
    isPinned,
    isPreview,
    ...(markdownPreview !== undefined ? { markdownPreview } : {}),
    ...(cursorPos !== undefined ? { cursorPos } : {}),
    ...(scrollTop !== undefined ? { scrollTop } : {}),
  };
}

/**
 * Loads and validates persisted workspace editor tabs metadata.
 * Corrupt JSON, unknown schema versions, or disabled storage safely fall back to null.
 */
export function loadPersistedWorkspaceTabs(
  persistenceScopeKey: string | null,
  storage?: Storage | null,
): PersistedWorkspaceTabsV1 | null {
  if (!persistenceScopeKey) {
    return null;
  }

  const resolvedStorage = resolveStorage(storage);
  if (!resolvedStorage) {
    return null;
  }

  try {
    const raw = resolvedStorage.getItem(getWorkspaceTabsStorageKey(persistenceScopeKey));
    if (!raw) {
      return null;
    }

    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.tabs)) {
      return null;
    }

    const seenIds = new Set<EditorTabId>();
    const pinned: PersistedEditorTabV1[] = [];
    const unpinned: PersistedEditorTabV1[] = [];
    let seenPreview = false;

    for (const entry of parsed.tabs) {
      const tab = parsePersistedTab(entry);
      if (!tab || seenIds.has(tab.id)) {
        continue;
      }
      seenIds.add(tab.id);
      if (tab.isPinned) {
        pinned.push(tab);
      } else {
        if (tab.isPreview) {
          if (seenPreview) {
            tab.isPreview = false;
          } else {
            seenPreview = true;
          }
        }
        unpinned.push(tab);
      }
    }

    const tabs = [...pinned, ...unpinned];
    const rawActiveId = typeof parsed.activeTabId === 'string' ? parsed.activeTabId : null;
    const activeTabId = rawActiveId && seenIds.has(rawActiveId)
      ? rawActiveId
      : (tabs[0]?.id ?? null);

    const editorWidth = typeof parsed.editorWidth === 'number' && Number.isFinite(parsed.editorWidth)
      ? parsed.editorWidth
      : undefined;

    const updatedAt = typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt)
      ? parsed.updatedAt
      : Date.now();

    return {
      version: 1,
      updatedAt,
      activeTabId,
      ...(editorWidth !== undefined ? { editorWidth } : {}),
      tabs,
    };
  } catch {
    return null;
  }
}

function readWorkspaceIndex(storage: Storage): WorkspaceIndexEntry[] {
  try {
    const raw = storage.getItem(EDITOR_TABS_INDEX_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is WorkspaceIndexEntry => (
        isPlainRecord(entry)
        && typeof entry.key === 'string'
        && typeof entry.updatedAt === 'number'
        && Number.isFinite(entry.updatedAt)
      ),
    );
  } catch {
    return [];
  }
}

function updateWorkspaceIndex(storage: Storage, storageKey: string, now: number): void {
  const index = readWorkspaceIndex(storage).filter((entry) => entry.key !== storageKey);
  index.push({ key: storageKey, updatedAt: now });
  index.sort((a, b) => b.updatedAt - a.updatedAt);

  if (index.length > MAX_PERSISTED_WORKSPACES) {
    const evicted = index.splice(MAX_PERSISTED_WORKSPACES);
    for (const entry of evicted) {
      try {
        storage.removeItem(entry.key);
      } catch {
        // Ignore storage removal errors.
      }
    }
  }

  storage.setItem(EDITOR_TABS_INDEX_KEY, JSON.stringify(index));
}

function removeFromWorkspaceIndex(storage: Storage, storageKey: string): void {
  const index = readWorkspaceIndex(storage).filter((entry) => entry.key !== storageKey);
  storage.setItem(EDITOR_TABS_INDEX_KEY, JSON.stringify(index));
}

/**
 * Whether two versions of the open tabs would be stored differently. Text edits and
 * loads are not stored, so they are no reason to write.
 */
export function persistedTabsDiffer(
  previous: { tabs: readonly EditorTab[]; activeTabId: EditorTabId | null },
  next: { tabs: readonly EditorTab[]; activeTabId: EditorTabId | null },
): boolean {
  if (previous.activeTabId !== next.activeTabId || previous.tabs.length !== next.tabs.length) {
    return true;
  }
  return next.tabs.some((tab, index) => {
    const before = previous.tabs[index];
    return tab !== before && (
      tab.id !== before.id
      || tab.file !== before.file
      || tab.isPinned !== before.isPinned
      || tab.isPreview !== before.isPreview
      || tab.markdownPreview !== before.markdownPreview
      || tab.scrollTop !== before.scrollTop
      || tab.cursorPos?.line !== before.cursorPos?.line
      || tab.cursorPos?.col !== before.cursorPos?.col
    );
  });
}

/**
 * Serializes metadata-only workspace tabs (`mode === 'file'` only; never stores
 * document content, diff snapshots, or CodeMirror state JSON) and maintains the
 * 32-workspace LRU index.
 */
export function savePersistedWorkspaceTabs(
  persistenceScopeKey: string | null,
  params: {
    tabs: readonly EditorTab[];
    activeTabId: EditorTabId | null;
    editorWidth?: number;
  },
  storage?: Storage | null,
): void {
  if (!persistenceScopeKey) {
    return;
  }

  const resolvedStorage = resolveStorage(storage);
  if (!resolvedStorage) {
    return;
  }

  const storageKey = getWorkspaceTabsStorageKey(persistenceScopeKey);

  try {
    // Filter out transient diff tabs; never persist draftContent/savedContent/diffInfo.
    const persistableTabs: PersistedEditorTabV1[] = params.tabs
      .filter((tab) => tab.mode === 'file')
      .map((tab) => ({
        id: tab.id,
        file: {
          name: tab.file.name,
          path: tab.file.path,
          ...(tab.file.projectId !== undefined ? { projectId: tab.file.projectId } : {}),
          ...(tab.file.nodeId !== undefined ? { nodeId: tab.file.nodeId } : {}),
          ...(tab.file.rootKey !== undefined ? { rootKey: tab.file.rootKey } : {}),
          ...(tab.file.fileApiBasePath !== undefined ? { fileApiBasePath: tab.file.fileApiBasePath } : {}),
          ...(tab.file.fileRootLabel !== undefined ? { fileRootLabel: tab.file.fileRootLabel } : {}),
          ...(tab.file.fileRootBadge !== undefined ? { fileRootBadge: tab.file.fileRootBadge } : {}),
          ...(tab.file.projectPath !== undefined ? { projectPath: tab.file.projectPath } : {}),
        },
        isPinned: tab.isPinned,
        isPreview: tab.isPreview,
        ...(tab.markdownPreview ? { markdownPreview: true } : {}),
        ...(tab.cursorPos ? { cursorPos: { line: tab.cursorPos.line, col: tab.cursorPos.col } } : {}),
        ...(tab.scrollTop > 0 ? { scrollTop: Math.round(tab.scrollTop) } : {}),
      }));

    if (persistableTabs.length === 0) {
      resolvedStorage.removeItem(storageKey);
      removeFromWorkspaceIndex(resolvedStorage, storageKey);
      return;
    }

    const activeTabStillExists = params.activeTabId
      && persistableTabs.some((tab) => tab.id === params.activeTabId);

    const now = Date.now();
    const payload: PersistedWorkspaceTabsV1 = {
      version: 1,
      updatedAt: now,
      activeTabId: activeTabStillExists ? params.activeTabId : (persistableTabs[0]?.id ?? null),
      ...(params.editorWidth !== undefined ? { editorWidth: params.editorWidth } : {}),
      tabs: persistableTabs,
    };

    resolvedStorage.setItem(storageKey, JSON.stringify(payload));
    updateWorkspaceIndex(resolvedStorage, storageKey, now);
  } catch {
    // QuotaExceededError or disabled storage must never break editing.
  }
}

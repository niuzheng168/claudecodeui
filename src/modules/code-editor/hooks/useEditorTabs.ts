import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import { useNodeApi } from '@/shared/transport';
import type { CodeEditorDiffInfo, CodeEditorFile, CodeEditorGotoTarget } from '@/shared/types';
import { downloadBlob } from '@/shared/utils';
import type {
  EditorCursorPosition,
  EditorFileScope,
  EditorOpenFileOptions,
  EditorTab,
  EditorTabDocumentState,
  EditorTabId,
  EditorTabMode,
  EditorTabsController,
  EditorTabsState,
  PendingClosePrompt,
  PersistedEditorTabV1,
  TabViewSnapshot,
  UseEditorTabsOptions,
} from '@/modules/code-editor/types/editorTabs';
import { isBinaryFile } from '@/modules/code-editor/utils/binaryFile';
import {
  computeIsTabDirty,
  editorFileClientOf,
  getEditorErrorMessage,
  normalizeEditorLineEndings,
  readEditorFileError,
} from '@/modules/code-editor/utils/defaultFileClient';
import { getPreviewKind } from '@/modules/code-editor/utils/previewableFile';
import { computeTabDisambiguation } from '@/modules/code-editor/utils/tabDisambiguation';
import {
  buildEditorTabId,
  extractFileName,
  isSameFileScope,
  normalizeTabPath,
} from '@/modules/code-editor/utils/tabIdentity';
import {
  loadPersistedWorkspaceTabs,
  persistedTabsDiffer,
  savePersistedWorkspaceTabs,
} from '@/modules/code-editor/utils/tabPersistence';
import { TabViewCache } from '@/modules/code-editor/utils/tabViewCache';

export const DEFAULT_MAX_OPEN_TABS = 20;
/** Cursor and scroll moves are stored once they pause, not one write each. */
const PERSIST_DELAY_MS = 300;

/** What a read of the file found: its text, that it is gone, or null when the disk could not be asked. */
type DiskVersion = { content: string } | 'missing' | null;

function createInitialDocumentState(file: CodeEditorFile): EditorTabDocumentState {
  return {
    loadStatus: 'idle',
    loadError: null,
    savedContent: '',
    draftContent: '',
    isDirty: false,
    isBinary: isBinaryFile(file.name),
    previewKind: getPreviewKind(file.name),
    saving: false,
    saveSuccess: false,
    saveError: null,
    docRevision: 0,
    loadGeneration: 0,
  };
}

function hydratePersistedTab(persisted: PersistedEditorTabV1, timestamp: number): EditorTab {
  const file: CodeEditorFile = {
    name: persisted.file.name,
    path: persisted.file.path,
    projectId: persisted.file.projectId,
    nodeId: persisted.file.nodeId,
    rootKey: persisted.file.rootKey,
    fileApiBasePath: persisted.file.fileApiBasePath,
    fileRootLabel: persisted.file.fileRootLabel,
    fileRootBadge: persisted.file.fileRootBadge,
    projectPath: persisted.file.projectPath,
    diffInfo: null,
    line: null,
    col: null,
  };

  return {
    id: persisted.id,
    mode: 'file',
    file,
    isPreview: persisted.isPinned ? false : persisted.isPreview,
    isPinned: persisted.isPinned,
    markdownPreview: Boolean(persisted.markdownPreview),
    showDiff: false,
    gotoTarget: null,
    cursorPos: persisted.cursorPos
      ? { line: persisted.cursorPos.line, col: persisted.cursorPos.col, anchor: 0, head: 0 }
      : null,
    scrollTop: persisted.scrollTop ?? 0,
    doc: createInitialDocumentState(file),
    openedAt: timestamp,
    lastActivatedAt: timestamp,
  };
}

/**
 * Enforces the two structural invariants:
 * 1. All pinned tabs precede all unpinned tabs (preserving relative order).
 * 2. A pinned tab is never a preview tab, and at most one preview tab exists.
 */
function normalizeTabList(tabs: EditorTab[]): EditorTab[] {
  const pinned: EditorTab[] = [];
  const unpinned: EditorTab[] = [];
  let previewAssigned = false;

  for (const tab of tabs) {
    if (tab.isPinned) {
      pinned.push(tab.isPreview ? { ...tab, isPreview: false } : tab);
    } else if (tab.isPreview) {
      if (previewAssigned) {
        unpinned.push({ ...tab, isPreview: false });
      } else {
        previewAssigned = true;
        unpinned.push(tab);
      }
    } else {
      unpinned.push(tab);
    }
  }

  return [...pinned, ...unpinned];
}

function getPinnedCount(tabs: readonly EditorTab[]): number {
  let count = 0;
  for (const tab of tabs) {
    if (tab.isPinned) {
      count += 1;
    } else {
      break;
    }
  }
  return count;
}

function computeNextActiveTabId(
  previousTabs: readonly EditorTab[],
  closingSet: ReadonlySet<EditorTabId>,
  currentActiveId: EditorTabId | null,
): EditorTabId | null {
  if (!currentActiveId || !closingSet.has(currentActiveId)) {
    return currentActiveId;
  }

  const activeIndex = previousTabs.findIndex((tab) => tab.id === currentActiveId);
  if (activeIndex < 0) {
    const remaining = previousTabs.find((tab) => !closingSet.has(tab.id));
    return remaining?.id ?? null;
  }

  // Prefer the nearest surviving tab to the right for smooth repeated Alt+W / close clicks.
  for (let i = activeIndex + 1; i < previousTabs.length; i += 1) {
    if (!closingSet.has(previousTabs[i].id)) {
      return previousTabs[i].id;
    }
  }

  // Otherwise fall back to the nearest surviving tab to the left.
  for (let i = activeIndex - 1; i >= 0; i -= 1) {
    if (!closingSet.has(previousTabs[i].id)) {
      return previousTabs[i].id;
    }
  }

  return null;
}

function restoreTabs(
  persistenceScopeKey: string | null,
  storage?: Storage | null,
): { tabs: EditorTab[]; activeTabId: EditorTabId | null } {
  const persisted = loadPersistedWorkspaceTabs(persistenceScopeKey, storage);
  if (!persisted || persisted.tabs.length === 0) {
    return { tabs: [], activeTabId: null };
  }
  const baseTime = Date.now();
  const tabs = normalizeTabList(
    persisted.tabs.map((item, idx) => hydratePersistedTab(item, baseTime + idx)),
  );
  const activeTabId = persisted.activeTabId && tabs.some((t) => t.id === persisted.activeTabId)
    ? persisted.activeTabId
    : (tabs[0]?.id ?? null);
  return { tabs, activeTabId };
}

/** The open tabs as they are now, re-rendering on every change of them. */
export function useEditorTabsState(controller: EditorTabsController): EditorTabsState {
  return useSyncExternalStore(controller.subscribe, controller.getState);
}

/**
 * Core multi-tab code editor state machine.
 * Reusable across standalone CloudCLI and Track 1's Unified React Shell via DI `fileClient`.
 *
 * The tabs live outside React state: typing, cursor moves and scrolling re-render the
 * editor, which subscribes to them, and not the workspace that calls this hook.
 */
export function useEditorTabsController({
  persistenceScopeKey: initialScopeKey,
  defaultProject,
  fileClient: injectedFileClient,
  storage,
  maxTabs = DEFAULT_MAX_OPEN_TABS,
  onDirtyStateChange,
  onNotice,
}: UseEditorTabsOptions): EditorTabsController {
  const api = useNodeApi();
  const fileClient = injectedFileClient ?? editorFileClientOf(api);
  // Fixed on mount: a change of project or session must never swap the tabs, and drop unsaved edits with them.
  const [persistenceScopeKey] = useState(initialScopeKey);
  const [restored] = useState(() => restoreTabs(initialScopeKey, storage));
  const clockRef = useRef(0);
  const nextTimestamp = useCallback(() => {
    const now = Date.now();
    clockRef.current = now > clockRef.current ? now : clockRef.current + 1;
    return clockRef.current;
  }, []);

  const tabsRef = useRef<EditorTab[]>(restored.tabs);
  const activeTabIdRef = useRef<EditorTabId | null>(restored.activeTabId);
  const pendingClosePromptRef = useRef<PendingClosePrompt | null>(null);
  const isHiddenRef = useRef(restored.tabs.length > 0);
  // The state above as subscribers see it, rebuilt after a change when it is next read.
  const stateRef = useRef<EditorTabsState | null>(null);
  const listenersRef = useRef<Set<() => void>>(new Set());
  const persistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshingTabsRef = useRef<Set<EditorTabId>>(new Set());
  const tabViewCacheRef = useRef<TabViewCache>(new TabViewCache());
  const activeViewCaptureRef = useRef<(() => TabViewSnapshot | null) | null>(null);
  const abortControllersRef = useRef<Map<EditorTabId, AbortController>>(new Map());
  const saveSuccessTimersRef = useRef<Map<EditorTabId, ReturnType<typeof setTimeout>>>(new Map());
  const gotoNonceRef = useRef(0);

  // Latest option refs so callbacks remain referentially stable.
  const defaultProjectRef = useRef(defaultProject);
  const fileClientRef = useRef(fileClient);
  const storageRef = useRef(storage);
  const maxTabsRef = useRef(maxTabs);
  const onDirtyStateChangeRef = useRef(onDirtyStateChange);
  const onNoticeRef = useRef(onNotice);

  defaultProjectRef.current = defaultProject;
  fileClientRef.current = fileClient;
  storageRef.current = storage;
  maxTabsRef.current = maxTabs;
  onDirtyStateChangeRef.current = onDirtyStateChange;
  onNoticeRef.current = onNotice;

  const subscribe = useCallback((listener: () => void) => {
    listenersRef.current.add(listener);
    return () => {
      listenersRef.current.delete(listener);
    };
  }, []);

  const getState = useCallback((): EditorTabsState => {
    if (!stateRef.current) {
      const tabs = tabsRef.current;
      const activeTabId = activeTabIdRef.current;
      const dirtyTabCount = tabs.reduce((count, tab) => (tab.doc.isDirty ? count + 1 : count), 0);
      stateRef.current = {
        tabs,
        activeTabId,
        activeTab: activeTabId ? tabs.find((tab) => tab.id === activeTabId) ?? null : null,
        hasAnyDirtyTabs: dirtyTabCount > 0,
        dirtyTabCount,
        pendingClosePrompt: pendingClosePromptRef.current,
        isHidden: isHiddenRef.current,
      };
    }
    return stateRef.current;
  }, []);

  const publish = useCallback(() => {
    stateRef.current = null;
    for (const listener of [...listenersRef.current]) {
      listener();
    }
  }, []);

  const flushPersistedTabs = useCallback(() => {
    if (persistTimerRef.current === null) {
      return;
    }
    clearTimeout(persistTimerRef.current);
    persistTimerRef.current = null;
    savePersistedWorkspaceTabs(
      persistenceScopeKey,
      { tabs: tabsRef.current, activeTabId: activeTabIdRef.current },
      storageRef.current,
    );
  }, [persistenceScopeKey]);

  const schedulePersistedTabs = useCallback(() => {
    if (persistTimerRef.current !== null) {
      clearTimeout(persistTimerRef.current);
    }
    persistTimerRef.current = setTimeout(flushPersistedTabs, PERSIST_DELAY_MS);
  }, [flushPersistedTabs]);

  const commitTabs = useCallback((updater: (prev: EditorTab[]) => EditorTab[]) => {
    const previous = tabsRef.current;
    const next = updater(previous);
    if (next === previous) {
      return next;
    }
    tabsRef.current = next;
    const activeTabId = activeTabIdRef.current;
    if (persistedTabsDiffer({ tabs: previous, activeTabId }, { tabs: next, activeTabId })) {
      schedulePersistedTabs();
    }
    publish();
    return next;
  }, [publish, schedulePersistedTabs]);

  const commitActiveTabId = useCallback((nextId: EditorTabId | null) => {
    if (activeTabIdRef.current === nextId) {
      return;
    }
    activeTabIdRef.current = nextId;
    schedulePersistedTabs();
    publish();
  }, [publish, schedulePersistedTabs]);

  const commitHidden = useCallback((isHidden: boolean) => {
    if (isHiddenRef.current === isHidden) {
      return;
    }
    isHiddenRef.current = isHidden;
    publish();
  }, [publish]);

  const commitPendingClosePrompt = useCallback((next: PendingClosePrompt | null) => {
    pendingClosePromptRef.current = next;
    publish();
  }, [publish]);

  const cleanupTabResources = useCallback((tabId: EditorTabId) => {
    const controller = abortControllersRef.current.get(tabId);
    if (controller) {
      controller.abort();
      abortControllersRef.current.delete(tabId);
    }
    const timer = saveSuccessTimersRef.current.get(tabId);
    if (timer) {
      clearTimeout(timer);
      saveSuccessTimersRef.current.delete(tabId);
    }
    tabViewCacheRef.current.delete(tabId);
  }, []);

  const cleanupAllTabResources = useCallback(() => {
    for (const controller of abortControllersRef.current.values()) {
      controller.abort();
    }
    abortControllersRef.current.clear();
    for (const timer of saveSuccessTimersRef.current.values()) {
      clearTimeout(timer);
    }
    saveSuccessTimersRef.current.clear();
    tabViewCacheRef.current.clear();
  }, []);

  const captureActiveViewSnapshot = useCallback(() => {
    const currentId = activeTabIdRef.current;
    const capture = activeViewCaptureRef.current;
    if (!currentId || !capture) {
      return;
    }
    const snapshot = capture();
    if (!snapshot) {
      return;
    }
    tabViewCacheRef.current.set(currentId, snapshot);
    commitTabs((prev) => prev.map((tab) => (
      tab.id === currentId
        ? { ...tab, cursorPos: snapshot.cursorPos, scrollTop: snapshot.scrollTop }
        : tab
    )));
  }, [commitTabs]);

  const resolveFileScope = useCallback((file: CodeEditorFile): EditorFileScope | null => {
    const projectId = file.projectId
      ?? defaultProjectRef.current?.projectId
      ?? file.projectPath
      ?? defaultProjectRef.current?.path;
    if (!projectId) {
      return null;
    }
    return {
      projectId,
      nodeId: file.nodeId,
      fileApiBasePath: file.fileApiBasePath,
    };
  }, []);

  const loadTabDocument = useCallback(async (tabId: EditorTabId) => {
    const targetTab = tabsRef.current.find((tab) => tab.id === tabId);
    if (!targetTab) {
      return;
    }

    const previousAbort = abortControllersRef.current.get(tabId);
    if (previousAbort) {
      previousAbort.abort();
    }
    const abortController = new AbortController();
    abortControllersRef.current.set(tabId, abortController);

    const existingTimer = saveSuccessTimersRef.current.get(tabId);
    if (existingTimer) {
      clearTimeout(existingTimer);
      saveSuccessTimersRef.current.delete(tabId);
    }

    const loadGeneration = targetTab.doc.loadGeneration + 1;
    const file = targetTab.file;
    const previewKind = getPreviewKind(file.name);
    const binary = !previewKind && isBinaryFile(file.name);

    const isStillCurrent = () => {
      if (abortController.signal.aborted) {
        return false;
      }
      const latest = tabsRef.current.find((tab) => tab.id === tabId);
      return latest !== undefined && latest.doc.loadGeneration === loadGeneration;
    };

    // Fast synchronous paths: media preview, binary placeholder, or inline diff snapshot.
    if (previewKind) {
      tabViewCacheRef.current.delete(tabId);
      commitTabs((prev) => prev.map((tab) => (
        tab.id !== tabId
          ? tab
          : {
            ...tab,
            doc: {
              ...tab.doc,
              loadStatus: 'loaded',
              loadError: null,
              savedContent: '',
              draftContent: '',
              isDirty: false,
              isBinary: false,
              previewKind,
              saving: false,
              saveSuccess: false,
              saveError: null,
              docRevision: tab.doc.docRevision + 1,
              loadGeneration,
            },
          }
      )));
      return;
    }

    if (binary) {
      tabViewCacheRef.current.delete(tabId);
      commitTabs((prev) => prev.map((tab) => (
        tab.id !== tabId
          ? tab
          : {
            ...tab,
            doc: {
              ...tab.doc,
              loadStatus: 'loaded',
              loadError: null,
              savedContent: '',
              draftContent: '',
              isDirty: false,
              isBinary: true,
              previewKind: null,
              saving: false,
              saveSuccess: false,
              saveError: null,
              docRevision: tab.doc.docRevision + 1,
              loadGeneration,
            },
          }
      )));
      return;
    }

    if (
      file.diffInfo
      && file.diffInfo.new_string !== undefined
      && file.diffInfo.old_string !== undefined
    ) {
      const snapshotText = file.diffInfo.new_string;
      tabViewCacheRef.current.delete(tabId);
      commitTabs((prev) => prev.map((tab) => (
        tab.id !== tabId
          ? tab
          : {
            ...tab,
            doc: {
              ...tab.doc,
              loadStatus: 'loaded',
              loadError: null,
              savedContent: snapshotText,
              draftContent: snapshotText,
              isDirty: false,
              isBinary: false,
              previewKind: null,
              saving: false,
              saveSuccess: false,
              saveError: null,
              docRevision: tab.doc.docRevision + 1,
              loadGeneration,
            },
          }
      )));
      return;
    }

    // Async disk load path
    commitTabs((prev) => prev.map((tab) => (
      tab.id !== tabId
        ? tab
        : {
          ...tab,
          doc: {
            ...tab.doc,
            loadStatus: 'loading',
            loadError: null,
            isBinary: false,
            previewKind: null,
            saving: false,
            saveSuccess: false,
            saveError: null,
            loadGeneration,
          },
        }
    )));

    try {
      const scope = resolveFileScope(file);
      if (!scope) {
        throw new Error('Missing project identifier');
      }

      const response = await fileClientRef.current.readFile(scope, file.path, abortController.signal);
      if (!response.ok) {
        throw new Error(await readEditorFileError(response, 'Failed to load file'));
      }

      const data = await response.json();
      if (typeof data?.content !== 'string') {
        throw new Error('Invalid file response: missing text content');
      }

      if (!isStillCurrent()) {
        return;
      }

      tabViewCacheRef.current.delete(tabId);
      commitTabs((prev) => prev.map((tab) => (
        tab.id !== tabId
          ? tab
          : {
            ...tab,
            doc: {
              ...tab.doc,
              loadStatus: 'loaded',
              loadError: null,
              savedContent: data.content,
              draftContent: data.content,
              isDirty: false,
              isBinary: false,
              previewKind: null,
              deletedOnDisk: false,
              changedOnDisk: false,
              docRevision: tab.doc.docRevision + 1,
            },
          }
      )));
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        return;
      }
      if (!isStillCurrent()) {
        return;
      }
      const message = getEditorErrorMessage(error);
      const placeholder = `// Error loading file: ${message}\n// File: ${file.name}\n// Path: ${file.path}`;
      tabViewCacheRef.current.delete(tabId);
      commitTabs((prev) => prev.map((tab) => (
        tab.id !== tabId
          ? tab
          : {
            ...tab,
            doc: {
              ...tab.doc,
              loadStatus: 'error',
              loadError: message,
              savedContent: placeholder,
              draftContent: placeholder,
              isDirty: false,
              docRevision: tab.doc.docRevision + 1,
            },
          }
      )));
    } finally {
      if (abortControllersRef.current.get(tabId) === abortController) {
        abortControllersRef.current.delete(tabId);
      }
    }
  }, [commitTabs, resolveFileScope]);

  /** Asks the disk for a file's text. Never throws: a check that cannot be made must not stop opening or saving. */
  const readDiskVersion = useCallback(async (file: CodeEditorFile): Promise<DiskVersion> => {
    const scope = resolveFileScope(file);
    if (!scope) {
      return null;
    }
    try {
      const response = await fileClientRef.current.readFile(scope, file.path);
      if (!response.ok) {
        return response.status === 404 ? 'missing' : null;
      }
      const data = await response.json();
      return typeof data?.content === 'string' ? { content: data.content } : null;
    } catch {
      return null;
    }
  }, [resolveFileScope]);

  /**
   * Brings a loaded tab in line with what is on disk: a clean tab takes the newer text,
   * a tab with unsaved edits keeps them and is marked, so saving asks first.
   */
  const applyDiskVersion = useCallback((tabId: EditorTabId, disk: Exclude<DiskVersion, null>, repeatGoto: boolean) => {
    const target = tabsRef.current.find((tab) => tab.id === tabId);
    if (!target) {
      return;
    }
    const setDoc = (doc: Partial<EditorTabDocumentState>, tabChanges: Partial<EditorTab> = {}) => {
      commitTabs((prev) => prev.map((tab) => (
        tab.id === tabId ? { ...tab, ...tabChanges, doc: { ...tab.doc, ...doc } } : tab
      )));
    };

    if (disk === 'missing') {
      if (!target.doc.deletedOnDisk) {
        setDoc({ deletedOnDisk: true });
      }
      return;
    }
    if (disk.content === target.doc.savedContent) {
      if (target.doc.deletedOnDisk || target.doc.changedOnDisk) {
        setDoc({ deletedOnDisk: false, changedOnDisk: false });
      }
      return;
    }
    if (!target.doc.isDirty) {
      tabViewCacheRef.current.delete(tabId);
      setDoc({
        savedContent: disk.content,
        draftContent: disk.content,
        deletedOnDisk: false,
        changedOnDisk: false,
        docRevision: target.doc.docRevision + 1,
      }, repeatGoto && target.gotoTarget
        // The requested line was shown in the text just replaced; show it in this one.
        ? { gotoTarget: { ...target.gotoTarget, nonce: ++gotoNonceRef.current } }
        : {});
      return;
    }
    if (normalizeEditorLineEndings(disk.content) === normalizeEditorLineEndings(target.doc.draftContent)) {
      setDoc({ savedContent: disk.content, isDirty: false, deletedOnDisk: false, changedOnDisk: false });
      return;
    }
    setDoc({ deletedOnDisk: false, changedOnDisk: true });
  }, [commitTabs]);

  /** Re-reads a tab that is already loaded, without the loading screen: the agent may have changed the file since. */
  const refreshTab = useCallback(async (tabId: EditorTabId, repeatGoto: boolean): Promise<void> => {
    const target = tabsRef.current.find((tab) => tab.id === tabId);
    if (
      !target
      || target.mode !== 'file'
      || target.doc.previewKind
      || target.doc.isBinary
      || target.doc.saving
      || refreshingTabsRef.current.has(tabId)
    ) {
      return;
    }

    refreshingTabsRef.current.add(tabId);
    const disk = await readDiskVersion(target.file);
    refreshingTabsRef.current.delete(tabId);

    const latest = tabsRef.current.find((tab) => tab.id === tabId);
    if (
      disk === null
      || !latest
      || latest.doc.saving
      // Loaded again or saved meanwhile: that is newer than what was just read.
      || latest.doc.loadGeneration !== target.doc.loadGeneration
      || latest.doc.savedContent !== target.doc.savedContent
    ) {
      return;
    }
    applyDiskVersion(tabId, disk, repeatGoto);
  }, [applyDiskVersion, readDiskVersion]);

  /** For a tab about to be looked at: loads it the first time and after a failure, re-reads it otherwise. */
  const bringTabUpToDate = useCallback((tabId: EditorTabId, repeatGoto = false) => {
    const loadStatus = tabsRef.current.find((tab) => tab.id === tabId)?.doc.loadStatus;
    if (loadStatus === 'idle' || loadStatus === 'error') {
      void loadTabDocument(tabId);
    } else if (loadStatus === 'loaded') {
      void refreshTab(tabId, repeatGoto);
    }
  }, [loadTabDocument, refreshTab]);

  // Lazy hydration on initial mount: only fetch the active restored tab.
  useEffect(() => {
    if (activeTabIdRef.current) {
      void loadTabDocument(activeTabIdRef.current);
    }
  }, [loadTabDocument]);

  // The delayed write must not be lost with the page: a phone may drop it once it is out of sight.
  useEffect(() => {
    window.addEventListener('pagehide', flushPersistedTabs);
    document.addEventListener('visibilitychange', flushPersistedTabs);
    return () => {
      window.removeEventListener('pagehide', flushPersistedTabs);
      document.removeEventListener('visibilitychange', flushPersistedTabs);
      flushPersistedTabs();
    };
  }, [flushPersistedTabs]);

  const hasAnyDirtyTabs = useSyncExternalStore(subscribe, () => getState().hasAnyDirtyTabs);

  // Report dirty state upward (Track 1 RetainedWorkspaceHost LRU eviction guard).
  useEffect(() => {
    onDirtyStateChangeRef.current?.(hasAnyDirtyTabs);
  }, [hasAnyDirtyTabs]);

  // Reset dirty state and clean up timers/aborts on unmount.
  useEffect(() => () => {
    cleanupAllTabResources();
    onDirtyStateChangeRef.current?.(false);
  }, [cleanupAllTabResources]);

  // Window-level beforeunload guard while ANY tab (active or background) is dirty.
  useEffect(() => {
    if (!hasAnyDirtyTabs) {
      return undefined;
    }
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [hasAnyDirtyTabs]);

  const applyDiffReplacement = useCallback(
    (tabId: EditorTabId, diffInfo: CodeEditorDiffInfo, line?: number | null, col?: number | null) => {
      const nextGoto: CodeEditorGotoTarget | null = line != null
        ? { line, col: col ?? null, nonce: ++gotoNonceRef.current }
        : null;
      const now = nextTimestamp();

      commitTabs((prev) => prev.map((tab) => (
        tab.id !== tabId
          ? tab
          : {
            ...tab,
            file: {
              ...tab.file,
              diffInfo,
              line: line ?? null,
              col: col ?? null,
            },
            showDiff: true,
            gotoTarget: nextGoto ?? tab.gotoTarget,
            lastActivatedAt: now,
          }
      )));
      commitActiveTabId(tabId);
      void loadTabDocument(tabId);
    },
    [commitActiveTabId, commitTabs, loadTabDocument, nextTimestamp],
  );

  const openFile = useCallback(
    (filePath: string, options: EditorOpenFileOptions = {}): EditorTabId => {
      const project = options.fileProject ?? defaultProjectRef.current;
      const projectId = options.fileProject?.projectId ?? defaultProjectRef.current?.projectId;
      const fileApiBasePath = options.fileProject
        ? options.fileProject.fileApiBasePath
        : defaultProjectRef.current?.fileApiBasePath;
      const nodeId = options.nodeId;
      const fileRootLabel = options.fileProject?.fileRootLabel ?? defaultProjectRef.current?.fileRootLabel;
      const projectPath = project?.fullPath ?? project?.path;
      const mode: EditorTabMode = options.diffInfo ? 'diff' : 'file';
      const wantsPreview = options.pinned === true ? false : Boolean(options.preview);

      const tabId = buildEditorTabId({
        nodeId,
        fileApiBasePath,
        projectId,
        filePath,
        mode,
      });

      const currentActive = activeTabIdRef.current;
      if (currentActive && currentActive !== tabId) {
        captureActiveViewSnapshot();
      }
      commitHidden(false);

      const now = nextTimestamp();
      const nextGoto: CodeEditorGotoTarget | null = options.line != null
        ? { line: options.line, col: options.col ?? null, nonce: ++gotoNonceRef.current }
        : null;

      const existing = tabsRef.current.find((tab) => tab.id === tabId);
      if (existing) {
        if (mode === 'diff' && options.diffInfo) {
          const sameDiff = existing.file.diffInfo?.old_string === options.diffInfo.old_string
            && existing.file.diffInfo?.new_string === options.diffInfo.new_string;

          if (!sameDiff) {
            if (existing.doc.isDirty) {
              commitActiveTabId(tabId);
              const meta = computeTabDisambiguation(tabsRef.current).get(tabId);
              commitPendingClosePrompt({
                targetTabIds: [tabId],
                dirtyTabs: [
                  {
                    id: tabId,
                    name: existing.file.name,
                    path: existing.file.path,
                    rootLabel: existing.file.fileRootLabel,
                    disambiguation: meta?.disambiguation ?? null,
                  },
                ],
                kind: 'replace-diff',
                pendingDiffReplacement: {
                  tabId,
                  diffInfo: options.diffInfo,
                  line: options.line ?? null,
                  col: options.col ?? null,
                },
                saving: false,
                error: null,
              });
              return tabId;
            }

            if (!wantsPreview && existing.isPreview) {
              commitTabs((prev) => prev.map((tab) => (
                tab.id === tabId ? { ...tab, isPreview: false } : tab
              )));
            }
            applyDiffReplacement(tabId, options.diffInfo, options.line, options.col);
            return tabId;
          }
        }

        // Existing file tab (or identical diff tab): focus it, never dropping unsaved edits.
        commitTabs((prev) => prev.map((tab) => (
          tab.id !== tabId
            ? tab
            : {
              ...tab,
              isPreview: wantsPreview ? tab.isPreview : false,
              gotoTarget: nextGoto ?? tab.gotoTarget,
              lastActivatedAt: now,
              file: {
                ...tab.file,
                ...(fileRootLabel && !tab.file.fileRootLabel ? { fileRootLabel } : {}),
                ...(projectPath && !tab.file.projectPath ? { projectPath } : {}),
                ...(options.line !== undefined ? { line: options.line } : {}),
                ...(options.col !== undefined ? { col: options.col } : {}),
              },
            }
        )));
        commitActiveTabId(tabId);
        bringTabUpToDate(tabId, nextGoto !== null);
        return tabId;
      }

      // Create brand new tab
      const file: CodeEditorFile = {
        name: extractFileName(filePath),
        path: filePath,
        projectId,
        nodeId,
        fileApiBasePath,
        fileRootLabel,
        projectPath,
        diffInfo: options.diffInfo ?? null,
        line: options.line ?? null,
        col: options.col ?? null,
      };

      const newTab: EditorTab = {
        id: tabId,
        mode,
        file,
        isPreview: wantsPreview,
        isPinned: false,
        markdownPreview: false,
        showDiff: Boolean(options.diffInfo),
        gotoTarget: nextGoto,
        cursorPos: null,
        scrollTop: 0,
        doc: createInitialDocumentState(file),
        openedAt: now,
        lastActivatedAt: now,
      };

      let replacedTabId: EditorTabId | null = null;
      const evictedIds: EditorTabId[] = [];
      let softLimitHit = false;

      commitTabs((prev) => {
        let nextList: EditorTab[];

        if (wantsPreview) {
          const previewIndex = prev.findIndex(
            (tab) => tab.isPreview && !tab.isPinned && !tab.doc.isDirty,
          );
          if (previewIndex >= 0) {
            replacedTabId = prev[previewIndex].id;
            nextList = [...prev];
            nextList[previewIndex] = newTab;
          } else {
            nextList = [...prev, newTab];
          }
        } else {
          nextList = [...prev, newTab];
        }

        nextList = normalizeTabList(nextList);

        const limit = Math.max(1, maxTabsRef.current);
        while (nextList.length > limit) {
          // Never evict the active (new) tab, any dirty tab, or any pinned tab.
          const candidates = nextList.filter(
            (tab) => tab.id !== tabId && !tab.isPinned && !tab.doc.isDirty,
          );
          if (candidates.length === 0) {
            softLimitHit = true;
            break;
          }
          // Prefer preview tabs first, then least recently activated (LRU).
          candidates.sort((a, b) => {
            if (a.isPreview !== b.isPreview) {
              return a.isPreview ? -1 : 1;
            }
            if (a.lastActivatedAt !== b.lastActivatedAt) {
              return a.lastActivatedAt - b.lastActivatedAt;
            }
            return a.openedAt - b.openedAt;
          });
          const victim = candidates[0];
          evictedIds.push(victim.id);
          nextList = nextList.filter((tab) => tab.id !== victim.id);
        }

        return nextList;
      });

      if (replacedTabId) {
        cleanupTabResources(replacedTabId);
      }
      for (const evictedId of evictedIds) {
        cleanupTabResources(evictedId);
      }
      if (softLimitHit) {
        onNoticeRef.current?.(
          `More than ${maxTabsRef.current} unsaved or pinned tabs are open. Save or close some tabs to free space.`,
        );
      }

      commitActiveTabId(tabId);
      void loadTabDocument(tabId);
      return tabId;
    },
    [
      applyDiffReplacement,
      bringTabUpToDate,
      captureActiveViewSnapshot,
      cleanupTabResources,
      commitActiveTabId,
      commitHidden,
      commitPendingClosePrompt,
      commitTabs,
      loadTabDocument,
      nextTimestamp,
    ],
  );

  const activateTab = useCallback(
    (tabId: EditorTabId) => {
      const target = tabsRef.current.find((tab) => tab.id === tabId);
      if (!target) {
        return;
      }

      if (activeTabIdRef.current && activeTabIdRef.current !== tabId) {
        captureActiveViewSnapshot();
      }

      const now = nextTimestamp();
      commitTabs((prev) => prev.map((tab) => (
        tab.id === tabId ? { ...tab, lastActivatedAt: now } : tab
      )));
      commitActiveTabId(tabId);
      commitHidden(false);
      bringTabUpToDate(tabId);
    },
    [bringTabUpToDate, captureActiveViewSnapshot, commitActiveTabId, commitHidden, commitTabs, nextTimestamp],
  );

  const showEditor = useCallback(() => {
    if (!isHiddenRef.current) {
      return;
    }
    commitHidden(false);
    if (activeTabIdRef.current) {
      bringTabUpToDate(activeTabIdRef.current);
    }
  }, [bringTabUpToDate, commitHidden]);

  const hideEditor = useCallback(() => {
    commitHidden(true);
  }, [commitHidden]);

  const activateRelativeTab = useCallback(
    (delta: -1 | 1) => {
      const list = tabsRef.current;
      if (list.length <= 1) {
        return;
      }
      const currentIndex = list.findIndex((tab) => tab.id === activeTabIdRef.current);
      const baseIndex = currentIndex >= 0 ? currentIndex : 0;
      const nextIndex = (baseIndex + delta + list.length) % list.length;
      activateTab(list[nextIndex].id);
    },
    [activateTab],
  );

  const promotePreviewTab = useCallback(
    (tabId: EditorTabId) => {
      commitTabs((prev) => prev.map((tab) => (
        tab.id === tabId && tab.isPreview ? { ...tab, isPreview: false } : tab
      )));
    },
    [commitTabs],
  );

  const togglePinTab = useCallback(
    (tabId: EditorTabId) => {
      commitTabs((prev) => {
        const index = prev.findIndex((tab) => tab.id === tabId);
        if (index < 0) {
          return prev;
        }
        const target = prev[index];
        const remaining = prev.filter((tab) => tab.id !== tabId);
        const pinnedCount = getPinnedCount(remaining);

        if (target.isPinned) {
          // Unpin -> place immediately after the pinned prefix.
          const unpinnedTab: EditorTab = { ...target, isPinned: false };
          return [
            ...remaining.slice(0, pinnedCount),
            unpinnedTab,
            ...remaining.slice(pinnedCount),
          ];
        }

        // Pin -> promote out of preview and place at the end of the pinned prefix.
        const pinnedTab: EditorTab = { ...target, isPinned: true, isPreview: false };
        return [
          ...remaining.slice(0, pinnedCount),
          pinnedTab,
          ...remaining.slice(pinnedCount),
        ];
      });
    },
    [commitTabs],
  );

  const reorderTab = useCallback(
    (tabId: EditorTabId, targetIndex: number) => {
      commitTabs((prev) => {
        const fromIndex = prev.findIndex((tab) => tab.id === tabId);
        if (fromIndex < 0) {
          return prev;
        }
        const target = prev[fromIndex];
        const pinnedCount = getPinnedCount(prev);
        const minIndex = target.isPinned ? 0 : pinnedCount;
        const maxIndex = target.isPinned ? Math.max(0, pinnedCount - 1) : prev.length - 1;
        const clampedIndex = Math.max(minIndex, Math.min(targetIndex, maxIndex));

        if (clampedIndex === fromIndex && !target.isPreview) {
          return prev;
        }

        const next = [...prev];
        const [moved] = next.splice(fromIndex, 1);
        const promotedMoved: EditorTab = moved.isPreview ? { ...moved, isPreview: false } : moved;
        next.splice(clampedIndex, 0, promotedMoved);
        return next;
      });
    },
    [commitTabs],
  );

  const updateTabContent = useCallback(
    (tabId: EditorTabId, nextContent: string) => {
      // In use, so a window that becomes too narrow to dock it keeps it in sight.
      commitHidden(false);
      commitTabs((prev) => prev.map((tab) => {
        if (tab.id !== tabId) {
          return tab;
        }
        if (tab.doc.draftContent === nextContent) {
          return tab;
        }
        const isDirty = computeIsTabDirty({
          loadStatus: tab.doc.loadStatus,
          loadError: tab.doc.loadError,
          previewKind: tab.doc.previewKind,
          isBinary: tab.doc.isBinary,
          draftContent: nextContent,
          savedContent: tab.doc.savedContent,
        });
        return {
          ...tab,
          // Editing a preview tab immediately promotes it to a regular tab.
          isPreview: false,
          doc: {
            ...tab.doc,
            draftContent: nextContent,
            isDirty,
          },
        };
      }));
    },
    [commitHidden, commitTabs],
  );

  const saveTab = useCallback(
    async (tabId: EditorTabId, { overwrite = false }: { overwrite?: boolean } = {}): Promise<boolean> => {
      const targetTab = tabsRef.current.find((tab) => tab.id === tabId);
      if (!targetTab) {
        return false;
      }

      if (targetTab.doc.previewKind || targetTab.doc.isBinary) {
        return true;
      }

      if (targetTab.doc.loadStatus === 'loading' || targetTab.doc.loadStatus === 'error') {
        const errorMessage = targetTab.doc.loadError
          ?? 'Wait for the file to finish loading before saving';
        commitTabs((prev) => prev.map((tab) => (
          tab.id === tabId
            ? { ...tab, doc: { ...tab.doc, saveError: errorMessage } }
            : tab
        )));
        return false;
      }

      const contentToSave = targetTab.doc.draftContent;
      const saveGeneration = targetTab.doc.loadGeneration;
      const isStaleSave = () => {
        const latest = tabsRef.current.find((tab) => tab.id === tabId);
        return !latest || latest.doc.loadGeneration !== saveGeneration;
      };

      commitTabs((prev) => prev.map((tab) => (
        tab.id === tabId
          ? { ...tab, doc: { ...tab.doc, saving: true, saveError: null } }
          : tab
      )));

      // The save API takes no base version, so the disk is compared just before writing.
      if (!overwrite) {
        const disk = await readDiskVersion(targetTab.file);
        if (isStaleSave()) {
          return false;
        }
        if (
          disk !== null
          && disk !== 'missing'
          && disk.content !== targetTab.doc.savedContent
          && normalizeEditorLineEndings(disk.content) !== normalizeEditorLineEndings(contentToSave)
        ) {
          commitTabs((prev) => prev.map((tab) => (
            tab.id === tabId ? { ...tab, doc: { ...tab.doc, saving: false } } : tab
          )));
          // An unedited tab has nothing to save: it takes the newer text, or stays the diff it shows.
          if (targetTab.doc.isDirty || targetTab.mode === 'file') {
            applyDiskVersion(tabId, disk, false);
          }
          return !targetTab.doc.isDirty;
        }
      }

      try {
        const scope = resolveFileScope(targetTab.file);
        if (!scope) {
          throw new Error('Missing project identifier');
        }

        const response = await fileClientRef.current.saveFile(scope, targetTab.file.path, contentToSave);
        if (!response.ok) {
          throw new Error(await readEditorFileError(response, 'Save failed'));
        }

        try {
          await response.json();
        } catch {
          // Tolerate empty 200/204 responses from custom transport implementations.
        }

        if (isStaleSave()) {
          return false;
        }

        commitTabs((prev) => prev.map((tab) => {
          if (tab.id !== tabId) {
            return tab;
          }
          const isDirty = computeIsTabDirty({
            loadStatus: tab.doc.loadStatus,
            loadError: tab.doc.loadError,
            previewKind: tab.doc.previewKind,
            isBinary: tab.doc.isBinary,
            draftContent: tab.doc.draftContent,
            savedContent: contentToSave,
          });
          return {
            ...tab,
            doc: {
              ...tab.doc,
              savedContent: contentToSave,
              isDirty,
              saving: false,
              saveSuccess: true,
              saveError: null,
              deletedOnDisk: false,
              changedOnDisk: false,
            },
          };
        }));

        const previousTimer = saveSuccessTimersRef.current.get(tabId);
        if (previousTimer) {
          clearTimeout(previousTimer);
        }
        const timer = setTimeout(() => {
          saveSuccessTimersRef.current.delete(tabId);
          commitTabs((prev) => prev.map((tab) => (
            tab.id === tabId
              ? { ...tab, doc: { ...tab.doc, saveSuccess: false } }
              : tab
          )));
        }, 2000);
        saveSuccessTimersRef.current.set(tabId, timer);

        return true;
      } catch (error) {
        const message = getEditorErrorMessage(error);
        if (!isStaleSave()) {
          commitTabs((prev) => prev.map((tab) => (
            tab.id === tabId
              ? { ...tab, doc: { ...tab.doc, saving: false, saveError: message } }
              : tab
          )));
        }
        return false;
      }
    },
    [applyDiskVersion, commitTabs, readDiskVersion, resolveFileScope],
  );

  const saveActiveTab = useCallback(async (): Promise<boolean> => {
    const activeId = activeTabIdRef.current;
    if (!activeId) {
      return false;
    }
    return saveTab(activeId);
  }, [saveTab]);

  const requestReloadTab = useCallback(
    (tabId: EditorTabId) => {
      const target = tabsRef.current.find((tab) => tab.id === tabId);
      if (!target?.doc.isDirty) {
        void loadTabDocument(tabId);
        return;
      }
      commitPendingClosePrompt({
        targetTabIds: [tabId],
        dirtyTabs: [{ id: tabId, name: target.file.name, path: target.file.path }],
        kind: 'reload',
        saving: false,
        error: null,
      });
    },
    [commitPendingClosePrompt, loadTabDocument],
  );

  const downloadTab = useCallback((tabId: EditorTabId) => {
    const tab = tabsRef.current.find((t) => t.id === tabId);
    if (!tab || tab.doc.loadStatus !== 'loaded' || tab.doc.loadError) {
      return;
    }
    downloadBlob(new Blob([tab.doc.draftContent], { type: 'text/plain' }), tab.file.name);
  }, []);

  const downloadOriginalTab = useCallback(
    async (tabId: EditorTabId): Promise<void> => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (!tab) {
        throw new Error('Tab not found');
      }
      const scope = resolveFileScope(tab.file);
      if (!scope) {
        throw new Error('Missing project identifier');
      }
      const response = await fileClientRef.current.readFileBlob(scope, tab.file.path);
      if (!response.ok) {
        throw new Error(`Failed to download file (${response.status})`);
      }
      downloadBlob(await response.blob(), tab.file.name);
    },
    [resolveFileScope],
  );

  const toggleMarkdownPreview = useCallback(
    (tabId: EditorTabId) => {
      commitTabs((prev) => prev.map((tab) => (
        tab.id === tabId ? { ...tab, markdownPreview: !tab.markdownPreview } : tab
      )));
    },
    [commitTabs],
  );

  const toggleShowDiff = useCallback(
    (tabId: EditorTabId) => {
      commitTabs((prev) => prev.map((tab) => (
        tab.id === tabId ? { ...tab, showDiff: !tab.showDiff } : tab
      )));
    },
    [commitTabs],
  );

  const executeCloseTabIds = useCallback(
    (idsToClose: readonly EditorTabId[]) => {
      if (idsToClose.length === 0) {
        return;
      }

      const closingSet = new Set(idsToClose);
      const previousTabs = tabsRef.current;
      const previousActive = activeTabIdRef.current;

      const nextActiveId = computeNextActiveTabId(previousTabs, closingSet, previousActive);

      for (const id of closingSet) {
        cleanupTabResources(id);
      }

      const remaining = previousTabs.filter((tab) => !closingSet.has(tab.id));
      commitTabs(() => remaining);
      commitActiveTabId(nextActiveId);

      if (nextActiveId && nextActiveId !== previousActive) {
        bringTabUpToDate(nextActiveId);
      }
    },
    [bringTabUpToDate, cleanupTabResources, commitActiveTabId, commitTabs],
  );

  const requestCloseTargetIds = useCallback(
    (targetIds: readonly EditorTabId[], kind: 'single' | 'batch') => {
      const currentTabs = tabsRef.current;
      const targetSet = new Set(targetIds);
      const validTabs = currentTabs.filter((tab) => targetSet.has(tab.id));
      if (validTabs.length === 0) {
        return;
      }

      const dirtyTabs = validTabs.filter((tab) => tab.doc.isDirty);
      if (dirtyTabs.length === 0) {
        executeCloseTabIds(validTabs.map((tab) => tab.id));
        return;
      }

      const displayMeta = computeTabDisambiguation(currentTabs);
      commitPendingClosePrompt({
        targetTabIds: validTabs.map((tab) => tab.id),
        dirtyTabs: dirtyTabs.map((tab) => ({
          id: tab.id,
          name: tab.file.name,
          path: tab.file.path,
          rootLabel: tab.file.fileRootLabel,
          disambiguation: displayMeta.get(tab.id)?.disambiguation ?? null,
        })),
        kind,
        saving: false,
        error: null,
      });
    },
    [commitPendingClosePrompt, executeCloseTabIds],
  );

  const requestCloseTab = useCallback(
    (tabId: EditorTabId) => {
      requestCloseTargetIds([tabId], 'single');
    },
    [requestCloseTargetIds],
  );

  const requestCloseOtherTabs = useCallback(
    (tabId: EditorTabId) => {
      const targets = tabsRef.current
        .filter((tab) => tab.id !== tabId && !tab.isPinned)
        .map((tab) => tab.id);
      requestCloseTargetIds(targets, 'batch');
    },
    [requestCloseTargetIds],
  );

  const requestCloseTabsToRight = useCallback(
    (tabId: EditorTabId) => {
      const index = tabsRef.current.findIndex((tab) => tab.id === tabId);
      if (index < 0) {
        return;
      }
      const targets = tabsRef.current
        .slice(index + 1)
        .filter((tab) => !tab.isPinned)
        .map((tab) => tab.id);
      requestCloseTargetIds(targets, 'batch');
    },
    [requestCloseTargetIds],
  );

  const closeSavedTabs = useCallback(() => {
    const cleanUnpinnedIds = tabsRef.current
      .filter((tab) => !tab.doc.isDirty && !tab.isPinned)
      .map((tab) => tab.id);
    executeCloseTabIds(cleanUnpinnedIds);
  }, [executeCloseTabIds]);

  const requestCloseAllTabs = useCallback(() => {
    const allIds = tabsRef.current.map((tab) => tab.id);
    requestCloseTargetIds(allIds, allIds.length > 1 ? 'batch' : 'single');
  }, [requestCloseTargetIds]);

  const confirmSaveAndClose = useCallback(async () => {
    const prompt = pendingClosePromptRef.current;
    if (!prompt || prompt.saving || prompt.kind === 'reload') {
      return;
    }

    commitPendingClosePrompt({ ...prompt, saving: true, error: null });

    if (prompt.kind === 'replace-diff' && prompt.pendingDiffReplacement) {
      const { tabId, diffInfo, line, col } = prompt.pendingDiffReplacement;
      const saved = await saveTab(tabId);
      commitPendingClosePrompt(null);
      if (saved) {
        applyDiffReplacement(tabId, diffInfo, line, col);
      } else {
        activateTab(tabId);
      }
      return;
    }

    const dirtyIdSet = new Set(prompt.dirtyTabs.map((item) => item.id));
    const failedIds: EditorTabId[] = [];
    const succeededDirtyIds: EditorTabId[] = [];

    for (const dirtyItem of prompt.dirtyTabs) {
      const ok = await saveTab(dirtyItem.id);
      if (ok) {
        succeededDirtyIds.push(dirtyItem.id);
      } else {
        failedIds.push(dirtyItem.id);
      }
    }

    const cleanTargetIds = prompt.targetTabIds.filter((id) => !dirtyIdSet.has(id));
    const idsToClose = [...cleanTargetIds, ...succeededDirtyIds];

    commitPendingClosePrompt(null);

    if (idsToClose.length > 0) {
      executeCloseTabIds(idsToClose);
    }

    if (failedIds.length > 0) {
      activateTab(failedIds[0]);
    }
  }, [activateTab, applyDiffReplacement, commitPendingClosePrompt, executeCloseTabIds, saveTab]);

  const confirmDiscardAndClose = useCallback(() => {
    const prompt = pendingClosePromptRef.current;
    if (!prompt || prompt.saving) {
      return;
    }
    commitPendingClosePrompt(null);

    if (prompt.kind === 'replace-diff' && prompt.pendingDiffReplacement) {
      const { tabId, diffInfo, line, col } = prompt.pendingDiffReplacement;
      applyDiffReplacement(tabId, diffInfo, line, col);
      return;
    }
    if (prompt.kind === 'reload') {
      void loadTabDocument(prompt.targetTabIds[0]);
      return;
    }

    executeCloseTabIds(prompt.targetTabIds);
  }, [applyDiffReplacement, commitPendingClosePrompt, executeCloseTabIds, loadTabDocument]);

  const cancelPendingClose = useCallback(() => {
    const prompt = pendingClosePromptRef.current;
    if (!prompt || prompt.saving) {
      return;
    }
    commitPendingClosePrompt(null);
  }, [commitPendingClosePrompt]);

  const registerActiveViewCapture = useCallback(
    (capture: (() => TabViewSnapshot | null) | null) => {
      activeViewCaptureRef.current = capture;
    },
    [],
  );

  const getTabViewSnapshot = useCallback(
    (tabId: EditorTabId): TabViewSnapshot | null => tabViewCacheRef.current.get(tabId),
    [],
  );

  const recordTabScrollTop = useCallback(
    (tabId: EditorTabId, scrollTop: number) => {
      const rounded = Math.max(0, Math.round(scrollTop));
      const existing = tabViewCacheRef.current.get(tabId);
      if (existing) {
        tabViewCacheRef.current.set(tabId, { ...existing, scrollTop: rounded });
      }
      commitTabs((prev) => {
        const idx = prev.findIndex((tab) => tab.id === tabId);
        if (idx < 0 || Math.round(prev[idx].scrollTop) === rounded) {
          return prev;
        }
        const next = [...prev];
        next[idx] = { ...prev[idx], scrollTop: rounded };
        return next;
      });
    },
    [commitTabs],
  );

  const recordTabCursorPos = useCallback(
    (tabId: EditorTabId, cursorPos: EditorCursorPosition) => {
      commitTabs((prev) => {
        const idx = prev.findIndex((tab) => tab.id === tabId);
        if (idx < 0) {
          return prev;
        }
        const current = prev[idx].cursorPos;
        if (
          current
          && current.line === cursorPos.line
          && current.col === cursorPos.col
          && current.anchor === cursorPos.anchor
          && current.head === cursorPos.head
        ) {
          return prev;
        }
        const next = [...prev];
        next[idx] = { ...prev[idx], cursorPos };
        return next;
      });
    },
    [commitTabs],
  );

  const notifyFileRenamed = useCallback(
    (oldPath: string, newPath: string, scope?: Partial<EditorFileScope>) => {
      const normOld = normalizeTabPath(oldPath);
      const normNew = normalizeTabPath(newPath);
      if (!normOld || !normNew || normOld === normNew) {
        return;
      }

      let nextActiveId = activeTabIdRef.current;
      const migrations: Array<{ oldId: EditorTabId; newId: EditorTabId }> = [];

      commitTabs((prev) => {
        let changed = false;
        const updated = prev.map((tab) => {
          if (!isSameFileScope(tab, scope)) {
            return tab;
          }
          const normTabPath = normalizeTabPath(tab.file.path);
          let mappedPath: string | null = null;
          if (normTabPath === normOld) {
            mappedPath = newPath;
          } else if (normTabPath.startsWith(`${normOld}/`)) {
            const suffix = tab.file.path.replace(/\\/g, '/').slice(normOld.length);
            mappedPath = `${newPath.replace(/[/\\]+$/, '')}${suffix}`;
          }

          if (!mappedPath) {
            return tab;
          }

          changed = true;
          const newId = buildEditorTabId({
            nodeId: tab.file.nodeId,
            rootKey: tab.file.rootKey,
            fileApiBasePath: tab.file.fileApiBasePath,
            projectId: tab.file.projectId,
            filePath: mappedPath,
            mode: tab.mode,
          });
          migrations.push({ oldId: tab.id, newId });
          if (nextActiveId === tab.id) {
            nextActiveId = newId;
          }
          return {
            ...tab,
            id: newId,
            file: {
              ...tab.file,
              name: extractFileName(mappedPath),
              path: mappedPath,
            },
          };
        });

        if (!changed) {
          return prev;
        }

        // Deduplicate if the destination path was already open as another tab,
        // keeping the one with unsaved edits.
        const deduped = new Map<EditorTabId, EditorTab>();
        for (const tab of updated) {
          const kept = deduped.get(tab.id);
          if (!kept || (tab.doc.isDirty && !kept.doc.isDirty)) {
            deduped.set(tab.id, tab);
          }
        }
        return normalizeTabList([...deduped.values()]);
      });

      for (const { oldId, newId } of migrations) {
        tabViewCacheRef.current.migrate(oldId, newId);
      }
      if (nextActiveId !== activeTabIdRef.current) {
        commitActiveTabId(nextActiveId);
      }
    },
    [commitActiveTabId, commitTabs],
  );

  const notifyFileDeleted = useCallback(
    (filePath: string, scope?: Partial<EditorFileScope>) => {
      const normDeleted = normalizeTabPath(filePath);
      if (!normDeleted) {
        return;
      }

      const cleanToClose: EditorTabId[] = [];
      const dirtyToMark = new Set<EditorTabId>();

      for (const tab of tabsRef.current) {
        if (!isSameFileScope(tab, scope)) {
          continue;
        }
        const normTabPath = normalizeTabPath(tab.file.path);
        if (normTabPath === normDeleted || normTabPath.startsWith(`${normDeleted}/`)) {
          if (tab.doc.isDirty) {
            dirtyToMark.add(tab.id);
          } else {
            cleanToClose.push(tab.id);
          }
        }
      }

      if (dirtyToMark.size > 0) {
        commitTabs((prev) => prev.map((tab) => (
          dirtyToMark.has(tab.id)
            ? { ...tab, doc: { ...tab.doc, deletedOnDisk: true } }
            : tab
        )));
      }

      if (cleanToClose.length > 0) {
        executeCloseTabIds(cleanToClose);
      }
    },
    [commitTabs, executeCloseTabIds],
  );

  return useMemo<EditorTabsController>(
    () => ({
      subscribe,
      getState,
      fileClient,
      openFile,
      activateTab,
      activateRelativeTab,
      showEditor,
      hideEditor,
      promotePreviewTab,
      togglePinTab,
      reorderTab,
      updateTabContent,
      saveTab,
      saveActiveTab,
      requestReloadTab,
      downloadTab,
      downloadOriginalTab,
      toggleMarkdownPreview,
      toggleShowDiff,
      requestCloseTab,
      requestCloseOtherTabs,
      requestCloseTabsToRight,
      closeSavedTabs,
      requestCloseAllTabs,
      confirmSaveAndClose,
      confirmDiscardAndClose,
      cancelPendingClose,
      registerActiveViewCapture,
      getTabViewSnapshot,
      recordTabScrollTop,
      recordTabCursorPos,
      notifyFileRenamed,
      notifyFileDeleted,
    }),
    [
      subscribe,
      getState,
      fileClient,
      openFile,
      activateTab,
      activateRelativeTab,
      showEditor,
      hideEditor,
      promotePreviewTab,
      togglePinTab,
      reorderTab,
      updateTabContent,
      saveTab,
      saveActiveTab,
      requestReloadTab,
      downloadTab,
      downloadOriginalTab,
      toggleMarkdownPreview,
      toggleShowDiff,
      requestCloseTab,
      requestCloseOtherTabs,
      requestCloseTabsToRight,
      closeSavedTabs,
      requestCloseAllTabs,
      confirmSaveAndClose,
      confirmDiscardAndClose,
      cancelPendingClose,
      registerActiveViewCapture,
      getTabViewSnapshot,
      recordTabScrollTop,
      recordTabCursorPos,
      notifyFileRenamed,
      notifyFileDeleted,
    ],
  );
}

/** The controller together with its current state, for a component that shows the tabs itself. */
export function useEditorTabs(options: UseEditorTabsOptions): EditorTabsController & EditorTabsState {
  const controller = useEditorTabsController(options);
  const state = useEditorTabsState(controller);
  return useMemo(() => ({ ...controller, ...state }), [controller, state]);
}

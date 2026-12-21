import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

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
  PendingClosePrompt,
  PersistedEditorTabV1,
  TabViewSnapshot,
  UseEditorTabsOptions,
} from '@/modules/code-editor/types/editorTabs';
import { isBinaryFile } from '@/modules/code-editor/utils/binaryFile';
import {
  computeIsTabDirty,
  defaultEditorFileClient,
  getEditorErrorMessage,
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
  savePersistedWorkspaceTabs,
} from '@/modules/code-editor/utils/tabPersistence';
import { TabViewCache } from '@/modules/code-editor/utils/tabViewCache';

export const DEFAULT_MAX_OPEN_TABS = 20;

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

/**
 * Core multi-tab code editor state machine.
 * Reusable across standalone CloudCLI and Track 1's Unified React Shell via DI `fileClient`.
 */
export function useEditorTabs({
  persistenceScopeKey,
  defaultProject,
  fileClient = defaultEditorFileClient,
  storage,
  maxTabs = DEFAULT_MAX_OPEN_TABS,
  onDirtyStateChange,
  onNotice,
}: UseEditorTabsOptions): EditorTabsController {
  const clockRef = useRef(0);
  const nextTimestamp = useCallback(() => {
    const now = Date.now();
    clockRef.current = now > clockRef.current ? now : clockRef.current + 1;
    return clockRef.current;
  }, []);

  const initialHydration = useMemo(() => {
    const persisted = loadPersistedWorkspaceTabs(persistenceScopeKey, storage);
    if (!persisted || persisted.tabs.length === 0) {
      return { tabs: [] as EditorTab[], activeTabId: null as EditorTabId | null };
    }
    const baseTime = Date.now();
    const tabs = normalizeTabList(
      persisted.tabs.map((item, idx) => hydratePersistedTab(item, baseTime + idx)),
    );
    const activeTabId = persisted.activeTabId && tabs.some((t) => t.id === persisted.activeTabId)
      ? persisted.activeTabId
      : (tabs[0]?.id ?? null);
    return { tabs, activeTabId };
    // Initial state only; scope changes are handled explicitly by the scope-switch effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const [tabs, setTabsState] = useState<EditorTab[]>(initialHydration.tabs);
  const [activeTabId, setActiveTabIdState] = useState<EditorTabId | null>(initialHydration.activeTabId);
  const [pendingClosePrompt, setPendingClosePromptState] = useState<PendingClosePrompt | null>(null);

  const tabsRef = useRef<EditorTab[]>(tabs);
  const activeTabIdRef = useRef<EditorTabId | null>(activeTabId);
  const pendingClosePromptRef = useRef<PendingClosePrompt | null>(pendingClosePrompt);
  const tabViewCacheRef = useRef<TabViewCache>(new TabViewCache());
  const activeViewCaptureRef = useRef<(() => TabViewSnapshot | null) | null>(null);
  const abortControllersRef = useRef<Map<EditorTabId, AbortController>>(new Map());
  const saveSuccessTimersRef = useRef<Map<EditorTabId, ReturnType<typeof setTimeout>>>(new Map());
  const gotoNonceRef = useRef(0);
  const hydratedScopeRef = useRef<string | null>(persistenceScopeKey);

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

  const commitTabs = useCallback((updater: (prev: EditorTab[]) => EditorTab[]) => {
    const next = updater(tabsRef.current);
    tabsRef.current = next;
    setTabsState(next);
    return next;
  }, []);

  const commitActiveTabId = useCallback((nextId: EditorTabId | null) => {
    activeTabIdRef.current = nextId;
    setActiveTabIdState(nextId);
  }, []);

  const commitPendingClosePrompt = useCallback(
    (next: PendingClosePrompt | null | ((prev: PendingClosePrompt | null) => PendingClosePrompt | null)) => {
      const resolved = typeof next === 'function' ? next(pendingClosePromptRef.current) : next;
      pendingClosePromptRef.current = resolved;
      setPendingClosePromptState(resolved);
      return resolved;
    },
    [],
  );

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

  // Lazy hydration on initial mount: only fetch the active restored tab.
  useEffect(() => {
    const initialActive = activeTabIdRef.current;
    if (initialActive) {
      const tab = tabsRef.current.find((t) => t.id === initialActive);
      if (tab && tab.doc.loadStatus === 'idle') {
        void loadTabDocument(initialActive);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Re-hydrate when persistenceScopeKey changes (e.g. switching workspace project).
  useEffect(() => {
    if (hydratedScopeRef.current === persistenceScopeKey) {
      return;
    }
    hydratedScopeRef.current = persistenceScopeKey;
    cleanupAllTabResources();
    commitPendingClosePrompt(null);

    const persisted = loadPersistedWorkspaceTabs(persistenceScopeKey, storageRef.current);
    if (!persisted || persisted.tabs.length === 0) {
      commitTabs(() => []);
      commitActiveTabId(null);
      return;
    }

    const baseTime = nextTimestamp();
    const restoredTabs = normalizeTabList(
      persisted.tabs.map((item, idx) => hydratePersistedTab(item, baseTime + idx)),
    );
    const nextActive = persisted.activeTabId && restoredTabs.some((t) => t.id === persisted.activeTabId)
      ? persisted.activeTabId
      : (restoredTabs[0]?.id ?? null);

    commitTabs(() => restoredTabs);
    commitActiveTabId(nextActive);

    if (nextActive) {
      void loadTabDocument(nextActive);
    }
  }, [
    persistenceScopeKey,
    cleanupAllTabResources,
    commitPendingClosePrompt,
    commitTabs,
    commitActiveTabId,
    loadTabDocument,
    nextTimestamp,
  ]);

  // Persist metadata whenever tabs or activeTabId change.
  useEffect(() => {
    if (hydratedScopeRef.current !== persistenceScopeKey) {
      return;
    }
    savePersistedWorkspaceTabs(
      persistenceScopeKey,
      { tabs, activeTabId },
      storageRef.current,
    );
  }, [persistenceScopeKey, tabs, activeTabId]);

  const dirtyTabCount = useMemo(
    () => tabs.reduce((count, tab) => (tab.doc.isDirty ? count + 1 : count), 0),
    [tabs],
  );
  const hasAnyDirtyTabs = dirtyTabCount > 0;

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

        // Existing file tab (or identical diff tab): focus without reloading or dropping unsaved edits.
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

        if (existing.doc.loadStatus === 'idle') {
          void loadTabDocument(tabId);
        }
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
      captureActiveViewSnapshot,
      cleanupTabResources,
      commitActiveTabId,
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

      if (target.doc.loadStatus === 'idle') {
        void loadTabDocument(tabId);
      }
    },
    [captureActiveViewSnapshot, commitActiveTabId, commitTabs, loadTabDocument, nextTimestamp],
  );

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
    [commitTabs],
  );

  const saveTab = useCallback(
    async (tabId: EditorTabId): Promise<boolean> => {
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
    [commitTabs, resolveFileScope],
  );

  const saveActiveTab = useCallback(async (): Promise<boolean> => {
    const activeId = activeTabIdRef.current;
    if (!activeId) {
      return false;
    }
    return saveTab(activeId);
  }, [saveTab]);

  const reloadTab = useCallback(
    async (tabId: EditorTabId): Promise<void> => {
      await loadTabDocument(tabId);
    },
    [loadTabDocument],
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

      if (previousActive && !closingSet.has(previousActive)) {
        // Active tab stays open; no need to change activeTabId.
      } else if (previousActive) {
        // Active tab is closing; no snapshot needed.
      }

      const nextActiveId = computeNextActiveTabId(previousTabs, closingSet, previousActive);

      for (const id of closingSet) {
        cleanupTabResources(id);
      }

      const remaining = previousTabs.filter((tab) => !closingSet.has(tab.id));
      commitTabs(() => remaining);
      commitActiveTabId(nextActiveId);

      if (nextActiveId) {
        const nextTab = remaining.find((tab) => tab.id === nextActiveId);
        if (nextTab && nextTab.doc.loadStatus === 'idle') {
          void loadTabDocument(nextActiveId);
        }
      }
    },
    [cleanupTabResources, commitActiveTabId, commitTabs, loadTabDocument],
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
    if (!prompt || prompt.saving) {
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

    executeCloseTabIds(prompt.targetTabIds);
  }, [applyDiffReplacement, commitPendingClosePrompt, executeCloseTabIds]);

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

        // Deduplicate if the destination path was already open as another tab.
        const deduped: EditorTab[] = [];
        const seen = new Set<EditorTabId>();
        for (const tab of updated) {
          if (!seen.has(tab.id)) {
            seen.add(tab.id);
            deduped.push(tab);
          }
        }
        return normalizeTabList(deduped);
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

  const activeTab = useMemo(
    () => (activeTabId ? tabs.find((tab) => tab.id === activeTabId) ?? null : null),
    [tabs, activeTabId],
  );

  return useMemo<EditorTabsController>(
    () => ({
      tabs,
      activeTabId,
      activeTab,
      hasAnyDirtyTabs,
      dirtyTabCount,
      pendingClosePrompt,
      fileClient,
      openFile,
      activateTab,
      activateRelativeTab,
      promotePreviewTab,
      togglePinTab,
      reorderTab,
      updateTabContent,
      saveTab,
      saveActiveTab,
      reloadTab,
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
      tabs,
      activeTabId,
      activeTab,
      hasAnyDirtyTabs,
      dirtyTabCount,
      pendingClosePrompt,
      fileClient,
      openFile,
      activateTab,
      activateRelativeTab,
      promotePreviewTab,
      togglePinTab,
      reorderTab,
      updateTabContent,
      saveTab,
      saveActiveTab,
      reloadTab,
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

import type { MouseEvent, MutableRefObject } from 'react';

import type {
  CodeEditorDiffInfo,
  CodeEditorFile,
  CodeEditorGotoTarget,
  PreviewKind,
  Project,
} from '@/shared/types';

export type EditorTabId = string;

export type EditorTabMode = 'file' | 'diff';

export type EditorTabIdentityInput = {
  /** Explicit node identifier from Track 1 Unified Shell; omitted in standalone/iframe mode. */
  nodeId?: string;
  /** Optional explicit root key override. */
  rootKey?: string;
  /** Existing CloudCLI node gateway prefix, e.g. `/cloudcli/node-a/` or `/machines/node-a/`. */
  fileApiBasePath?: string;
  /** Node-local DB projectId; falls back to workspace projectPath when omitted. */
  projectId?: string;
  /** Absolute or project-relative file path. */
  filePath: string;
  /** Live editable file buffer vs transient tool/git diff snapshot. */
  mode: EditorTabMode;
};

export type EditorTabLoadStatus = 'idle' | 'loading' | 'loaded' | 'error';

export type EditorCursorPosition = {
  /** 1-based line number. */
  line: number;
  /** 1-based column number. */
  col: number;
  /** CodeMirror selection anchor character offset. */
  anchor: number;
  /** CodeMirror selection head character offset. */
  head: number;
};

export type EditorTabDocumentState = {
  loadStatus: EditorTabLoadStatus;
  loadError: string | null;
  /** Last text loaded from disk or written by a successful save (or diffInfo.new_string). */
  savedContent: string;
  /** Current text buffer synchronized with CodeMirror. */
  draftContent: string;
  /** Derived LF-normalized dirty flag (always false for loadError/binary/preview/loading). */
  isDirty: boolean;
  isBinary: boolean;
  previewKind: PreviewKind | null;
  saving: boolean;
  saveSuccess: boolean;
  saveError: string | null;
  /** Incremented on every disk load or diff reload; validates cached TabViewSnapshot. */
  docRevision: number;
  /** Per-tab request generation counter isolating slow reads and stale saves. */
  loadGeneration: number;
  /** Soft indicator when an open dirty tab's backing file was deleted from the file tree. */
  deletedOnDisk?: boolean;
  /**
   * The file on disk is no longer the one this tab was loaded from, while the tab
   * holds unsaved edits: saving asks first instead of overwriting the newer version.
   */
  changedOnDisk?: boolean;
};

export type EditorTab = {
  id: EditorTabId;
  mode: EditorTabMode;
  file: CodeEditorFile;
  /** Italic preview tab: replaced in-place by the next preview open; promoted on edit/dblclick/drag/pin. */
  isPreview: boolean;
  /** Pinned tab: always sorted in the left prefix; protected from middle-click/LRU/Close Others. */
  isPinned: boolean;
  /** Per-tab view preferences. */
  markdownPreview: boolean;
  showDiff: boolean;
  /** One-shot line/column jump target. */
  gotoTarget: CodeEditorGotoTarget | null;
  /** Lightweight metadata snapshot for footer and persistence. */
  cursorPos: EditorCursorPosition | null;
  scrollTop: number;
  /** Document buffer and I/O state. */
  doc: EditorTabDocumentState;
  openedAt: number;
  lastActivatedAt: number;
};

export type TabViewSnapshot = {
  docRevision: number;
  /** Guards against mismatch with current draftContent after reload. */
  docLength: number;
  /** Null when degraded for large documents (> 512 KB): restores cursor and scroll only. */
  editorStateJson: unknown | null;
  scrollTop: number;
  scrollLeft: number;
  cursorPos: EditorCursorPosition;
};

export type PendingClosePrompt = {
  /** All tab IDs to close on confirm (including clean tabs so Cancel is 100% atomic). */
  targetTabIds: EditorTabId[];
  /** Subset of targetTabIds that currently have unsaved edits. */
  dirtyTabs: Array<{
    id: EditorTabId;
    name: string;
    path: string;
    rootLabel?: string;
    disambiguation?: string | null;
  }>;
  /** Close scenario: single tab, batch close, replacing a dirty diff tab's payload, or reloading a dirty tab from disk. */
  kind: 'single' | 'batch' | 'replace-diff' | 'reload';
  /** Payload to apply when confirming a `replace-diff` prompt. */
  pendingDiffReplacement?: {
    tabId: EditorTabId;
    diffInfo: CodeEditorDiffInfo;
    line?: number | null;
    col?: number | null;
  };
  /** Disables actions while Save & Close is in flight. */
  saving: boolean;
  error: string | null;
};

export type EditorFileScope = {
  projectId: string;
  nodeId?: string;
  fileApiBasePath?: string;
};

export type EditorFileClient = {
  readFile: (scope: EditorFileScope, filePath: string, signal?: AbortSignal) => Promise<Response>;
  saveFile: (scope: EditorFileScope, filePath: string, content: string) => Promise<Response>;
  readFileBlob: (scope: EditorFileScope, filePath: string, signal?: AbortSignal) => Promise<Response>;
};

export type EditorOpenFileOptions = {
  diffInfo?: CodeEditorDiffInfo | null;
  line?: number | null;
  col?: number | null;
  /** Overrides defaultProject for multi-root FileTree opens across nodes/repos. */
  fileProject?: Project;
  /** Explicit node identifier (Track 1 Unified Shell). */
  nodeId?: string;
  /** true = preview tab (single-click/links); false = regular tab (double-click/palette). */
  preview?: boolean;
  /** Track 1 §6.1 alias: true opens as non-preview regular tab (equivalent to preview: false). */
  pinned?: boolean;
};

export type UseEditorTabsOptions = {
  /**
   * Persistence scope key, one per machine (`editorTabsScopeOf`); null disables persistence.
   * Read once on mount: the open tabs, and their unsaved edits, stay for the life of the workspace.
   */
  persistenceScopeKey: string | null;
  /** Default project context for callers that do not pass fileProject. */
  defaultProject: Project | null;
  /** File transport client; defaults to CloudCLI `@/shared/api`. */
  fileClient?: EditorFileClient;
  /** Storage backend; defaults to `window.localStorage`, pass `null` to disable. */
  storage?: Storage | null;
  /** Maximum open tabs per workspace before LRU eviction (default: 20). */
  maxTabs?: number;
  /** Called whenever any tab's dirty state flips (and reset to false on unmount). */
  onDirtyStateChange?: (hasDirtyTabs: boolean) => void;
  /** Optional non-blocking notice callback (e.g. soft limit exceeded when all tabs are dirty/pinned). */
  onNotice?: (message: string) => void;
};

export type PersistedEditorTabV1 = {
  id: EditorTabId;
  file: {
    name: string;
    path: string;
    projectId?: string;
    nodeId?: string;
    rootKey?: string;
    fileApiBasePath?: string;
    fileRootLabel?: string;
    fileRootBadge?: string;
    projectPath?: string;
  };
  isPinned: boolean;
  isPreview: boolean;
  markdownPreview?: boolean;
  cursorPos?: { line: number; col: number } | null;
  scrollTop?: number;
};

export type PersistedWorkspaceTabsV1 = {
  version: 1;
  updatedAt: number;
  activeTabId: EditorTabId | null;
  editorWidth?: number;
  tabs: PersistedEditorTabV1[];
};

export type TabDisplayMeta = {
  disambiguation: string | null;
  rootBadge: string | null;
  tooltip: string;
};

/** What the open tabs are now. Changes on every keystroke, so only the editor itself renders from it. */
export type EditorTabsState = {
  tabs: readonly EditorTab[];
  activeTabId: EditorTabId | null;
  activeTab: EditorTab | null;
  hasAnyDirtyTabs: boolean;
  dirtyTabCount: number;
  pendingClosePrompt: PendingClosePrompt | null;
  /**
   * Out of sight while the editor would cover the chat (a phone, or the popped-out
   * editor): after a page load, until a file is opened, and after "back to chat".
   * The docked editor shows its tabs regardless.
   */
  isHidden: boolean;
};

/**
 * The editor's actions, with its state to subscribe to. The object stays the same
 * while the tabs change, so passing it down re-renders nothing by itself.
 */
export type EditorTabsController = {
  subscribe: (listener: () => void) => () => void;
  getState: () => EditorTabsState;
  fileClient: EditorFileClient;

  // Open & activate
  openFile: (filePath: string, options?: EditorOpenFileOptions) => EditorTabId;
  activateTab: (tabId: EditorTabId) => void;
  activateRelativeTab: (delta: -1 | 1) => void;

  // Show & hide while floating
  showEditor: () => void;
  hideEditor: () => void;

  // Preview / Pin / Reorder
  promotePreviewTab: (tabId: EditorTabId) => void;
  togglePinTab: (tabId: EditorTabId) => void;
  reorderTab: (tabId: EditorTabId, targetIndex: number) => void;

  // Edit & Save
  updateTabContent: (tabId: EditorTabId, nextContent: string) => void;
  /** Resolves false when nothing was written, also when the file changed on disk and `overwrite` is not set. */
  saveTab: (tabId: EditorTabId, options?: { overwrite?: boolean }) => Promise<boolean>;
  saveActiveTab: () => Promise<boolean>;
  /** Loads the tab from disk again; asks first when that would discard unsaved edits. */
  requestReloadTab: (tabId: EditorTabId) => void;
  downloadTab: (tabId: EditorTabId) => void;
  downloadOriginalTab: (tabId: EditorTabId) => Promise<void>;

  // Per-tab view toggles
  toggleMarkdownPreview: (tabId: EditorTabId) => void;
  toggleShowDiff: (tabId: EditorTabId) => void;

  // Close actions (guarded)
  requestCloseTab: (tabId: EditorTabId) => void;
  requestCloseOtherTabs: (tabId: EditorTabId) => void;
  requestCloseTabsToRight: (tabId: EditorTabId) => void;
  closeSavedTabs: () => void;
  requestCloseAllTabs: () => void;

  // Unsaved changes dialog actions
  confirmSaveAndClose: () => Promise<void>;
  confirmDiscardAndClose: () => void;
  cancelPendingClose: () => void;

  // View snapshot bridge (registered by CodeEditorSurface)
  registerActiveViewCapture: (capture: (() => TabViewSnapshot | null) | null) => void;
  getTabViewSnapshot: (tabId: EditorTabId) => TabViewSnapshot | null;
  recordTabScrollTop: (tabId: EditorTabId, scrollTop: number) => void;
  recordTabCursorPos: (tabId: EditorTabId, cursorPos: EditorCursorPosition) => void;

  // External file-tree mutations
  notifyFileRenamed: (oldPath: string, newPath: string, scope?: Partial<EditorFileScope>) => void;
  notifyFileDeleted: (filePath: string, scope?: Partial<EditorFileScope>) => void;
};

export type EditorSidebarProps = {
  /** Multi-tab controller from useEditorTabs or useEditorSidebar().tabsController. */
  controller: EditorTabsController;
  isMobile: boolean;
  editorExpanded: boolean;
  editorWidth: number;
  hasManualWidth: boolean;
  resizeHandleRef: MutableRefObject<HTMLDivElement | null>;
  onResizeStart: (event: MouseEvent<HTMLDivElement>) => void;
  onToggleEditorExpand: () => void;
  /** Optional fallback project root path for Copy Relative Path. */
  projectPath?: string;
  fillSpace?: boolean;
  /** Optional theme override; defaults to CloudCLI ThemeContext. */
  isDarkMode?: boolean;
  /** Optional settings handler; defaults to PaletteOpsContext.openSettings('appearance'). */
  onOpenSettings?: () => void;
  /** Optional dirty-state notification callback. */
  onDirtyStateChange?: (hasDirtyTabs: boolean) => void;
  /** Called when the last tab closes so the host can reset expanded/layout state. */
  onAllTabsClosed?: () => void;
};

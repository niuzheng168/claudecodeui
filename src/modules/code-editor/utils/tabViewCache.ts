import { historyField } from '@codemirror/commands';
import { foldState } from '@codemirror/language';
import type { StateField } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';

import type {
  EditorCursorPosition,
  EditorTabId,
  TabViewSnapshot,
} from '@/modules/code-editor/types/editorTabs';

export const EDITOR_PERSISTED_FIELDS: Record<string, StateField<unknown>> = {
  history: historyField as StateField<unknown>,
  fold: foldState as StateField<unknown>,
};

/**
 * Documents larger than 512 KB skip full history/fold JSON serialization to
 * keep memory bounded, falling back to cursor + scroll position restoration.
 */
export const MAX_SERIALIZED_HISTORY_DOC_CHARS = 512_000;

export function readCursorPositionFromView(view: EditorView): EditorCursorPosition {
  const { anchor, head } = view.state.selection.main;
  const lineObj = view.state.doc.lineAt(head);
  return {
    line: lineObj.number,
    col: head - lineObj.from + 1,
    anchor,
    head,
  };
}

/**
 * Captures a synchronous view snapshot (CodeMirror 6 history + fold JSON,
 * selection/cursor, and scroll offsets) from a live EditorView.
 */
export function captureEditorViewSnapshot(
  view: EditorView,
  docRevision: number,
): TabViewSnapshot {
  const scrollDOM = view.scrollDOM;
  const scrollTop = typeof scrollDOM?.scrollTop === 'number' ? scrollDOM.scrollTop : 0;
  const scrollLeft = typeof scrollDOM?.scrollLeft === 'number' ? scrollDOM.scrollLeft : 0;
  const cursorPos = readCursorPositionFromView(view);
  const docLength = view.state.doc.length;

  let editorStateJson: unknown | null = null;
  if (
    docLength <= MAX_SERIALIZED_HISTORY_DOC_CHARS
    && typeof view.state.toJSON === 'function'
  ) {
    try {
      editorStateJson = view.state.toJSON(EDITOR_PERSISTED_FIELDS);
    } catch {
      // Lightweight EditorView stubs in tests or states without history/fold fall back cleanly.
      editorStateJson = null;
    }
  }

  return {
    docRevision,
    docLength,
    editorStateJson,
    scrollTop,
    scrollLeft,
    cursorPos,
  };
}

/**
 * In-memory per-workspace cache holding CodeMirror 6 state snapshots across tab switches.
 * Never persisted to localStorage.
 */
export class TabViewCache {
  private readonly snapshots = new Map<EditorTabId, TabViewSnapshot>();

  get(tabId: EditorTabId): TabViewSnapshot | null {
    return this.snapshots.get(tabId) ?? null;
  }

  set(tabId: EditorTabId, snapshot: TabViewSnapshot): void {
    this.snapshots.set(tabId, snapshot);
  }

  delete(tabId: EditorTabId): void {
    this.snapshots.delete(tabId);
  }

  migrate(oldTabId: EditorTabId, newTabId: EditorTabId): void {
    if (oldTabId === newTabId) {
      return;
    }
    const existing = this.snapshots.get(oldTabId);
    if (existing) {
      this.snapshots.delete(oldTabId);
      this.snapshots.set(newTabId, existing);
    }
  }

  clear(): void {
    this.snapshots.clear();
  }
}

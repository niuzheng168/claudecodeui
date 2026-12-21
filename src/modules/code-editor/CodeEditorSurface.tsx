import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import CodeMirror from '@uiw/react-codemirror';
import { EditorView } from '@codemirror/view';
import type { ViewUpdate } from '@codemirror/view';
import { oneDark } from '@codemirror/theme-one-dark';
import type { Extension } from '@codemirror/state';

import type { CodeEditorGotoTarget } from '@/shared/types';
import type { EditorCursorPosition, TabViewSnapshot } from '@/modules/code-editor/types/editorTabs';
import { setGotoLineHighlightEffect } from '@/modules/code-editor/utils/editorExtensions';
import {
  captureEditorViewSnapshot,
  EDITOR_PERSISTED_FIELDS,
  readCursorPositionFromView,
} from '@/modules/code-editor/utils/tabViewCache';
import MarkdownPreview from '@/modules/code-editor/markdown/MarkdownPreview';

const SCROLL_THROTTLE_MS = 150;
const GOTO_FLASH_DURATION_MS = 1500;

type CodeEditorSurfaceProps = {
  content: string;
  onChange: (value: string) => void;
  markdownPreview: boolean;
  isMarkdownFile: boolean;
  isDarkMode: boolean;
  fontSize: number;
  showLineNumbers: boolean;
  extensions: Extension[];
  // Line (and optional col) to reveal once the document is loaded (`path:line:col` references).
  gotoTarget?: CodeEditorGotoTarget | null;
  /** Document revision used to validate cached CM6 state snapshots. */
  docRevision?: number;
  /** Cached CM6 snapshot captured when leaving this tab. */
  restoredSnapshot?: TabViewSnapshot | null;
  /** Fallback persisted scrollTop when no in-memory snapshot exists (e.g. after page reload). */
  restoredScrollTop?: number;
  /** Registers a synchronous snapshot capture callback with useEditorTabs. */
  onRegisterViewCapture?: (capture: (() => TabViewSnapshot | null) | null) => void;
  /** Trailing-throttled scroll position updates for reload resilience. */
  onScrollTopChange?: (scrollTop: number) => void;
  /** Live cursor position updates for the footer status bar. */
  onCursorChange?: (cursorPos: EditorCursorPosition) => void;
};

/** Rendered by CodeEditor / CodeEditorView inside the code-editor module to show either the CodeMirror editing surface or the markdown preview. */
export default function CodeEditorSurface({
  content,
  onChange,
  markdownPreview,
  isMarkdownFile,
  isDarkMode,
  fontSize,
  showLineNumbers,
  extensions,
  gotoTarget = null,
  docRevision = 0,
  restoredSnapshot = null,
  restoredScrollTop = 0,
  onRegisterViewCapture,
  onScrollTopChange,
  onCursorChange,
}: CodeEditorSurfaceProps) {
  // Tracked as state, not a ref: the editor view is created after the first
  // render, and a ref would not re-run effects once it lands.
  const [view, setView] = useState<EditorView | null>(null);
  const docRevisionRef = useRef(docRevision);

  // The last request already jumped to. `content` is the editor's own state and
  // changes on every keystroke, so without this the caret would be dragged back
  // to the requested line while the file is being edited.
  const jumpedToRef = useRef<CodeEditorGotoTarget | null>(null);
  const restoredForViewRef = useRef<EditorView | null>(null);
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const onScrollTopChangeRef = useRef(onScrollTopChange);
  const onCursorChangeRef = useRef(onCursorChange);

  useEffect(() => {
    docRevisionRef.current = docRevision;
    onScrollTopChangeRef.current = onScrollTopChange;
    onCursorChangeRef.current = onCursorChange;
  }, [docRevision, onCursorChange, onScrollTopChange]);

  // Freeze initialState once per mounted surface instance so typing never
  // triggers `useCodeMirror` to re-run `EditorState.fromJSON`.
  const [initialState] = useState<
    { json: unknown; fields: typeof EDITOR_PERSISTED_FIELDS } | undefined
  >(() => {
    if (
      restoredSnapshot
      && restoredSnapshot.editorStateJson !== null
      && restoredSnapshot.docRevision === docRevision
      && restoredSnapshot.docLength === content.length
    ) {
      return {
        json: restoredSnapshot.editorStateJson,
        fields: EDITOR_PERSISTED_FIELDS,
      };
    }
    return undefined;
  });

  // Register synchronous snapshot capture with useEditorTabs while this view is live.
  useEffect(() => {
    if (!onRegisterViewCapture) {
      return undefined;
    }
    if (!view) {
      onRegisterViewCapture(null);
      return undefined;
    }
    const capture = () => captureEditorViewSnapshot(view, docRevisionRef.current);
    onRegisterViewCapture(capture);
    return () => {
      onRegisterViewCapture(null);
    };
  }, [onRegisterViewCapture, view]);

  // 150ms trailing-throttled scroll position recording for reload persistence.
  useEffect(() => {
    if (!view || !view.scrollDOM || !onScrollTopChangeRef.current) {
      return undefined;
    }
    const scrollDOM = view.scrollDOM;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const handleScroll = () => {
      if (timer !== null) {
        return;
      }
      timer = setTimeout(() => {
        timer = null;
        onScrollTopChangeRef.current?.(scrollDOM.scrollTop);
      }, SCROLL_THROTTLE_MS);
    };

    scrollDOM.addEventListener('scroll', handleScroll, { passive: true });
    return () => {
      scrollDOM.removeEventListener('scroll', handleScroll);
      if (timer !== null) {
        clearTimeout(timer);
      }
    };
  }, [view]);

  // Restore scroll offsets (and degraded large-file cursor) when entering a tab
  // without a pending gotoTarget, cancelling the rAF reflow re-apply on first user input.
  useEffect(() => {
    if (!view || restoredForViewRef.current === view) {
      return undefined;
    }
    restoredForViewRef.current = view;

    const hasPendingGoto = Boolean(gotoTarget && jumpedToRef.current !== gotoTarget);
    if (hasPendingGoto) {
      return undefined;
    }

    const validSnapshot = restoredSnapshot
      && restoredSnapshot.docRevision === docRevision
      && restoredSnapshot.docLength === view.state.doc.length
      ? restoredSnapshot
      : null;

    // Degraded large-file restore (> 512 KB): restore cursor/selection explicitly.
    if (validSnapshot && validSnapshot.editorStateJson === null && validSnapshot.cursorPos) {
      const maxPos = view.state.doc.length;
      const anchor = Math.max(0, Math.min(validSnapshot.cursorPos.anchor, maxPos));
      const head = Math.max(0, Math.min(validSnapshot.cursorPos.head, maxPos));
      view.dispatch({ selection: { anchor, head } });
    }

    const targetScrollTop = validSnapshot ? validSnapshot.scrollTop : restoredScrollTop;
    const targetScrollLeft = validSnapshot ? validSnapshot.scrollLeft : 0;
    const scrollDOM = view.scrollDOM;

    if (!scrollDOM || (targetScrollTop <= 0 && targetScrollLeft <= 0)) {
      return undefined;
    }

    const applyScroll = () => {
      if (typeof scrollDOM.scrollTo === 'function') {
        scrollDOM.scrollTo(targetScrollLeft, targetScrollTop);
      } else {
        Object.assign(scrollDOM, { scrollTop: targetScrollTop, scrollLeft: targetScrollLeft });
      }
    };

    applyScroll();

    let cancelled = false;
    const rafId = requestAnimationFrame(() => {
      if (!cancelled) {
        applyScroll();
      }
    });

    const cancelOnUserInput = () => {
      cancelled = true;
      cancelAnimationFrame(rafId);
    };

    const container = view.dom ?? scrollDOM;
    const listenerOptions: AddEventListenerOptions = { capture: true, passive: true };
    container.addEventListener('keydown', cancelOnUserInput, listenerOptions);
    container.addEventListener('pointerdown', cancelOnUserInput, listenerOptions);
    container.addEventListener('wheel', cancelOnUserInput, listenerOptions);

    return () => {
      cancelled = true;
      cancelAnimationFrame(rafId);
      container.removeEventListener('keydown', cancelOnUserInput, listenerOptions);
      container.removeEventListener('pointerdown', cancelOnUserInput, listenerOptions);
      container.removeEventListener('wheel', cancelOnUserInput, listenerOptions);
    };
  }, [docRevision, gotoTarget, restoredScrollTop, restoredSnapshot, view]);

  // Content arrives asynchronously, so the jump waits for both the view and the
  // document; each request is then applied exactly once, including exact column
  // positioning and a 1.5s highlight flash.
  useEffect(() => {
    if (!view || !gotoTarget || !content || jumpedToRef.current === gotoTarget) {
      return;
    }
    jumpedToRef.current = gotoTarget;
    const targetLine = Math.min(Math.max(gotoTarget.line, 1), view.state.doc.lines);
    const lineObj = view.state.doc.line(targetLine);
    const colOffset = gotoTarget.col && gotoTarget.col > 1
      ? Math.min(gotoTarget.col - 1, lineObj.length)
      : 0;
    const anchor = lineObj.from + colOffset;

    view.dispatch({
      selection: { anchor },
      effects: [
        EditorView.scrollIntoView(anchor, { y: 'center' }),
        setGotoLineHighlightEffect.of(lineObj.from),
      ],
    });

    if (flashTimerRef.current !== null) {
      clearTimeout(flashTimerRef.current);
    }
    flashTimerRef.current = setTimeout(() => {
      flashTimerRef.current = null;
      try {
        view.dispatch({ effects: setGotoLineHighlightEffect.of(null) });
      } catch {
        // View may already be destroyed in tests or fast unmounts.
      }
    }, GOTO_FLASH_DURATION_MS);
  }, [view, gotoTarget, content]);

  useEffect(() => () => {
    if (flashTimerRef.current !== null) {
      clearTimeout(flashTimerRef.current);
      flashTimerRef.current = null;
    }
  }, []);

  const handleUpdate = useCallback((viewUpdate: ViewUpdate) => {
    if (viewUpdate.selectionSet && onCursorChangeRef.current) {
      onCursorChangeRef.current(readCursorPositionFromView(viewUpdate.view));
    }
  }, []);

  const basicSetup = useMemo(
    () => ({
      lineNumbers: showLineNumbers,
      foldGutter: true,
      dropCursor: false,
      allowMultipleSelections: false,
      indentOnInput: true,
      bracketMatching: true,
      closeBrackets: true,
      autocompletion: true,
      highlightSelectionMatches: true,
      searchKeymap: true,
    }),
    [showLineNumbers],
  );

  if (markdownPreview && isMarkdownFile) {
    return (
      <div className="h-full overflow-y-auto bg-white dark:bg-gray-900">
        <div className="prose prose-sm mx-auto max-w-4xl px-8 py-6 dark:prose-invert prose-headings:font-semibold prose-a:text-blue-600 prose-code:text-sm prose-pre:bg-gray-900 prose-img:rounded-lg dark:prose-a:text-blue-400">
          <MarkdownPreview content={content} />
        </div>
      </div>
    );
  }

  return (
    <CodeMirror
      onCreateEditor={setView}
      onUpdate={handleUpdate}
      initialState={initialState}
      value={content}
      onChange={onChange}
      extensions={extensions}
      theme={isDarkMode ? oneDark : undefined}
      height="100%"
      style={{
        fontSize: `${fontSize}px`,
        height: '100%',
      }}
      basicSetup={basicSetup}
    />
  );
}

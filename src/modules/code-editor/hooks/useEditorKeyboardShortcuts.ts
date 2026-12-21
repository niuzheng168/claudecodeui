import { useEffect } from 'react';
import type { RefObject } from 'react';

import { ESCAPE_LAYER_SELECTOR } from '@/shared/constants';

type UseEditorKeyboardShortcutsParams = {
  onSave: () => void;
  onClose: () => void;
  /** Optional multi-tab shortcuts (scoped to editor focus / floating / expanded). */
  onPreviousTab?: () => void;
  onNextTab?: () => void;
  onTogglePin?: () => void;
  /** Editor container ref used to scope Alt+* shortcuts so Chat/IME stay undisturbed. */
  containerRef?: RefObject<HTMLElement | null>;
  /** True when the editor is floating modal or expanded full-width (allows Alt+* without direct focus). */
  isFocusedOverlay?: boolean;
  /** Kept for backward compatibility with standalone CodeEditor. */
  dependency?: string;
  /** Disable all shortcuts when no tab is open. */
  enabled?: boolean;
};

function isFocusInsideEditor(
  containerRef?: RefObject<HTMLElement | null>,
  target?: EventTarget | null,
): boolean {
  const container = containerRef?.current;
  if (!container) {
    return true;
  }
  if (target instanceof Node && container.contains(target)) {
    return true;
  }
  if (document.activeElement && container.contains(document.activeElement)) {
    return true;
  }
  return false;
}

export const useEditorKeyboardShortcuts = ({
  onSave,
  onClose,
  onPreviousTab,
  onNextTab,
  onTogglePin,
  containerRef,
  isFocusedOverlay = false,
  dependency,
  enabled = true,
}: UseEditorKeyboardShortcutsParams) => {
  useEffect(() => {
    if (!enabled) {
      return undefined;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        // Leave Escapes another handler consumed, an overlay/menu above the editor,
        // or CodeMirror's own built-in search panel.
        if (
          event.defaultPrevented
          || document.querySelector(ESCAPE_LAYER_SELECTOR)
          || document.querySelector('.cm-search')
        ) {
          return;
        }

        event.preventDefault();
        onClose();
        return;
      }

      // Ctrl/Cmd + S: save active tab (when no modal overlay blocks the editor).
      if ((event.ctrlKey || event.metaKey) && !event.altKey) {
        if (event.key.toLowerCase() === 's') {
          if (document.querySelector(ESCAPE_LAYER_SELECTOR)) {
            return;
          }
          event.preventDefault();
          onSave();
        }
        return;
      }

      // Browser-safe Alt+* tab shortcuts (never touch Ctrl/Cmd+W/Tab/T/N).
      if (event.altKey && !event.ctrlKey && !event.metaKey) {
        if (document.querySelector(ESCAPE_LAYER_SELECTOR)) {
          return;
        }
        const inScope = isFocusedOverlay || isFocusInsideEditor(containerRef, event.target);
        if (!inScope) {
          return;
        }

        const keyLower = event.key.toLowerCase();

        if (!event.shiftKey && keyLower === 'w') {
          event.preventDefault();
          onClose();
          return;
        }

        if (!event.shiftKey && (event.key === '[' || event.code === 'BracketLeft') && onPreviousTab) {
          event.preventDefault();
          onPreviousTab();
          return;
        }

        if (!event.shiftKey && (event.key === ']' || event.code === 'BracketRight') && onNextTab) {
          event.preventDefault();
          onNextTab();
          return;
        }

        if (event.shiftKey && (keyLower === 'p' || event.code === 'KeyP') && onTogglePin) {
          event.preventDefault();
          onTogglePin();
        }
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [
    containerRef,
    dependency,
    enabled,
    isFocusedOverlay,
    onClose,
    onNextTab,
    onPreviousTab,
    onSave,
    onTogglePin,
  ]);
};

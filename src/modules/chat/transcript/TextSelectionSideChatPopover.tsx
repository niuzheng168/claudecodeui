import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { MessageSquareQuote } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useLayerContainer } from '@/shared/context/WorkspaceHostContext';

type SelectionPopoverState = {
  text: string;
  top: number;
  left: number;
};

type TextSelectionSideChatPopoverProps = {
  /** Scroll container holding the main chat transcript messages. */
  containerRef: React.RefObject<HTMLElement | null>;
  /** Enabled only when the current session supports Side Chat. */
  enabled: boolean;
  /** Opens or focuses the Side Chat with the selected text quoted. */
  onAskInSideChat: (selectedText: string) => void;
};

const MAX_QUOTE_LENGTH = 2000;
const POPOVER_HALF_WIDTH = 68;
const POPOVER_HEIGHT = 36;
const VIEWPORT_MARGIN = 12;

function isInsideSelectableTranscript(node: Node | null, container: HTMLElement): boolean {
  if (!node) return false;
  const element = node.nodeType === Node.ELEMENT_NODE
    ? (node as HTMLElement)
    : node.parentElement;
  if (!element || !container.contains(element)) {
    return false;
  }
  // Ignore selections inside interactive controls or inputs.
  if (element.closest('button, input, textarea, select, [data-side-chat-popover]')) {
    return false;
  }
  if (element.closest('.chat-message, [data-message-id]')) {
    return true;
  }
  // Triple-clicking or dragging to the very end of a message block can land the
  // selection endpoint on the wrapper element containing `.chat-message` rows.
  return Boolean(element.querySelector?.('.chat-message, [data-message-id]'));
}

/**
 * Floating "Side Chat" trigger that appears near a non-collapsed text selection
 * inside the main chat transcript. Clicking it opens/focuses the Side Chat with
 * the selected passage quoted in the composer.
 */
export function TextSelectionSideChatPopover({
  containerRef,
  enabled,
  onAskInSideChat,
}: TextSelectionSideChatPopoverProps) {
  const { t } = useTranslation('chat');
  const layerContainer = useLayerContainer();
  const [popover, setPopover] = useState<SelectionPopoverState | null>(null);
  const rafRef = useRef<number | null>(null);

  const evaluateSelection = useCallback(() => {
    if (!enabled) {
      setPopover(null);
      return;
    }
    const container = containerRef.current;
    if (!container) {
      setPopover(null);
      return;
    }

    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
      setPopover(null);
      return;
    }

    const rawText = selection.toString().trim();
    if (!rawText) {
      setPopover(null);
      return;
    }

    const range = selection.getRangeAt(0);
    if (
      !isInsideSelectableTranscript(range.startContainer, container)
      || !isInsideSelectableTranscript(range.endContainer, container)
    ) {
      setPopover(null);
      return;
    }

    const clientRects = typeof range.getClientRects === 'function' ? range.getClientRects() : null;
    const rawRect = range.getBoundingClientRect();
    const rect = rawRect.width === 0 && rawRect.height === 0 && clientRects && clientRects.length > 0
      ? clientRects[0]
      : rawRect;
    if (!rect || (rect.width === 0 && rect.height === 0)) {
      setPopover(null);
      return;
    }

    const containerRect = container.getBoundingClientRect();
    // Hide when the selected range has scrolled completely outside the visible pane.
    if (rect.bottom < containerRect.top || rect.top > containerRect.bottom) {
      setPopover(null);
      return;
    }

    const rawLeft = rect.left + rect.width / 2;
    const clampedLeft = Math.min(
      Math.max(rawLeft, VIEWPORT_MARGIN + POPOVER_HALF_WIDTH),
      window.innerWidth - VIEWPORT_MARGIN - POPOVER_HALF_WIDTH,
    );

    const preferAbove = rect.top - POPOVER_HEIGHT - 8 >= Math.max(containerRect.top, VIEWPORT_MARGIN);
    const rawTop = preferAbove ? rect.top - POPOVER_HEIGHT - 8 : rect.bottom + 8;
    const clampedTop = Math.min(
      Math.max(rawTop, VIEWPORT_MARGIN),
      window.innerHeight - POPOVER_HEIGHT - VIEWPORT_MARGIN,
    );

    const boundedText = rawText.length > MAX_QUOTE_LENGTH
      ? `${rawText.slice(0, MAX_QUOTE_LENGTH)}…`
      : rawText;

    setPopover({
      text: boundedText,
      top: clampedTop,
      left: clampedLeft,
    });
  }, [containerRef, enabled]);

  const scheduleEvaluate = useCallback(() => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
    }
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null;
      evaluateSelection();
    });
  }, [evaluateSelection]);

  useEffect(() => {
    if (!enabled) {
      return undefined;
    }

    const container = containerRef.current;
    const isPointerDownRef = { current: false };
    const handleMouseUp = () => {
      isPointerDownRef.current = false;
      scheduleEvaluate();
    };
    const handleKeyUp = (event: KeyboardEvent) => {
      if (event.shiftKey || event.key === 'ArrowLeft' || event.key === 'ArrowRight' || event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        scheduleEvaluate();
      }
    };
    const handleSelectionChange = () => {
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed || !selection.toString().trim()) {
        setPopover(null);
        return;
      }
      // On touch devices (or when adjusting selection handles / double-click / context menu),
      // selectionchange fires without a mouseup — re-evaluate once pointer is not actively dragging.
      if (!isPointerDownRef.current) {
        scheduleEvaluate();
      }
    };
    const handleScrollOrResize = () => {
      setPopover(null);
    };
    const handleMouseDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('[data-side-chat-popover]')) {
        return;
      }
      isPointerDownRef.current = true;
      setPopover(null);
    };

    document.addEventListener('mouseup', handleMouseUp);
    document.addEventListener('touchend', handleMouseUp);
    document.addEventListener('keyup', handleKeyUp);
    document.addEventListener('selectionchange', handleSelectionChange);
    document.addEventListener('mousedown', handleMouseDown);
    window.addEventListener('resize', handleScrollOrResize);
    container?.addEventListener('scroll', handleScrollOrResize, { passive: true });

    return () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      document.removeEventListener('mouseup', handleMouseUp);
      document.removeEventListener('touchend', handleMouseUp);
      document.removeEventListener('keyup', handleKeyUp);
      document.removeEventListener('selectionchange', handleSelectionChange);
      document.removeEventListener('mousedown', handleMouseDown);
      window.removeEventListener('resize', handleScrollOrResize);
      container?.removeEventListener('scroll', handleScrollOrResize);
    };
  }, [containerRef, enabled, scheduleEvaluate]);

  if (!enabled || !popover) {
    return null;
  }

  // Render via portal to document.body because `.chat-messages-pane` sets
  // `contain: layout style paint`, which traps `position: fixed` descendants
  // inside the scrolled pane's coordinate box and clips them off-screen.
  const popoverNode = (
    <div
      data-side-chat-popover
      role="toolbar"
      aria-label={t('sideChat.selectionAction', { defaultValue: 'Ask in Side Chat' })}
      style={{
        position: 'fixed',
        top: `${popover.top}px`,
        left: `${popover.left}px`,
        transform: 'translateX(-50%)',
      }}
      className="z-[100]"
    >
      <button
        type="button"
        onMouseDown={(event) => {
          // Keep the browser selection alive until click completes.
          event.preventDefault();
          event.stopPropagation();
        }}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          const quote = popover.text;
          window.getSelection()?.removeAllRanges();
          setPopover(null);
          onAskInSideChat(quote);
        }}
        className="inline-flex h-8 items-center gap-1.5 rounded-full border border-border/80 bg-popover/95 px-3 text-xs font-medium text-popover-foreground shadow-lg backdrop-blur-md transition-colors hover:border-primary/40 hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
      >
        <MessageSquareQuote className="h-3.5 w-3.5 text-primary" aria-hidden />
        <span>{t('sideChat.selectionButton', { defaultValue: 'Side Chat' })}</span>
      </button>
    </div>
  );

  return typeof document === 'undefined' ? popoverNode : createPortal(popoverNode, layerContainer);
}

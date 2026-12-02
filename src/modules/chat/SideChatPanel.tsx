import { useEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent, MutableRefObject } from 'react';
import { Flame, Loader2, MessageSquareText, RotateCcw, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import ChatInterface from '@/modules/chat/ChatInterface';
import type { ActiveSideChat } from '@/modules/chat/hooks/useSideChat';
import type { Project } from '@/shared/types';

type SideChatPanelProps = {
  activeSideChat: ActiveSideChat | null;
  isVisible: boolean;
  isOpening: boolean;
  openError: string | null;
  selectedProject: Project;
  ws: WebSocket | null;
  sendMessage: (message: unknown) => void;
  isMobile: boolean;
  panelWidth: number;
  resizeHandleRef: MutableRefObject<HTMLDivElement | null>;
  onResizeStart: (event: ReactMouseEvent<HTMLDivElement>) => void;
  onClose: () => void;
  onRetry: () => void;
  onFileOpen?: (filePath: string, diffInfo?: any) => void;
  onShowSettings?: () => void;
  showRawParameters?: boolean;
  showThinking?: boolean;
  sendByCtrlEnter?: boolean;
  quotedSnippet: string | null;
  onClearQuotedSnippet: () => void;
  focusRequest: number;
};

const MIN_MAIN_CONTENT_WIDTH = 300;
const MIN_PANEL_WIDTH = 340;

/**
 * Right-docked ephemeral Side Chat drawer with drag-to-resize on wide screens
 * and overlay drawer presentation on mobile or narrow panes. Closing destroys
 * the underlying throwaway session immediately ("burn after reading").
 */
export default function SideChatPanel({
  activeSideChat,
  isVisible,
  isOpening,
  openError,
  selectedProject,
  ws,
  sendMessage,
  isMobile,
  panelWidth,
  resizeHandleRef,
  onResizeStart,
  onClose,
  onRetry,
  onFileOpen,
  onShowSettings,
  showRawParameters,
  showThinking,
  sendByCtrlEnter,
  quotedSnippet,
  onClearQuotedSnippet,
  focusRequest,
}: SideChatPanelProps) {
  const { t } = useTranslation('chat');
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [overlayForNarrow, setOverlayForNarrow] = useState(false);
  const [maxPanelWidth, setMaxPanelWidth] = useState<number | null>(null);

  useEffect(() => {
    if (!isVisible || isMobile) {
      return undefined;
    }

    const updateAvailableWidth = () => {
      const parentElement = containerRef.current?.parentElement;
      if (!parentElement) return;
      const available = parentElement.clientWidth - MIN_MAIN_CONTENT_WIDTH;
      if (available < MIN_PANEL_WIDTH) {
        setOverlayForNarrow(true);
        setMaxPanelWidth(null);
      } else {
        setOverlayForNarrow(false);
        setMaxPanelWidth(available);
      }
    };

    updateAvailableWidth();
    window.addEventListener('resize', updateAvailableWidth);
    const resizeObserver = new ResizeObserver(updateAvailableWidth);
    const parentEl = containerRef.current?.parentElement;
    if (parentEl) {
      resizeObserver.observe(parentEl);
    }

    return () => {
      window.removeEventListener('resize', updateAvailableWidth);
      resizeObserver.disconnect();
    };
  }, [isMobile, isVisible]);

  const inheritedCutoff = useMemo(() => {
    if (!activeSideChat) return null;
    return {
      lastInheritedMessageId: activeSideChat.lastInheritedMessageId,
      inheritedMessageCount: activeSideChat.inheritedMessageCount,
    };
  }, [activeSideChat]);

  if (!isVisible) {
    return null;
  }

  const isOverlay = isMobile || overlayForNarrow;
  const effectiveWidth = isOverlay || maxPanelWidth === null ? panelWidth : Math.min(panelWidth, maxPanelWidth);

  const panelBody = (
    <div
      data-side-chat-panel
      role="complementary"
      aria-label={t('sideChat.title', { defaultValue: 'Side Chat' })}
      className={
        isOverlay
          ? 'flex h-full w-full flex-col bg-background shadow-2xl sm:w-[min(92vw,460px)] sm:border-l sm:border-border/70'
          : 'flex h-full flex-col overflow-hidden border-l border-border/70 bg-background'
      }
      style={isOverlay ? undefined : { width: `${effectiveWidth}px`, minWidth: `${MIN_PANEL_WIDTH}px` }}
    >
      <div className="flex flex-shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-muted/20 px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <MessageSquareText className="h-4 w-4 shrink-0 text-primary" aria-hidden />
          <span className="truncate text-sm font-medium text-foreground">
            {t('sideChat.title', { defaultValue: 'Side Chat' })}
          </span>
          <span
            title={t('sideChat.ephemeralTooltip', {
              defaultValue: 'Isolated from main context · deleted automatically when closed',
            })}
            className="inline-flex shrink-0 items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300"
          >
            <Flame className="h-2.5 w-2.5" aria-hidden />
            <span>{t('sideChat.ephemeralBadge', { defaultValue: 'Burn on close' })}</span>
          </span>
        </div>

        <button
          type="button"
          onClick={onClose}
          title={t('sideChat.closeTooltip', { defaultValue: 'Close and delete side chat' })}
          aria-label={t('sideChat.closeTooltip', { defaultValue: 'Close and delete side chat' })}
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
        >
          <X className="h-4 w-4" aria-hidden />
        </button>
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {isOpening && !activeSideChat ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2.5 px-6 text-center text-muted-foreground">
            <Loader2 className="h-5 w-5 animate-spin text-primary" aria-hidden />
            <p className="text-sm font-medium text-foreground">
              {t('sideChat.opening', { defaultValue: 'Forking context for Side Chat…' })}
            </p>
            <p className="text-xs text-muted-foreground">
              {t('sideChat.openingHint', { defaultValue: 'Your main conversation stays untouched.' })}
            </p>
          </div>
        ) : openError && !activeSideChat ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
            <p className="text-sm font-medium text-destructive">
              {t('sideChat.openFailed', { defaultValue: 'Could not open Side Chat' })}
            </p>
            <p className="max-w-xs break-words text-xs text-muted-foreground">{openError}</p>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onRetry}
                className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent"
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden />
                <span>{t('sideChat.retry', { defaultValue: 'Retry' })}</span>
              </button>
              <button
                type="button"
                onClick={onClose}
                className="rounded-md px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                {t('sideChat.dismiss', { defaultValue: 'Close' })}
              </button>
            </div>
          </div>
        ) : activeSideChat ? (
          <ChatInterface
            key={activeSideChat.session.id}
            variant="side"
            isActive={true}
            selectedProject={selectedProject}
            selectedSession={activeSideChat.session}
            ws={ws}
            sendMessage={sendMessage}
            onFileOpen={onFileOpen}
            onShowSettings={onShowSettings}
            showRawParameters={showRawParameters}
            showThinking={showThinking}
            sendByCtrlEnter={sendByCtrlEnter}
            initialPermissionMode={activeSideChat.inheritedPermissionMode}
            quotedSnippet={quotedSnippet}
            onClearQuotedSnippet={onClearQuotedSnippet}
            externalFocusRequest={focusRequest}
            inheritedCutoff={inheritedCutoff}
          />
        ) : null}
      </div>
    </div>
  );

  if (isOverlay) {
    return (
      <div ref={containerRef} className="contents">
        <div
          className="fixed inset-0 z-40 flex justify-end bg-black/35 backdrop-blur-[1px]"
          onClick={(event) => {
            if (event.target === event.currentTarget) {
              onClose();
            }
          }}
        >
          {panelBody}
        </div>
      </div>
    );
  }

  return (
    <div ref={containerRef} className="flex h-full min-w-0 flex-shrink-0">
      <div
        ref={resizeHandleRef}
        onMouseDown={onResizeStart}
        className="group relative w-1 flex-shrink-0 cursor-col-resize bg-border/60 transition-colors hover:bg-primary/60"
        title={t('sideChat.dragToResize', { defaultValue: 'Drag to resize Side Chat' })}
      >
        <div className="absolute inset-y-0 left-1/2 w-1 -translate-x-1/2 bg-primary opacity-0 transition-opacity group-hover:opacity-100" />
      </div>
      {panelBody}
    </div>
  );
}

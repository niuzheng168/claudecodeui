import { useTranslation } from 'react-i18next';

const historyLoadingBarStyle = `
@keyframes historyLoadingIndeterminate {
  0% { transform: translateX(-100%) scaleX(0.35); }
  50% { transform: translateX(35%) scaleX(0.6); }
  100% { transform: translateX(110%) scaleX(0.35); }
}

.history-loading-indeterminate {
  animation: historyLoadingIndeterminate 1.35s cubic-bezier(0.4, 0, 0.2, 1) infinite;
  transform-origin: left center;
}

@media (prefers-reduced-motion: reduce) {
  .history-loading-indeterminate {
    animation: none !important;
    transform: translateX(0) scaleX(1) !important;
    opacity: 0.7;
  }
}
`;

export type HistoryLoadingBarProps = {
  isLoadingSessionMessages: boolean;
  isRefreshingSessionMessages?: boolean;
  isLoadingMoreMessages: boolean;
  isLoadingAllMessages: boolean;
  loadedMessages: number;
  totalMessages: number;
  totalIsExact?: boolean;
  compact?: boolean;
};

/**
 * Sticky top progress bar rendered inside ChatMessagesPane whenever session
 * history is being fetched (cold initial load, background latest-tail sync,
 * reverse-order older pagination, or "Load all"). Shows determinate progress
 * (`loaded / total · %`) when an exact total is known and indeterminate motion
 * otherwise, so the user always knows history loading is alive.
 */
export default function HistoryLoadingBar({
  isLoadingSessionMessages,
  isRefreshingSessionMessages = false,
  isLoadingMoreMessages,
  isLoadingAllMessages,
  loadedMessages,
  totalMessages,
  totalIsExact = true,
  compact = false,
}: HistoryLoadingBarProps) {
  const { t } = useTranslation('chat');

  const isActive = isLoadingAllMessages
    || isLoadingMoreMessages
    || isRefreshingSessionMessages
    || isLoadingSessionMessages;

  if (!isActive) {
    return null;
  }

  let label: string;
  let allowDeterminate = false;

  if (isLoadingAllMessages) {
    label = t('session.messages.loadingAll', { defaultValue: 'Loading all messages...' });
    allowDeterminate = true;
  } else if (isLoadingMoreMessages) {
    label = t('session.loading.olderMessages', { defaultValue: 'Loading older messages...' });
    allowDeterminate = true;
  } else if (isRefreshingSessionMessages) {
    label = t('session.loading.syncingLatest', { defaultValue: 'Syncing latest messages...' });
  } else {
    label = t('session.loading.latestMessages', { defaultValue: 'Loading latest messages...' });
  }

  const hasExactTotal = allowDeterminate && totalIsExact && totalMessages > 0 && loadedMessages > 0;
  const clampedLoaded = hasExactTotal ? Math.min(loadedMessages, totalMessages) : loadedMessages;
  const percent = hasExactTotal
    ? Math.min(100, Math.max(1, Math.round((clampedLoaded / totalMessages) * 100)))
    : undefined;

  const progressText = hasExactTotal && percent !== undefined
    ? `${clampedLoaded} / ${totalMessages} · ${percent}%`
    : allowDeterminate && loadedMessages > 0
      ? `${loadedMessages}`
      : null;

  return (
    <div
      className={`pointer-events-none sticky top-0 z-30 ${compact ? '-mt-2.5 mb-1.5' : '-mt-3 mb-2 sm:-mt-4'}`}
      data-testid="history-loading-bar"
    >
      <style>{historyLoadingBarStyle}</style>
      <div
        role="progressbar"
        aria-label={label}
        aria-busy="true"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        aria-valuetext={progressText ? `${label} (${progressText})` : label}
        className="h-[3px] w-full overflow-hidden bg-primary/15"
      >
        {percent !== undefined ? (
          <div
            className="h-full bg-primary transition-[width] duration-200 ease-out"
            style={{ width: `${percent}%` }}
          />
        ) : (
          <div className="history-loading-indeterminate h-full w-full bg-primary/85" />
        )}
      </div>
      <div className="mt-1.5 flex justify-center px-2">
        <div
          aria-live="polite"
          className="bg-background/92 inline-flex items-center gap-2 rounded-full border border-border/70 px-3 py-1 text-xs font-medium text-foreground/90 shadow-sm backdrop-blur-md"
        >
          <span
            aria-hidden="true"
            className="h-2.5 w-2.5 animate-spin rounded-full border-[1.5px] border-primary/30 border-t-primary"
          />
          <span>{label}</span>
          {progressText && (
            <span className="tabular-nums text-muted-foreground">{progressText}</span>
          )}
        </div>
      </div>
    </div>
  );
}

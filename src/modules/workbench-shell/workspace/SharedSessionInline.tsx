import { memo, useState } from 'react';

export type SharedSessionInlineProps = {
  /** The grant on screen; `null` keeps the page of the last one loaded but out of sight. */
  grantId: string | null;
  sharedSessionPrefix?: string;
};

/**
 * A session another user shared to read and chat in: the Portal's own page for
 * it (docs/codey-shared-sessions.md §6) in a frame, the one frame of the shell.
 * It is another user's session, so it has none of the workspace's providers.
 * Kept while the shell shows another page, so a half-written message stays.
 */
function SharedSessionInlineBase({ grantId, sharedSessionPrefix = '/shared-sessions' }: SharedSessionInlineProps) {
  const [shownId, setShownId] = useState(grantId);
  if (grantId && grantId !== shownId) setShownId(grantId);
  if (!shownId) return null;

  return (
    <iframe
      key={shownId}
      className="h-full w-full border-0 bg-background"
      title="共享会话"
      src={`/${sharedSessionPrefix.replace(/^\/+|\/+$/g, '')}/${encodeURIComponent(shownId)}/`}
      allow="clipboard-read; clipboard-write"
      referrerPolicy="no-referrer"
      hidden={!grantId}
      data-testid="shared-session-frame"
    />
  );
}

export const SharedSessionInline = memo(SharedSessionInlineBase);
export default SharedSessionInline;

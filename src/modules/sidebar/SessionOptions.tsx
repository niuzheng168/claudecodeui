import { useCallback, useEffect, useRef, useState } from 'react';
import { Archive, Check, Edit2, GitBranch, Link, MoreHorizontal, Trash2, Unlink, X } from 'lucide-react';
import type { TFunction } from 'i18next';

import { ActionMenu } from '@/shared/ui';
import { cn, copyTextToClipboard, getCodeySessionAddress } from '@/shared/utils';
import { useNodeTransport } from '@/shared/transport';
import type { LLMProvider } from '@/shared/types';
import { useSessionForkingProviders } from '@/shared/hooks/useProviderCapabilities';
import { useProviderSessionIdCopy } from '@/modules/sidebar/hooks/useProviderSessionIdCopy';
import { PROVIDER_LABELS } from '@/modules/sidebar/utils/sidebarProjectFormatting';
import SessionPinButton from '@/modules/sidebar/SessionPinButton';

type SessionOptionsProps = {
  sessionId: string;
  sessionName: string;
  provider: LLMProvider;
  /**
   * The project that owns the session. Null where the row does not know it, in
   * which case rename is withheld rather than guessed — it is keyed by project.
   */
  projectId: string | null;
  /** Non-empty when this session is currently nested as a child of another session. */
  parentSessionId?: string | null;
  /** True when the session is still owned by Antigravity Desktop and read-only until detached or forked. */
  desktopOwned?: boolean;
  /** A running session cannot be archived, deleted or forked, matching the Projects row. */
  isProcessing: boolean;
  isEditing: boolean;
  renameDraft: string;
  onRenameDraftChange: (draft: string) => void;
  onStartEditingSession: (projectId: string, sessionId: string, initialName: string) => void;
  onCancelEditingSession: () => void;
  onSaveEditingSession: (projectId: string, sessionId: string, summary: string, provider: LLMProvider) => void;
  onArchiveSession: (sessionId: string) => void;
  onDeleteSession: (sessionId: string, sessionTitle: string) => void;
  /** Bound by the caller, which owns the session object the fork needs. */
  onFork?: () => void;
  /** Detaches this child session from its parent so it becomes an independent session. */
  onDetachSession?: (sessionId: string) => void;
  /** Takes over this Antigravity Desktop session in place so Codey can continue it directly. */
  onDetachDesktopSession?: (sessionId: string) => void;
  /** Withheld where the row has nowhere to send an archive or delete. */
  canDelete?: boolean;
  className?: string;
  t: TFunction;
};

/**
 * A session row's controls: the options menu, and the inline rename that
 * replaces it while a rename is open.
 *
 * Shared by the Projects list and the Conversations list so the two rows cannot
 * drift — the first cut of the Conversations row copied this markup, which is
 * how two rows end up diverging one fix at a time. Callers keep only what is
 * genuinely theirs: where the controls sit, and whether archiving and deleting
 * are offered.
 */
export default function SessionOptions({
  sessionId,
  sessionName,
  provider,
  projectId,
  parentSessionId,
  desktopOwned = false,
  isProcessing,
  isEditing,
  renameDraft,
  onRenameDraftChange,
  onStartEditingSession,
  onCancelEditingSession,
  onSaveEditingSession,
  onArchiveSession,
  onDeleteSession,
  onFork,
  onDetachSession,
  onDetachDesktopSession,
  canDelete = true,
  className,
  t,
}: SessionOptionsProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const showRename = isEditing;
  const providerLabel = PROVIDER_LABELS[provider];
  const { copyState, copyLabel, setOptionsOpen, handleCopyAction, isCopyPending, CopyStateIcon } =
    useProviderSessionIdCopy(sessionId, providerLabel);
  // What an agent in another session passes to Codey's send_message tool.
  const { basePath } = useNodeTransport();
  const codeyAddress = getCodeySessionAddress(sessionId, basePath);
  const [codeyCopy, setCodeyCopy] = useState<'idle' | 'copied' | 'error'>('idle');
  // Stable like setOptionsOpen: ActionMenu's document listeners depend on it.
  const onOptionsOpenChange = useCallback((open: boolean) => {
    setCodeyCopy('idle');
    setOptionsOpen(open);
  }, [setOptionsOpen]);

  // Read from the backend capability matrix rather than branching on the
  // provider id here; the request is cached module-side, so every row shares one.
  const forkableProviders = useSessionForkingProviders();
  // Unlike delete, fork stays available while the session is running.
  const canFork = Boolean(onFork) && forkableProviders.has(provider);
  const canDetach = Boolean(parentSessionId && onDetachSession);
  const canDetachDesktop = Boolean(desktopOwned && onDetachDesktopSession && !isProcessing);

  // While editing, dismiss only when the click lands outside the rename panel,
  // matching Escape and the cancel button.
  useEffect(() => {
    if (!showRename) {
      return;
    }

    const handlePointerDown = (event: MouseEvent) => {
      const container = containerRef.current;
      if (container && !container.contains(event.target as Node)) {
        onCancelEditingSession();
      }
    };

    document.addEventListener('mousedown', handlePointerDown);
    return () => document.removeEventListener('mousedown', handlePointerDown);
  }, [showRename, onCancelEditingSession]);

  const saveRename = () => {
    if (projectId === null) {
      onCancelEditingSession();
      return;
    }
    onSaveEditingSession(projectId, sessionId, renameDraft, provider);
  };

  return (
    <div ref={containerRef} className={cn('flex items-center gap-1', className)}>
      {showRename ? (
        <>
          <input
            type="text"
            value={renameDraft}
            onChange={(event) => onRenameDraftChange(event.target.value)}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.key === 'Enter') {
                saveRename();
              } else if (event.key === 'Escape') {
                onCancelEditingSession();
              }
            }}
            onClick={(event) => event.stopPropagation()}
            className="w-32 rounded border border-border bg-background px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-primary"
            autoFocus
          />
          <button
            className="flex h-6 w-6 items-center justify-center rounded bg-green-50 hover:bg-green-100 dark:bg-green-900/20 dark:hover:bg-green-900/40"
            onClick={(event) => {
              event.stopPropagation();
              saveRename();
            }}
            title={t('tooltips.save')}
          >
            <Check className="h-3 w-3 text-green-600 dark:text-green-400" />
          </button>
          <button
            className="flex h-6 w-6 items-center justify-center rounded bg-gray-50 hover:bg-gray-100 dark:bg-gray-900/20 dark:hover:bg-gray-900/40"
            onClick={(event) => {
              event.stopPropagation();
              onCancelEditingSession();
            }}
            title={t('tooltips.cancel')}
          >
            <X className="h-3 w-3 text-gray-600 dark:text-gray-400" />
          </button>
        </>
      ) : (
        <>
        <SessionPinButton sessionId={sessionId} sessionName={sessionName} t={t} />
        <ActionMenu
          label="Session options"
          ariaLabel={`Session options for ${sessionName}`}
          icon={MoreHorizontal}
          iconOnly
          portal
          variant="ghost"
          size="icon"
          onOpenChange={onOptionsOpenChange}
          triggerClassName="h-7 w-7 text-muted-foreground opacity-70 hover:bg-muted hover:opacity-100"
          menuClassName="w-[260px] rounded-xl p-1.5 shadow-xl"
          header={(
            <div className="mb-1 border-b border-border px-3 py-2">
              <p className="truncate text-xs font-medium text-foreground" title={sessionName}>
                {sessionName}
              </p>
              <p className="mt-0.5 text-[11px] text-muted-foreground">{providerLabel} session</p>
            </div>
          )}
          items={[
            ...(projectId !== null ? [{
              key: 'rename',
              label: 'Rename session',
              icon: Edit2,
              onSelect: () => {
                onStartEditingSession(projectId, sessionId, sessionName);
              },
            }] : []),
            {
              key: 'copy',
              label: copyLabel,
              description: copyState === 'error' ? 'Click to try again.' : undefined,
              icon: CopyStateIcon,
              loading: isCopyPending,
              closeOnSelect: false,
              onSelect: handleCopyAction,
            },
            ...(codeyAddress ? [{
              key: 'copy-codey',
              label: codeyCopy === 'copied' ? 'Copied Codey session ID' : 'Copy Codey session ID',
              description: codeyCopy === 'error' ? 'Could not copy. Click to try again.' : codeyAddress,
              icon: codeyCopy === 'copied' ? Check : Link,
              closeOnSelect: false,
              onSelect: () => {
                void copyTextToClipboard(codeyAddress).then((copied) => setCodeyCopy(copied ? 'copied' : 'error'));
              },
            }] : []),
            ...(canFork && onFork ? [{
              key: 'fork',
              label: 'Fork session',
              description: 'Continue from a copy, leaving this one untouched.',
              icon: GitBranch,
              onSelect: onFork,
            }] : []),
            ...(canDetachDesktop && onDetachDesktopSession ? [{
              key: 'detach-desktop',
              label: 'Detach from Desktop',
              description: 'Take over in Codey to continue directly without forking.',
              icon: Unlink,
              onSelect: () => onDetachDesktopSession(sessionId),
            }] : []),
            ...(canDetach && onDetachSession ? [{
              key: 'detach',
              label: 'Detach from parent',
              description: 'Make this an independent session.',
              icon: Unlink,
              onSelect: () => onDetachSession(sessionId),
            }] : []),
            ...(canDelete && !isProcessing ? [{
              key: 'archive',
              label: 'Archive session',
              icon: Archive,
              showDividerBefore: true,
              onSelect: () => onArchiveSession(sessionId),
            }, {
              key: 'delete',
              label: 'Delete session',
              icon: Trash2,
              isDanger: true,
              onSelect: () => onDeleteSession(sessionId, sessionName),
            }] : []),
          ]}
        />
        </>
      )}
    </div>
  );
}

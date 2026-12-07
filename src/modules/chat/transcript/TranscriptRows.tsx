import { useCallback, useMemo } from 'react';

import type { ChatMessage, ClaudePermissionSuggestion, DiffLine, LLMProvider, PermissionGrantResult, Project } from '@/shared/types';
import { useNewUiMode, useToolTraceMode } from '@/shared/newUiMode';
import { getIntrinsicMessageKey } from '@/modules/chat/utils/messageKeys';
import { groupConsecutiveTools, isToolGroupItem } from '@/modules/chat/utils/toolGrouping';
import type { MessageListItem } from '@/modules/chat/utils/toolGrouping';
import {
  groupMessagesIntoTurnTraces,
  isTurnTraceItem,
} from '@/modules/chat/utils/turnTraceGrouping';
import type { ChangedFileSummary, TurnTraceItem, TurnTraceListItem } from '@/modules/chat/utils/turnTraceGrouping';
import type { LazyRowObserver } from '@/modules/chat/hooks/useLazyRowObserver';
import LazyMessageRow from '@/modules/chat/transcript/LazyMessageRow';
import MessageComponent from '@/modules/chat/transcript/MessageComponent';
import ToolGroupContainer from '@/modules/chat/transcript/ToolGroupContainer';
import TurnWorkTrace, { ChangedFilesStrip } from '@/modules/chat/transcript/TurnWorkTrace';

/**
 * How many of the newest rows mount with real content on the first commit,
 * before the lazy-row observer has had a chance to report what is actually
 * near the viewport. Covers a bit more than one screen of typical rows.
 */
const INITIAL_MOUNTED_TAIL_ROWS = 30;

type TranscriptRowsProps = {
  /** The rows to draw, oldest first; tool runs are grouped here. */
  messages: ChatMessage[];
  /** The scroll container's lazy-row observer; null keeps every row mounted. */
  lazyRows: LazyRowObserver | null;
  createDiff: (oldStr: string, newStr: string) => DiffLine[];
  onFileOpen?: (filePath: string, diffInfo?: unknown) => void;
  onShowSettings?: () => void;
  onGrantToolPermission?: (suggestion: ClaudePermissionSuggestion) => PermissionGrantResult | null | undefined;
  showRawParameters?: boolean;
  showThinking?: boolean;
  /** True while the active provider turn is currently running. */
  isProcessing?: boolean;
  selectedProject?: Project | null;
  provider: LLMProvider | string;
  /** Loads an already-sent message back into the composer; absent when the provider cannot re-run from a point. */
  onEditMessage?: (message: ChatMessage) => void;
  /** Branches the conversation into a new session ending at a message. */
  onForkFromMessage?: (message: ChatMessage) => void;
};

type RenderRowItem = MessageListItem | TurnTraceItem;

/**
 * Keys for the rows inside a collapsed tool group or turn trace. They only have
 * to be unique among that group's own rows, so they do not depend on the
 * per-render key map — keeping prop identity stable for memo().
 */
const getGroupedMessageKey = (message: ChatMessage): string =>
  getIntrinsicMessageKey(message) ?? 'message-generated';

function isPlainAssistantReply(item: RenderRowItem): item is ChatMessage {
  if (isToolGroupItem(item as MessageListItem) || isTurnTraceItem(item as TurnTraceListItem)) {
    return false;
  }
  const msg = item as ChatMessage;
  return Boolean(
    msg.type === 'assistant' &&
    !msg.isToolUse &&
    !msg.isThinking &&
    !msg.sideQuestion &&
    !msg.contextCleared &&
    !msg.compact &&
    !msg.isCompactSummary &&
    !msg.isTaskNotification &&
    String(msg.content || '').trim().length > 0,
  );
}

function mergeChangedFiles(lists: ChangedFileSummary[][]): ChangedFileSummary[] {
  const byPath = new Map<string, ChangedFileSummary>();
  for (const list of lists) {
    for (const file of list) {
      const existing = byPath.get(file.path);
      if (existing) {
        existing.editCount += file.editCount;
        existing.added += file.added;
        existing.removed += file.removed;
        existing.lastMessage = file.lastMessage;
        if (file.diffInfo) existing.diffInfo = file.diffInfo;
      } else {
        byPath.set(file.path, { ...file });
      }
    }
  }
  return Array.from(byPath.values());
}

/**
 * The transcript's rows: consecutive tool calls folded into groups (or unified
 * turn-level work traces when opt-in New UI is active), each row mounted lazily
 * as it nears the viewport.
 */
export default function TranscriptRows({
  messages,
  lazyRows,
  createDiff,
  onFileOpen,
  onShowSettings,
  onGrantToolPermission,
  showRawParameters,
  showThinking,
  isProcessing = false,
  selectedProject,
  provider,
  onEditMessage,
  onForkFromMessage,
}: TranscriptRowsProps) {
  const newUi = useNewUiMode();
  const traceMode = useToolTraceMode();
  const workspacePath = selectedProject?.fullPath || selectedProject?.path || null;

  const groupedMessages = useMemo<RenderRowItem[]>(
    () => (
      newUi
        ? groupMessagesIntoTurnTraces(messages, {
            showThinking: Boolean(showThinking),
            isProcessing: Boolean(isProcessing),
            createDiff,
            workspacePath,
          })
        : groupConsecutiveTools(messages, Boolean(showThinking))
    ),
    [newUi, messages, showThinking, isProcessing, createDiff, workspacePath],
  );

  // In New UI mode, attach a turn's deduplicated changed files beneath its final
  // assistant prose answer (or inline under the trace for tool-only turns).
  const { attachedChangedFilesByIndex, inlineChangedFilesIndices } = useMemo(() => {
    const attached = new Map<number, ChangedFileSummary[]>();
    const inline = new Set<number>();
    if (!newUi) {
      return { attachedChangedFilesByIndex: attached, inlineChangedFilesIndices: inline };
    }

    let pendingFileLists: ChangedFileSummary[][] = [];
    let lastTraceIndex = -1;
    let lastReplyIndex = -1;

    const flushTurn = () => {
      if (pendingFileLists.length === 0) {
        lastTraceIndex = -1;
        lastReplyIndex = -1;
        return;
      }
      if (lastReplyIndex > lastTraceIndex && lastReplyIndex >= 0) {
        attached.set(lastReplyIndex, mergeChangedFiles(pendingFileLists));
      } else if (lastTraceIndex >= 0) {
        inline.add(lastTraceIndex);
      }
      pendingFileLists = [];
      lastTraceIndex = -1;
      lastReplyIndex = -1;
    };

    groupedMessages.forEach((item, index) => {
      if (!isTurnTraceItem(item as TurnTraceListItem) && !isToolGroupItem(item as MessageListItem)) {
        const msg = item as ChatMessage;
        if (msg.type === 'user' && !msg.sideQuestion) {
          flushTurn();
          return;
        }
      }

      if (isTurnTraceItem(item as TurnTraceListItem)) {
        const trace = item as TurnTraceItem;
        if (trace.changedFiles.length > 0) {
          pendingFileLists.push(trace.changedFiles);
          lastTraceIndex = index;
        }
      } else if (isPlainAssistantReply(item)) {
        lastReplyIndex = index;
      }
    });

    flushTurn();
    return { attachedChangedFilesByIndex: attached, inlineChangedFilesIndices: inline };
  }, [newUi, groupedMessages]);

  // Stable, deterministic keys for the messages rendered this pass.
  const messageKeyMap = useMemo(() => {
    const keys = new WeakMap<ChatMessage, string>();
    const occurrences = new Map<string, number>();
    const assign = (message: ChatMessage) => {
      const intrinsicKey = getIntrinsicMessageKey(message) ?? 'message-generated';
      const seen = occurrences.get(intrinsicKey) ?? 0;
      occurrences.set(intrinsicKey, seen + 1);
      keys.set(message, seen === 0 ? intrinsicKey : `${intrinsicKey}__${seen}`);
    };
    for (const item of groupedMessages) {
      if (isToolGroupItem(item as MessageListItem)) {
        (item as Extract<MessageListItem, { _isGroup: true }>).messages.forEach(assign);
      } else if (isTurnTraceItem(item as TurnTraceListItem)) {
        (item as TurnTraceItem).messages.forEach(assign);
      } else {
        assign(item as ChatMessage);
      }
    }
    return keys;
  }, [groupedMessages]);

  const getMessageKey = useCallback(
    (message: ChatMessage) =>
      messageKeyMap.get(message) ?? getIntrinsicMessageKey(message) ?? 'message-generated',
    [messageKeyMap],
  );

  // The message drawn just before each row, which decides whether the row
  // continues a run by the same author: a group/trace counts as its last message.
  const previousMessages = useMemo(() => groupedMessages.reduce<Array<ChatMessage | null>>((list, _item, index) => {
    if (index === 0) {
      return [null];
    }
    const before = groupedMessages[index - 1];
    let lastDrawn: ChatMessage | undefined;
    if (isToolGroupItem(before as MessageListItem)) {
      const grp = before as Extract<MessageListItem, { _isGroup: true }>;
      lastDrawn = grp.messages[grp.messages.length - 1];
    } else if (isTurnTraceItem(before as TurnTraceListItem)) {
      const trace = before as TurnTraceItem;
      lastDrawn = trace.messages[trace.messages.length - 1];
    } else {
      lastDrawn = before as ChatMessage;
    }
    list.push(lastDrawn || list[index - 1]);
    return list;
  }, []), [groupedMessages]);

  const rowCount = groupedMessages.length;

  return (
    <>
      {groupedMessages.map((item, index) => {
        const initiallyNearViewport = index >= rowCount - INITIAL_MOUNTED_TAIL_ROWS;
        const prevMessage = previousMessages[index];

        if (isTurnTraceItem(item as TurnTraceListItem)) {
          const trace = item as TurnTraceItem;
          return (
            <LazyMessageRow
              key={`turn-trace-${getMessageKey(trace.messages[0])}`}
              lazyRows={lazyRows}
              timestamp={trace.timestamp}
              messageId={trace.messages[0]?.sourceId}
              initiallyNearViewport={initiallyNearViewport}
            >
              <TurnWorkTrace
                trace={trace}
                traceMode={traceMode}
                prevMessage={prevMessage}
                createDiff={createDiff}
                getMessageKey={getGroupedMessageKey}
                onFileOpen={onFileOpen}
                onShowSettings={onShowSettings}
                onGrantToolPermission={onGrantToolPermission}
                showRawParameters={showRawParameters}
                showThinking={showThinking}
                selectedProject={selectedProject}
                provider={provider}
                onForkFromMessage={onForkFromMessage}
                showChangedFilesInline={inlineChangedFilesIndices.has(index)}
              />
            </LazyMessageRow>
          );
        }

        if (isToolGroupItem(item as MessageListItem)) {
          const group = item as Extract<MessageListItem, { _isGroup: true }>;
          return (
            <LazyMessageRow
              key={`tool-group-${getMessageKey(group.messages[0])}`}
              lazyRows={lazyRows}
              timestamp={group.timestamp}
              messageId={group.messages[0]?.sourceId}
              initiallyNearViewport={initiallyNearViewport}
            >
              <ToolGroupContainer
                group={group}
                prevMessage={prevMessage}
                createDiff={createDiff}
                getMessageKey={getGroupedMessageKey}
                onFileOpen={onFileOpen}
                onShowSettings={onShowSettings}
                onGrantToolPermission={onGrantToolPermission}
                showRawParameters={showRawParameters}
                showThinking={showThinking}
                selectedProject={selectedProject}
                provider={provider}
                onForkFromMessage={onForkFromMessage}
              />
            </LazyMessageRow>
          );
        }

        const message = item as ChatMessage;
        const attachedChangedFiles = attachedChangedFilesByIndex.get(index);

        return (
          <LazyMessageRow
            key={getMessageKey(message)}
            lazyRows={lazyRows}
            timestamp={message.timestamp}
            messageId={message.sourceId}
            className={message.sideQuestion && message.type === 'assistant' ? '!mt-0' : undefined}
            initiallyNearViewport={initiallyNearViewport}
          >
            <MessageComponent
              message={message}
              prevMessage={prevMessage}
              createDiff={createDiff}
              onFileOpen={onFileOpen}
              onShowSettings={onShowSettings}
              onGrantToolPermission={onGrantToolPermission}
              showRawParameters={showRawParameters}
              showThinking={showThinking}
              selectedProject={selectedProject}
              provider={provider}
              onEditMessage={onEditMessage}
              onForkFromMessage={onForkFromMessage}
            />
            {attachedChangedFiles && attachedChangedFiles.length > 0 && (
              <div className="px-3 sm:px-0">
                <ChangedFilesStrip
                  files={attachedChangedFiles}
                  onFileOpen={onFileOpen}
                  className="mt-2.5"
                />
              </div>
            )}
          </LazyMessageRow>
        );
      })}
    </>
  );
}


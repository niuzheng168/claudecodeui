/**
 * Session-keyed message store.
 *
 * Holds per-session state in a Map keyed by sessionId.
 * Session switch = change activeSessionId pointer. No clearing. Old data stays.
 * WebSocket handler = store.appendRealtime(msg.sessionId, msg). One line.
 * Confirmed history and viewport persist in account/node-scoped IndexedDB.
 * Provider history remains authoritative; realtime/optimistic rows stay in memory.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { NodeApiClient } from '@/shared/api';
import { useNodeTransport } from '@/shared/transport';
import type { LLMProvider, NormalizedMessage, SessionHistoryView } from '@/shared/types';
import { compareNativeTranscriptPositions } from '@/shared/utils';
import { sideQuestionStore } from '@/modules/chat/hooks/useSideQuestions';
import { removeOptimisticUserEchoes } from '@/modules/chat/utils/sessionMessageReconciliation';
import { orderNativeTranscriptMessages } from '@/modules/chat/utils/nativeTranscriptOrder';
import {
  hasReachedCachedTailTimeBoundary,
  mergeLatestServerPage,
  mergeOlderServerPage,
  planLatestPageBridge,
  resolveLatestPagePagination,
  SESSION_MESSAGES_PAGE_SIZE,
} from '@/modules/chat/utils/sessionMessagePagination';
import type { SessionMessagesRequestOptions } from '@/modules/chat/utils/sessionMessagePagination';

// ─── NormalizedMessage (mirrors server/adapters/types.js) ────────────────────


// ─── Per-session slot ────────────────────────────────────────────────────────

export type SessionStatus = 'idle' | 'loading' | 'streaming' | 'error';

export type SessionSlot = {
  serverMessages: NormalizedMessage[];
  realtimeMessages: NormalizedMessage[];
  /** @internal Bounded, payload-free live order evidence, retained after history deduplication removes its anchor rows. */
  _realtimeOrder: NormalizedMessage[];
  merged: NormalizedMessage[];
  /** @internal Cache-invalidation refs for computeMerged */
  _lastServerRef: NormalizedMessage[];
  _lastRealtimeRef: NormalizedMessage[];
  /**
   * @internal Serializes history reads for this session so an older-page
   * request calculates its offset after any latest-page refresh completes.
   */
  _historyMutationQueue: Promise<void>;
  status: SessionStatus;
  fetchedAt: number;
  total: number;
  hasMore: boolean;
  hasNewer?: boolean;
  /** Tail-relative oldest boundary; includes new tail rows not yet reconciled. */
  offset: number;
  tokenUsage: unknown;
  snapshotId?: string;
  syncCursor?: string;
  beforeCursor?: string;
  totalIsExact?: boolean;
  view?: SessionHistoryView;
  /** Last failed read; a failed request must not look like completed/empty history. */
  historyError?: string;
};

const EMPTY: NormalizedMessage[] = [];
const SESSION_HISTORY_REQUEST_TIMEOUT_MS = 30_000;

function createEmptySlot(): SessionSlot {
  return {
    serverMessages: EMPTY,
    realtimeMessages: EMPTY,
    _realtimeOrder: EMPTY,
    merged: EMPTY,
    _lastServerRef: EMPTY,
    _lastRealtimeRef: EMPTY,
    status: 'idle',
    fetchedAt: 0,
    total: 0,
    hasMore: false,
    offset: 0,
    // `undefined` means "no page has reported usage for this session yet", and
    // every consumer distinguishes that from a reported `null`. Initialising it
    // to `null` made the two indistinguishable, so a provider whose history
    // payload carries no usage looked like one reporting zero — and every
    // history refresh overwrote the value fetched from the token-usage
    // endpoint with it.
    tokenUsage: undefined,
    _historyMutationQueue: Promise.resolve(),
  };
}

type SessionHistoryPage = {
  messages: NormalizedMessage[];
  total: number;
  hasMore: boolean;
  tokenUsage?: unknown;
  snapshotId?: string;
  syncCursor?: string;
  beforeCursor?: string;
  totalIsExact?: boolean;
  before?: string;
  after?: string;
  hasNewer?: boolean;
  offset?: number;
};

function enqueueHistoryMutation<T>(
  slot: SessionSlot,
  operation: () => Promise<T>,
): Promise<T> {
  const result = slot._historyMutationQueue.then(operation);
  slot._historyMutationQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

async function requestSessionHistoryPage(
  api: NodeApiClient,
  sessionId: string,
  options: SessionMessagesRequestOptions,
): Promise<SessionHistoryPage> {
  const response = await api.providers.sessionMessages(sessionId, options, {
    signal: AbortSignal.timeout(SESSION_HISTORY_REQUEST_TIMEOUT_MS),
  });
  const body = await response.json();
  if (!response.ok || body?.success === false) {
    const detail = typeof body?.error === 'string' ? body.error : body?.error?.message;
    throw Object.assign(new Error(detail || `HTTP ${response.status}`), {
      code: typeof body?.error === 'object' ? body.error.code : body?.code,
    });
  }
  const data = body?.data ?? body;
  if (!data || !Array.isArray(data.messages)) {
    throw new Error('The node returned an invalid conversation history. Retry loading the conversation.');
  }
  const messages: NormalizedMessage[] = data.messages;

  // The server sends the session's whole side-question list on every page
  // (not just the page's own rows), so the store is replaced here rather
  // than merged, regardless of which page this request fetched.
  if (Array.isArray(data.sideQuestions)) {
    sideQuestionStore.replaceForSession(sessionId, data.sideQuestions);
  }

  return {
    messages,
    total: typeof data.total === 'number' ? data.total : messages.length,
    hasMore: Boolean(data.hasMore),
    ...(typeof data.snapshotId === 'string' ? { snapshotId: data.snapshotId } : {}),
    ...(typeof data.syncCursor === 'string' ? { syncCursor: data.syncCursor } : {}),
    ...(typeof data.beforeCursor === 'string' ? { beforeCursor: data.beforeCursor } : {}),
    ...(typeof data.totalIsExact === 'boolean' ? { totalIsExact: data.totalIsExact } : {}),
    ...(typeof data.before === 'string' ? { before: data.before } : {}),
    ...(typeof data.after === 'string' ? { after: data.after } : {}),
    ...(typeof data.hasNewer === 'boolean' ? { hasNewer: data.hasNewer } : {}),
    ...(Number.isSafeInteger(data.offset) && data.offset >= 0 ? { offset: data.offset } : {}),
    ...(
      data && typeof data === 'object' && 'tokenUsage' in data
        ? { tokenUsage: data.tokenUsage }
        : {}
    ),
  };
}

/**
 * Compute merged messages: server + realtime, deduped by id and adjacent
 * assistant echo (same trimmed text), so finalized stream rows do not stack
 * on top of the persisted copy before realtime is cleared.
 */
function readMessageTime(m: NormalizedMessage): number | null {
  const time = Date.parse(m.timestamp);
  return Number.isFinite(time) ? time : null;
}

function compareMessagesChronologically(a: NormalizedMessage, b: NormalizedMessage): number {
  const timeA = readMessageTime(a) ?? 0;
  const timeB = readMessageTime(b) ?? 0;
  if (timeA !== timeB) {
    return timeA - timeB;
  }
  return 0;
}

/**
 * The time a row sorts by, which is its own except for one case.
 *
 * The optimistic echo of an edited message is the row whose clock cannot be
 * trusted against the rows around it. Providers that rewind by branching —
 * Codex has no way to resume a transcript partway, so an edit copies the kept
 * history into a new one — write the copy with the timestamps of the copy. So
 * every turn that survived the cut comes back from the next refresh stamped a
 * moment *after* the replacement was typed, and the message the user just sent
 * jumps to the top of the conversation.
 *
 * A replacement is by definition the newest thing in the conversation, so it
 * is sorted as such instead of by what the clock said when it was typed.
 */
function readSortTime(message: NormalizedMessage, replacementFloor: number): number {
  const time = readMessageTime(message) ?? 0;
  return message.replacesAnchorId ? Math.max(time, replacementFloor) : time;
}

/**
 * Count how many user turns precede `message` in a chronologically merged view
 * of server + realtime rows. Used to match a realtime row to the correct turn
 * on disk when several turns share identical assistant text.
 */
function getUserTurnOrdinalBefore(
  message: NormalizedMessage,
  serverMessages: NormalizedMessage[],
  realtimeMessages: NormalizedMessage[],
): number {
  const messageTime = readMessageTime(message);
  let userCount = 0;

  for (const candidate of [...serverMessages, ...realtimeMessages].sort(compareMessagesChronologically)) {
    if (candidate.id === message.id) {
      break;
    }

    const candidateTime = readMessageTime(candidate);
    if (
      messageTime !== null
      && candidateTime !== null
      && candidateTime > messageTime
    ) {
      break;
    }

    if (candidate.kind === 'text' && candidate.role === 'user') {
      userCount++;
    }
  }

  return Math.max(0, userCount - 1);
}

function findServerTurnRangeByOrdinal(
  serverMessages: NormalizedMessage[],
  turnOrdinal: number,
): { start: number; end: number } | null {
  let userCount = -1;
  let start = -1;

  for (let index = 0; index < serverMessages.length; index++) {
    const message = serverMessages[index];
    if (message.kind === 'text' && message.role === 'user') {
      userCount++;
      if (userCount === turnOrdinal) {
        start = index;
        break;
      }
    }
  }

  if (start < 0) {
    return null;
  }

  let end = serverMessages.length;
  for (let index = start + 1; index < serverMessages.length; index++) {
    if (serverMessages[index].kind === 'text' && serverMessages[index].role === 'user') {
      end = index;
      break;
    }
  }

  return { start, end };
}

function isAssistantTextEchoedInSameTurnOnServer(
  message: NormalizedMessage,
  serverMessages: NormalizedMessage[],
  realtimeMessages: NormalizedMessage[],
): boolean {
  // Native identities already reconcile exact copies. Two distinct native
  // items may intentionally contain the same answer, so do not guess by text.
  if (message.nativePosition && serverMessages.some((candidate) => candidate.nativePosition)) return false;
  const assistantText = (message.content || '').trim();
  if (!assistantText) {
    return false;
  }

  const turnOrdinal = getUserTurnOrdinalBefore(message, serverMessages, realtimeMessages);
  const turnRange = findServerTurnRangeByOrdinal(serverMessages, turnOrdinal);
  if (!turnRange) {
    return false;
  }

  return serverMessages
    .slice(turnRange.start + 1, turnRange.end)
    .some((serverMessage) =>
      serverMessage.kind === 'text'
      && serverMessage.role === 'assistant'
      && (serverMessage.content || '').trim() === assistantText,
    );
}

/**
 * After `finalizeStreaming`, the client holds a synthetic assistant `text` row
 * while the sessions API soon returns the same reply with a different id.
 * Those sit back-to-back in merged order and look like duplicate bubbles until
 * A persisted-tail refresh reconciles realtime. Collapse same-text assistant rows and
 * stream_placeholder → text when content matches.
 */
function dedupeAdjacentAssistantEchoes(merged: NormalizedMessage[]): NormalizedMessage[] {
  const out: NormalizedMessage[] = [];
  for (const m of merged) {
    const prev = out[out.length - 1];
    if (prev) {
      if (prev.nativePosition && m.nativePosition && prev.id !== m.id) {
        out.push(m);
        continue;
      }
      if (prev.kind === 'stream_delta' && m.kind === 'text' && m.role === 'assistant') {
        const ps = (prev.content || '').trim();
        const ms = (m.content || '').trim();
        if (ps.length > 0 && ps === ms) {
          out[out.length - 1] = m;
          continue;
        }
      }
      if (
        prev.kind === 'text'
        && m.kind === 'text'
        && prev.role === 'assistant'
        && m.role === 'assistant'
      ) {
        const ms = (m.content || '').trim();
        if (ms.length > 0 && ms === (prev.content || '').trim()) {
          continue;
        }
      }
    }
    out.push(m);
  }
  return out;
}

function isNativeSnapshotAhead(live: NormalizedMessage, stored: NormalizedMessage): boolean {
  if (!live.nativePosition || !stored.nativePosition || live.id !== stored.id
    || live.sessionId !== stored.sessionId || live.provider !== stored.provider || live.kind !== stored.kind) return false;
  // Native snapshots are cumulative. A history read can race a live delta:
  // matching identity alone must not freeze the bubble at its older prefix.
  if (live.kind === 'text' || live.kind === 'thinking') {
    const previous = stored.content ?? '', current = live.content ?? '';
    return current.length > previous.length && current.startsWith(previous);
  }
  return live.kind === 'tool_use' && stored.status === 'in_progress'
    && (live.status === 'completed' || live.status === 'failed');
}

/**
 * After a server refresh, drop only the realtime rows the persisted transcript
 * already owns. Anything not yet on disk (common right after `complete`, while
 * JSONL indexing lags) stays in `realtimeMessages` so the chat pane never
 * flashes the empty "Continue your conversation" state.
 */
function pruneRealtimeSupersededByServer(
  serverMessages: NormalizedMessage[],
  realtimeMessages: NormalizedMessage[],
): NormalizedMessage[] {
  if (realtimeMessages.length === 0) {
    return realtimeMessages;
  }

  const serverById = new Map(serverMessages.map((message) => [message.id, message]));
  const serverToolUseIds = new Set<string>();
  const serverToolResultIds = new Set<string>();
  for (const serverMessage of serverMessages) {
    if (serverMessage.kind === 'tool_use' && serverMessage.toolId) {
      serverToolUseIds.add(serverMessage.toolId);
      if (serverMessage.toolResult !== undefined) {
        serverToolResultIds.add(serverMessage.toolId);
      }
    } else if (serverMessage.kind === 'tool_result' && serverMessage.toolId) {
      serverToolResultIds.add(serverMessage.toolId);
    }
  }
  const reconciledRealtimeMessages = removeOptimisticUserEchoes(serverMessages, realtimeMessages);

  return reconciledRealtimeMessages.filter((message) => {
    const stored = serverById.get(message.id);
    if (stored) {
      return isNativeSnapshotAhead(message, stored);
    }

    if (message.kind === 'stream_delta' || message.id === `__streaming_${message.sessionId}`) {
      if (isAssistantTextEchoedInSameTurnOnServer(message, serverMessages, realtimeMessages)) {
        return false;
      }
      return true;
    }

    if (message.kind === 'text' && message.role === 'assistant') {
      if (isAssistantTextEchoedInSameTurnOnServer(message, serverMessages, realtimeMessages)) {
        return false;
      }
      return true;
    }

    if (message.kind === 'text' && message.role === 'user') {
      return true;
    }

    if (message.kind === 'tool_use' && message.toolId) {
      if (serverToolUseIds.has(message.toolId)) {
        return false;
      }
    }

    if (message.kind === 'tool_result' && message.toolId) {
      if (serverToolResultIds.has(message.toolId)) {
        return false;
      }
    }

    return true;
  });
}

function computeMerged(
  server: NormalizedMessage[],
  realtime: NormalizedMessage[],
  orderingEvidence: NormalizedMessage[],
): NormalizedMessage[] {
  if (realtime.length === 0) {
    return dedupeAdjacentAssistantEchoes(server);
  }
  if (server.length === 0) {
    return dedupeAdjacentAssistantEchoes(orderNativeTranscriptMessages(
      realtime, server, realtime, (message) => readSortTime(message, 0), orderingEvidence,
    ));
  }

  const realtimeById = new Map(realtime.map((message) => [message.id, message]));
  server = server.map((stored) => {
    const live = realtimeById.get(stored.id);
    return live && isNativeSnapshotAhead(live, stored)
      ? { ...live, timestamp: stored.timestamp, nativePosition: stored.nativePosition } : stored;
  });
  const serverIds = new Set(server.map((message) => message.id));
  const reconciledRealtime = removeOptimisticUserEchoes(server, realtime);
  const extra = reconciledRealtime.filter((message) => {
    if (serverIds.has(message.id)) {
      return false;
    }
    return true;
  });

  if (extra.length === 0) {
    return dedupeAdjacentAssistantEchoes(server);
  }

  // Interleave by timestamp so live rows stay with their turn instead of
  // piling up at the bottom after every refresh. Sorting is stable and the
  // live rows come second, so a replacement that ties with the newest server
  // row still lands after it.
  const newestServerTime = server.reduce(
    (newest, message) => Math.max(newest, readMessageTime(message) ?? 0),
    0,
  );
  return dedupeAdjacentAssistantEchoes(
    orderNativeTranscriptMessages(
      [...server, ...extra].sort(
        (a, b) => readSortTime(a, newestServerTime) - readSortTime(b, newestServerTime),
      ),
      server, realtime, (message) => readSortTime(message, newestServerTime), orderingEvidence,
    ),
  );
}

/**
 * Recompute slot.merged only when the input arrays have actually changed
 * (by reference). Returns true if merged was recomputed.
 */
function recomputeMergedIfNeeded(slot: SessionSlot): boolean {
  if (slot.serverMessages === slot._lastServerRef && slot.realtimeMessages === slot._lastRealtimeRef) {
    return false;
  }
  slot._lastServerRef = slot.serverMessages;
  slot._lastRealtimeRef = slot.realtimeMessages;
  slot.merged = computeMerged(slot.serverMessages, slot.realtimeMessages, slot._realtimeOrder);
  return true;
}

type LatestHistoryRefreshResult = {
  applied: boolean;
  changed: boolean;
  deferred: boolean;
};

type CanRequestHistory = () => boolean;

function isHistoryCheckpointError(error: unknown): boolean {
  return ['HISTORY_ANCHOR_NOT_FOUND', 'HISTORY_SNAPSHOT_EXPIRED', 'HISTORY_SNAPSHOT_MISMATCH']
    .includes((error as { code?: string } | null)?.code ?? '');
}

// Token usage is JSON response data, so compare its serialized value instead
// of treating each freshly parsed response object as a state change.
function hasEquivalentTokenUsage(left: unknown, right: unknown): boolean {
  return Object.is(left, right) || JSON.stringify(left) === JSON.stringify(right);
}

function olderPagePrecedesCachedHistory(
  olderMessages: NormalizedMessage[],
  cachedMessages: NormalizedMessage[],
): boolean {
  const olderNewest = olderMessages[olderMessages.length - 1];
  const cachedOldest = cachedMessages[0];
  if (!olderNewest || !cachedOldest) return true;
  const nativeOrder = compareNativeTranscriptPositions(olderNewest, cachedOldest);
  if (nativeOrder !== null) return nativeOrder <= 0;

  const olderTime = readMessageTime(olderNewest);
  const cachedTime = readMessageTime(cachedOldest);
  return olderTime === null || cachedTime === null || olderTime <= cachedTime;
}

/**
 * Replays the confirmed tail boundary and publishes each bounded forward page.
 * Older nodes that do not acknowledge `after` use overlap-checked tail bridging.
 */
async function refreshLatestSlotFromServer(
  api: NodeApiClient,
  sessionId: string,
  slot: SessionSlot,
  limit: number,
  canRequest: CanRequestHistory = () => true,
  onPage: () => void | Promise<void> = () => {},
  { resetCheckpoint = false, newestFirst = false }: { resetCheckpoint?: boolean; newestFirst?: boolean } = {},
): Promise<LatestHistoryRefreshResult> {
  if (!canRequest()) {
    return { applied: false, changed: false, deferred: true };
  }

  let resetAfterRewrite = resetCheckpoint;
  if (!newestFirst && !resetAfterRewrite && (slot.snapshotId || slot.syncCursor) && slot.serverMessages.length > 0) {
    let changed = false;
    while (canRequest()) {
      // A native item can project to multiple rows (e.g. a multi-file edit).
      // Replay the whole final item so an updated result repairs all its rows.
      let anchorIndex = slot.serverMessages.length - 1;
      const position = slot.serverMessages[anchorIndex].nativePosition;
      while (position && anchorIndex > 0) {
        const previous = slot.serverMessages[anchorIndex - 1].nativePosition;
        if (previous?.turnId !== position.turnId || previous.itemIndex !== position.itemIndex) break;
        anchorIndex--;
      }
      const anchor = slot.serverMessages[anchorIndex].id;
      const requestedMessages = slot.serverMessages;
      let page: SessionHistoryPage;
      try {
        page = await requestSessionHistoryPage(api, sessionId, {
          limit: Math.max(2, Math.min(100, limit)), offset: 0,
          snapshotId: slot.snapshotId, after: anchor,
          ...(slot.syncCursor ? { syncCursor: slot.syncCursor } : {}),
        });
      } catch (error) {
        if (isHistoryCheckpointError(error)) {
          resetAfterRewrite = true;
          break;
        }
        throw error;
      }
      // An edit/truncation can arrive over the socket while HTTP is pending.
      // Do not resurrect its removed rows using an older forward response.
      if (slot.serverMessages !== requestedMessages) return { applied: changed, changed, deferred: true };
      // Rolling upgrades: a node ignoring `after` must never be interpreted
      // as a delta. Fall back to a fresh bounded tail read, not its pinned page.
      if (page.after !== anchor || page.hasNewer === undefined) break;
      if (page.messages[0]?.id !== anchor) throw new Error('Invalid newer-message boundary. Retry loading history.');
      const oldRows = new Map(slot.serverMessages.slice(anchorIndex).map(row => [row.id, row]));
      const nextRows = page.messages.map(row => {
        const old = oldRows.get(row.id);
        return old && JSON.stringify(old) === JSON.stringify(row) ? old : row;
      });
      if (page.hasNewer && nextRows.at(-1)?.id === slot.serverMessages.at(-1)?.id) {
        throw new Error('Newer history made no progress. Retry loading history.');
      }
      const oldSuffix = slot.serverMessages.slice(anchorIndex);
      if (oldSuffix.length !== nextRows.length || oldSuffix.some((row, index) => row !== nextRows[index])) {
        slot.serverMessages = [...slot.serverMessages.slice(0, anchorIndex), ...nextRows];
      }
      slot.total = page.totalIsExact === false ? Math.max(slot.total, slot.serverMessages.length, page.total) : page.total;
      slot.totalIsExact = page.totalIsExact;
      // The current page locates the oldest cached boundary even if newer
      // pages remain unread. Older paging will therefore never skip a gap.
      slot.offset = slot.serverMessages.length + (page.offset ?? 0);
      slot.snapshotId = page.snapshotId;
      slot.syncCursor = page.syncCursor;
      slot.hasNewer = page.hasNewer;
      slot.historyError = undefined;
      slot.status = 'idle';
      // This page is confirmed even if later pages have not arrived yet.
      slot.fetchedAt = Date.now();
      if (page.tokenUsage !== undefined) slot.tokenUsage = page.tokenUsage;
      slot.realtimeMessages = pruneRealtimeSupersededByServer(slot.serverMessages, slot.realtimeMessages);
      recomputeMergedIfNeeded(slot);
      changed = true;
      await onPage();
      if (!page.hasNewer) return { applied: true, changed, deferred: false };
      // Permit paint/input between pages instead of one enormous React commit.
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    if (!canRequest()) return { applied: changed, changed, deferred: true };
  }

  const previousServerMessages = resetAfterRewrite ? [] : slot.serverMessages;
  const previousTotal = slot.total;
  // Older pages can advance without fetching the growing tail. Account for
  // those omitted rows when planning the bridge back to the cached newest row.
  const previousTailTotal = previousTotal - Math.max(0, slot.offset - previousServerMessages.length);
  const previousHasMore = resetAfterRewrite ? false : slot.hasMore;
  const requestedMessages = slot.serverMessages;
  const latestPage = await requestSessionHistoryPage(api, sessionId, {
    limit,
    offset: 0,
  });
  // A checkpoint reset is also a network read; an edit received while it was
  // pending must not be undone by this older authoritative page.
  if (slot.serverMessages !== requestedMessages) return { applied: false, changed: false, deferred: true };

  let nextServerMessages: NormalizedMessage[] | null = null;
  let nextHasMore = previousHasMore;

  // A page with no older rows is the complete authoritative transcript. This
  // also removes cached rows after a provider-side truncation.
  if (!latestPage.hasMore) {
    nextServerMessages = latestPage.messages;
    nextHasMore = false;
  } else if (previousServerMessages.length === 0 || latestPage.beforeCursor) {
    // A new native cursor chain (upgrade, restart or expired checkpoint) has
    // its own positions. Adopt its bounded tail, not legacy offset bridging
    // which would materialize the fork or combine incompatible seek points.
    nextServerMessages = latestPage.messages;
    nextHasMore = true;
  } else if (newestFirst) {
    // Reverse-order catch-up: show the newest tail page immediately in one
    // request. Stitch seamlessly when it overlaps cached rows; otherwise adopt
    // the fresh tail right away so the user sees the latest model output first
    // and older rows load backwards on demand via snapshotId / pagination.
    const mergedPage = mergeLatestServerPage(previousServerMessages, latestPage.messages);
    if (mergedPage.overlapLength > 0) {
      nextServerMessages = mergedPage.messages;
      nextHasMore = resolveLatestPagePagination(
        previousServerMessages.length,
        nextServerMessages.length,
        previousHasMore,
        latestPage.hasMore,
      ).hasMore;
    } else {
      nextServerMessages = latestPage.messages;
      nextHasMore = true;
    }
  } else {
    let fetchedWindow = latestPage.messages;
    let oldestFetchedPage = latestPage;
    let bridgeRowsFetched = 0;
    let reachedStartOfHistory = false;
    let mergedPage = mergeLatestServerPage(previousServerMessages, fetchedWindow);

    while (
      mergedPage.overlapLength === 0
      && !hasReachedCachedTailTimeBoundary(previousServerMessages, fetchedWindow)
    ) {
      const bridgeRequest = planLatestPageBridge(
        previousServerMessages,
        latestPage.messages,
        previousTailTotal,
        latestPage.total,
        bridgeRowsFetched,
      );
      if (!bridgeRequest) break;
      if (!canRequest()) {
        return { applied: false, changed: false, deferred: true };
      }

      const bridgePage = await requestSessionHistoryPage(api, sessionId, {
        ...bridgeRequest,
        ...(latestPage.snapshotId ? { snapshotId: latestPage.snapshotId } : {}),
      });
      if (bridgePage.total !== latestPage.total) {
        console.warn(`[SessionStore] History changed while bridging ${sessionId}; retaining cached suffix.`);
        return { applied: false, changed: false, deferred: false };
      }
      if (bridgePage.messages.length === 0) break;

      const bridgeMerge = mergeOlderServerPage(fetchedWindow, bridgePage.messages);
      if (
        bridgeMerge.overlapLength > 0
        || !olderPagePrecedesCachedHistory(bridgePage.messages, fetchedWindow)
      ) {
        console.warn(`[SessionStore] History shifted while bridging ${sessionId}; retaining cached suffix.`);
        return { applied: false, changed: false, deferred: false };
      }

      fetchedWindow = bridgeMerge.messages;
      oldestFetchedPage = bridgePage;
      bridgeRowsFetched += bridgePage.messages.length;
      mergedPage = mergeLatestServerPage(previousServerMessages, fetchedWindow);

      if (!bridgePage.hasMore) {
        reachedStartOfHistory = true;
        break;
      }
    }

    if (reachedStartOfHistory) {
      nextServerMessages = fetchedWindow;
      nextHasMore = false;
    } else if (mergedPage.overlapLength > 0) {
      nextServerMessages = mergedPage.messages;
      nextHasMore = resolveLatestPagePagination(
        previousServerMessages.length,
        nextServerMessages.length,
        previousHasMore,
        oldestFetchedPage.hasMore,
      ).hasMore;
    }
  }

  let changed = false;
  if (
    latestPage.tokenUsage !== undefined
    && !hasEquivalentTokenUsage(latestPage.tokenUsage, slot.tokenUsage)
  ) {
    slot.tokenUsage = latestPage.tokenUsage;
    changed = true;
  }

  if (!nextServerMessages) {
    console.warn(`[SessionStore] Could not bridge latest history for ${sessionId}; retaining cached suffix.`);
    return { applied: false, changed, deferred: false };
  }

  slot.serverMessages = nextServerMessages;
  slot.total = latestPage.totalIsExact === false ? nextServerMessages.length : latestPage.total;
  slot.offset = nextServerMessages.length;
  slot.hasMore = nextHasMore;
  slot.snapshotId = latestPage.snapshotId;
  slot.syncCursor = latestPage.syncCursor;
  slot.beforeCursor = latestPage.beforeCursor;
  slot.totalIsExact = latestPage.totalIsExact;
  slot.hasNewer = false;
  slot.historyError = undefined;
  slot.status = 'idle';
  slot.fetchedAt = Date.now();
  slot.realtimeMessages = pruneRealtimeSupersededByServer(
    slot.serverMessages,
    slot.realtimeMessages,
  );
  recomputeMergedIfNeeded(slot);

  return { applied: true, changed: true, deferred: false };
}

// ─── Stale threshold ─────────────────────────────────────────────────────────

const STALE_THRESHOLD_MS = 30_000;

const MAX_REALTIME_MESSAGES = 500;

function rememberRealtimeOrder(slot: SessionSlot, message: NormalizedMessage): void {
  const entries = [...slot._realtimeOrder];
  const index = entries.findIndex(entry => entry.id === message.id
    || (entry.provider === message.provider && entry.sessionId === message.sessionId
      && entry.role === 'user' && message.role === 'user'
      && entry.clientMessageId && entry.clientMessageId === message.clientMessageId));
  const previous = entries[index];
  // Keep only identity/ordering metadata, never tool payloads or attachments.
  const entry: NormalizedMessage = {
    id: message.id, sessionId: message.sessionId, provider: message.provider,
    kind: message.kind, role: message.role, timestamp: previous?.timestamp ?? message.timestamp,
    clientMessageId: message.clientMessageId, nativePosition: message.nativePosition,
    replacesAnchorId: message.replacesAnchorId,
  };
  if (index < 0) entries.push(entry);
  else if (!previous.nativePosition || entry.nativePosition) entries[index] = entry;
  const pending = new Set(slot.realtimeMessages.map(row => row.id));
  let retainedAnchors = 0;
  // Pending rows keep their arrival slot even in a long turn. Bound the extra
  // confirmed witnesses separately so history refreshes cannot evict a prompt.
  slot._realtimeOrder = entries.reverse().filter(row =>
    pending.has(row.id) || retainedAnchors++ < MAX_REALTIME_MESSAGES).reverse();
}

// ─── Hook ────────────────────────────────────────────────────────────────────

export function useSessionStore(
  cacheOwner: string | null = null,
  options: { disableCache?: boolean } = {},
) {
  const { disableCache = false } = options;
  const { api, createHistoryCache } = useNodeTransport();
  const persistence = useMemo(
    () => (disableCache ? null : createHistoryCache(cacheOwner)),
    [cacheOwner, createHistoryCache, disableCache],
  );
  // Old async callbacks retain the old account's map, never the newly signed-in account's.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- The account identity intentionally invalidates this external store.
  const slots = useMemo(() => new Map<string, SessionSlot>(), [cacheOwner, disableCache]);
  // An account transition invalidates both its in-memory slots and late disk writes.
  const previousPersistenceRef = useRef(persistence);
  useEffect(() => {
    if (previousPersistenceRef.current !== persistence) {
      previousPersistenceRef.current?.dispose();
      previousPersistenceRef.current = persistence;
    }
  }, [persistence]);
  const activeSessionIdRef = useRef<string | null>(null);
  // Bump to force re-render — only when the active session's data changes.
  // Session ids are stable for the whole conversation lifetime (the backend
  // allocates them before the first send), so slots are keyed directly with
  // no alias/redirect indirection.
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!persistence) return undefined;
    return persistence.onReset(() => {
      slots.clear();
      setTick(value => value + 1);
    });
  }, [persistence, slots]);

  const persist = useCallback((sessionId: string, slot: SessionSlot) => {
    if (!persistence || !slot.fetchedAt) return Promise.resolve();
    return persistence.write({
      sessionId, messages: slot.serverMessages, total: slot.total, hasMore: slot.hasMore,
      hasNewer: slot.hasNewer,
      offset: slot.offset, fetchedAt: slot.fetchedAt, snapshotId: slot.snapshotId,
      syncCursor: slot.syncCursor,
      beforeCursor: slot.beforeCursor, totalIsExact: slot.totalIsExact,
      tokenUsage: slot.tokenUsage, view: slot.view,
    });
  }, [persistence]);

  // Scroll position changes frequently. Throttle writes without postponing
  // forever on a busy stream, and flush on mobile hide/pagehide (unmount is
  // not guaranteed when the browser discards a background page).
  const viewSaveTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  useEffect(() => {
    if (!persistence) return undefined;
    const flush = () => {
      for (const timer of viewSaveTimersRef.current.values()) clearTimeout(timer);
      viewSaveTimersRef.current.clear();
      for (const [sessionId, slot] of slots) void persist(sessionId, slot);
    };
    const hidden = () => { if (document.visibilityState === 'hidden') flush(); };
    document.addEventListener('visibilitychange', hidden);
    window.addEventListener('pagehide', flush);
    return () => {
      document.removeEventListener('visibilitychange', hidden);
      window.removeEventListener('pagehide', flush);
      flush();
    };
  }, [persist, persistence, slots]);
  const notify = useCallback((sessionId: string) => {
    if (sessionId === activeSessionIdRef.current) {
      setTick(n => n + 1);
    }
  }, []);

  const getSlot = useCallback((sessionId: string): SessionSlot => {
    const store = slots;
    if (!store.has(sessionId)) {
      // eslint-disable-next-line react/immutability -- This is an external mutable store; notify() explicitly schedules its React readers.
      store.set(sessionId, createEmptySlot());
    }
    return store.get(sessionId)!;
  }, [slots]);

  const restoreFromCache = useCallback(async (sessionId: string) => {
    if (!persistence) return null;
    const slot = getSlot(sessionId);
    if (slot.fetchedAt) return slot;
    return enqueueHistoryMutation(slot, async () => {
      if (slot.fetchedAt) return slot;
      const cached = await persistence.read(sessionId);
      if (!cached) return null;
      slot.serverMessages = cached.messages;
      slot.total = cached.total;
      slot.hasMore = cached.hasMore;
      slot.hasNewer = cached.hasNewer;
      slot.offset = cached.offset;
      slot.fetchedAt = cached.fetchedAt;
      slot.snapshotId = cached.snapshotId;
      slot.syncCursor = cached.syncCursor;
      slot.beforeCursor = cached.beforeCursor;
      slot.totalIsExact = cached.totalIsExact;
      slot.tokenUsage = cached.tokenUsage;
      slot.view = cached.view;
      slot.status = 'idle';
      recomputeMergedIfNeeded(slot);
      notify(sessionId);
      return slot;
    });
  }, [getSlot, notify, persistence]);

  const saveView = useCallback((sessionId: string, view: SessionHistoryView) => {
    const slot = getSlot(sessionId);
    if (JSON.stringify(slot.view) === JSON.stringify(view)) return;
    slot.view = view;
    const timers = viewSaveTimersRef.current;
    if (timers.has(sessionId)) return;
    timers.set(sessionId, setTimeout(() => {
      timers.delete(sessionId);
      persist(sessionId, slot);
    }, 300));
  }, [getSlot, persist]);

  const setActiveSession = useCallback((sessionId: string | null) => {
    activeSessionIdRef.current = sessionId;
  }, []);

  /**
   * Fetch messages from the provider sessions endpoint and populate serverMessages.
   *
   * Provider and project metadata are resolved server-side from `sessionId`.
   * The endpoint returns the standard `{ success, data }` envelope.
   */
  const fetchFromServer = useCallback(async (
    sessionId: string,
    opts: {
      limit?: number | null;
      offset?: number;
      snapshotId?: string;
      canRequest?: CanRequestHistory;
      clearRealtime?: boolean;
    } = {},
  ) => {
    const slot = getSlot(sessionId);
    slot.status = 'loading';
    notify(sessionId);

    return enqueueHistoryMutation(slot, async () => {
      const { canRequest = () => true, clearRealtime = false, ...requestOptions } = opts;
      if (!canRequest()) {
        slot.status = 'idle';
        notify(sessionId);
        return null;
      }

      try {
        const realtimeBeforeFetch = clearRealtime ? new Set(slot.realtimeMessages) : null;
        let data: SessionHistoryPage;
        try {
          data = await requestSessionHistoryPage(api, sessionId, requestOptions);
        } catch (error) {
          if (!requestOptions.snapshotId || (error as { code?: string }).code !== 'HISTORY_SNAPSHOT_EXPIRED') throw error;
          // "Load all" is explicit; after a node restart it can safely obtain a
          // fresh whole snapshot instead of retrying an expired handle forever.
          data = await requestSessionHistoryPage(api, sessionId, { ...requestOptions, snapshotId: undefined });
        }
        slot.serverMessages = data.messages;
        slot.total = data.total;
        slot.hasMore = data.hasMore;
        slot.hasNewer = data.hasNewer;
        slot.snapshotId = data.snapshotId;
        slot.syncCursor = data.syncCursor;
        slot.beforeCursor = data.beforeCursor;
        slot.totalIsExact = data.totalIsExact;
        slot.historyError = undefined;
        slot.offset = (requestOptions.offset ?? 0) + data.messages.length;
        slot.fetchedAt = Date.now();
        slot.status = 'idle';
        const survivingRealtime = realtimeBeforeFetch
          ? slot.realtimeMessages.filter((message) => !realtimeBeforeFetch.has(message))
          : slot.realtimeMessages;
        if (realtimeBeforeFetch) {
          slot._realtimeOrder = survivingRealtime.length > 0
            ? slot._realtimeOrder.filter((entry) => survivingRealtime.some((message) => message.id === entry.id))
            : EMPTY;
        }
        slot.realtimeMessages = pruneRealtimeSupersededByServer(
          slot.serverMessages,
          survivingRealtime,
        );
        recomputeMergedIfNeeded(slot);
        if (data.tokenUsage !== undefined) {
          slot.tokenUsage = data.tokenUsage;
        }

        notify(sessionId);
        persist(sessionId, slot);
        return slot;
      } catch (error) {
        console.error(`[SessionStore] fetch failed for ${sessionId}:`, error);
        slot.status = 'error';
        slot.historyError = error instanceof Error ? error.message : String(error);
        notify(sessionId);
        return slot;
      }
    });
  }, [api, getSlot, notify, persist]);

  /**
   * Load older (paginated) messages and prepend to serverMessages.
   */
  const fetchMore = useCallback(async (
    sessionId: string,
    opts: {
      limit?: number;
      canRequest?: CanRequestHistory;
    } = {},
  ) => {
    const slot = getSlot(sessionId);
    return enqueueHistoryMutation(slot, async () => {
      let prependedCount = 0;
      let changed = false;
      const canRequest = opts.canRequest ?? (() => true);
      if (!slot.hasMore || !canRequest()) return { slot, prependedCount };

      try {
        slot.historyError = undefined;
        if (slot.beforeCursor && slot.serverMessages.length > 0) {
          const requestedMessages = slot.serverMessages;
          const before = slot.serverMessages[0].id;
          const data = await requestSessionHistoryPage(api, sessionId, {
            limit: opts.limit ?? SESSION_MESSAGES_PAGE_SIZE, offset: 0, before, beforeCursor: slot.beforeCursor,
          });
          if (slot.serverMessages !== requestedMessages) return { slot, prependedCount: 0 };
          if (data.before !== before || data.messages.some(message => message.id === before)) throw new Error('Invalid older native page boundary.');
          const older = mergeOlderServerPage(slot.serverMessages, data.messages);
          if (!older.prependedCount && data.hasMore) throw new Error('Native page made no progress.');
          slot.serverMessages = older.messages;
          slot.beforeCursor = data.beforeCursor;
          slot.hasMore = data.hasMore;
          slot.total = Math.max(slot.total, slot.serverMessages.length, data.total);
          slot.totalIsExact = data.totalIsExact;
          slot.offset = slot.serverMessages.length;
          recomputeMergedIfNeeded(slot);
          notify(sessionId);
          await persist(sessionId, slot);
          return { slot, prependedCount: older.prependedCount };
        }
        if (slot.snapshotId && slot.serverMessages.length > 0) {
          const before = slot.serverMessages[0].id;
          const data = await requestSessionHistoryPage(api, sessionId, {
            limit: opts.limit ?? SESSION_MESSAGES_PAGE_SIZE,
            offset: slot.offset, snapshotId: slot.snapshotId, before,
          });
          // Only the new server's explicit anchor acknowledgement allows this
          // stable path. Older nodes continue through the offset compatibility
          // path below rather than silently skipping or duplicating history.
          if (data.snapshotId && data.before === before && data.offset !== undefined) {
            const older = mergeOlderServerPage(slot.serverMessages, data.messages);
            if (older.prependedCount === 0 && data.hasMore) throw new Error('History page made no progress. Retry loading earlier messages.');
            slot.serverMessages = older.messages;
            slot.hasMore = data.hasMore;
            slot.snapshotId = data.snapshotId;
            slot.total = Math.max(slot.total, data.total);
            slot.offset = Math.max(slot.serverMessages.length,
              data.offset + data.messages.length + Math.max(0, slot.total - data.total));
            prependedCount = older.prependedCount;
            recomputeMergedIfNeeded(slot);
            notify(sessionId);
            persist(sessionId, slot);
            return { slot, prependedCount };
          }
          slot.snapshotId = undefined;
        }
        const pageSize = opts.limit ?? SESSION_MESSAGES_PAGE_SIZE;
        let requestedOffset = slot.offset;
        let requestedLimit = pageSize;
        let expectedTotal = slot.total;
        let requireOverlap = false;
        // Keep older reads independent of the moving tail: an overlapping
        // persisted prefix proves continuity even while new rows arrive.
        // Otherwise make at most one bounded attempt to find that anchor.
        for (let attempt = 0; attempt < 2 && slot.hasMore; attempt++) {
          if (!canRequest()) break;

          const cachedMessages = slot.serverMessages;
          const data = await requestSessionHistoryPage(api, sessionId, {
            limit: requestedLimit,
            offset: requestedOffset,
          });
          const olderMerge = mergeOlderServerPage(cachedMessages, data.messages);
          const canPrepend = data.total >= expectedTotal && (
            olderMerge.overlapLength > 0
            || (
              !requireOverlap
              && data.total === expectedTotal
              && olderPagePrecedesCachedHistory(data.messages, cachedMessages)
            )
          );

          if (!canPrepend) {
            if (attempt > 0 || !canRequest()) break;
            if (data.total > expectedTotal) {
              // The live tail overtook the whole page. Seek the previously
              // loaded oldest row, including one overlap row to verify the
              // total-based adjustment instead of guessing across a gap.
              requestedOffset = Math.max(0, requestedOffset + data.total - expectedTotal - 1);
              requestedLimit = pageSize + 1;
              expectedTotal = data.total;
              requireOverlap = true;
              continue;
            }
            // A shrink/rewrite still needs authoritative tail reconciliation.
            const latestResult = await refreshLatestSlotFromServer(
              api,
              sessionId,
              slot,
              SESSION_MESSAGES_PAGE_SIZE,
              canRequest,
            );
            changed = changed || latestResult.changed;
            if (!latestResult.applied) break;
            requestedOffset = slot.offset;
            expectedTotal = slot.total;
            continue;
          }

          slot.serverMessages = olderMerge.messages;
          slot.hasMore = data.hasMore;
          slot.total = data.total;
          // This page locates the oldest boundary in its own snapshot. Using
          // the cached length would skip the unseen live tail and re-request
          // the same history on the next scroll.
          slot.offset = requestedOffset + data.messages.length;
          prependedCount = olderMerge.prependedCount;
          if (data.tokenUsage !== undefined) {
            slot.tokenUsage = data.tokenUsage;
          }
          recomputeMergedIfNeeded(slot);
          changed = true;
          if (prependedCount === 0 && slot.hasMore) {
            requestedOffset = slot.offset;
            requestedLimit = pageSize;
            expectedTotal = slot.total;
            requireOverlap = false;
            continue;
          }
          break;
        }

        if (!prependedCount && slot.hasMore) {
          slot.historyError = 'History changed while loading. Retry loading earlier messages.';
        }
        if (changed || slot.historyError) notify(sessionId);
        if (changed) persist(sessionId, slot);
        return { slot, prependedCount };
      } catch (caught) {
        let error = caught;
        if (slot.beforeCursor && isHistoryCheckpointError(error)) {
          // A working forward cursor cannot repair a rejected older cursor.
          // Obtain a fresh bounded chain without either old cursor/snapshot;
          // retain confirmed rows until it succeeds, never load all implicitly.
          try {
            await refreshLatestSlotFromServer(
              api,
              sessionId, slot, SESSION_MESSAGES_PAGE_SIZE, canRequest, undefined, { resetCheckpoint: true },
            );
            recomputeMergedIfNeeded(slot);
            notify(sessionId);
            await persist(sessionId, slot);
            return { slot, prependedCount: 0 };
          } catch (refreshError) {
            error = refreshError;
          }
        }
        console.error(`[SessionStore] fetchMore failed for ${sessionId}:`, error);
        slot.historyError = error instanceof Error ? error.message : String(error);
        notify(sessionId);
        return { slot, prependedCount };
      }
    });
  }, [api, getSlot, notify, persist]);

  /**
   * Drops the message carrying `anchorId` and everything after it.
   *
   * Sent when an already-sent message is edited: the replacement streams in
   * from the provider, so the rows it supersedes have to go first or the
   * transcript shows the question twice. Runs on every subscribed client, not
   * just the one that made the edit.
   */
  const truncateAt = useCallback((sessionId: string, anchorId: string) => {
    const slot = slots.get(sessionId);
    if (!slot) return;

    const cutIndex = slot.serverMessages.findIndex(
      (message) => message.transcriptAnchorId === anchorId,
    );
    if (cutIndex < 0) return;

    slot.serverMessages = slot.serverMessages.slice(0, cutIndex);
    // Anything already streamed belonged to the turn being replaced — except
    // the replacement itself. The client that made the edit appends its
    // optimistic echo before the server acknowledges, so clearing live rows
    // outright took the message the user had just sent with it, and it only
    // came back when the run finished and the transcript was re-read.
    // Only the last one: a send that was refused leaves its echo behind, so a
    // second attempt at the same message would otherwise survive the cut
    // alongside the abandoned first and show the user both.
    const replacements = slot.realtimeMessages.filter(
      (message) => message.replacesAnchorId === anchorId,
    );
    slot.realtimeMessages = replacements.length > 0
      // Stamped here because this is the only place that knows how much of the
      // conversation survived, which is what tells the echo apart from the
      // turns it now sits after.
      ? [{ ...replacements[replacements.length - 1], replacesAfterRowCount: cutIndex }]
      : EMPTY;
    slot._realtimeOrder = EMPTY;
    for (const message of slot.realtimeMessages) rememberRealtimeOrder(slot, message);
    // `total` counts what the server would serve; it is about to be re-fetched
    // anyway, but leaving it high makes the pager offer pages that do not exist.
    slot.total = slot.serverMessages.length;
    slot.offset = slot.serverMessages.length;
    slot.snapshotId = undefined;
    slot.syncCursor = undefined;
    slot.beforeCursor = undefined;
    recomputeMergedIfNeeded(slot);
    notify(sessionId);
    persist(sessionId, slot);
  }, [notify, persist, slots]);

  /**
   * Upsert realtime snapshots in the correct session, including background
   * sessions. A stable message id identifies one row across progress updates.
   */
  const appendRealtime = useCallback((sessionId: string, msg: NormalizedMessage) => {
    const slot = getSlot(sessionId);
    const normalizedMessage =
      msg.sessionId === sessionId
        ? msg
        : { ...msg, sessionId };
    const existingIndex = slot.realtimeMessages.findIndex(
      (message) => message.id === normalizedMessage.id
        || (normalizedMessage.kind === 'text' && normalizedMessage.role === 'user'
          && normalizedMessage.clientMessageId && message.kind === 'text' && message.role === 'user'
          && message.provider === normalizedMessage.provider && message.sessionId === normalizedMessage.sessionId
          && message.clientMessageId === normalizedMessage.clientMessageId),
    );
    let updated = [...slot.realtimeMessages];
    if (existingIndex >= 0) {
      // Codex sends cumulative text/tool snapshots, not new rows per tick.
      // Preserve the first timestamp so an update cannot move the row past
      // later messages when realtime is chronologically merged with history.
      const existing = updated[existingIndex];
      // A native receipt may precede the gateway acknowledgement. Never let
      // that later echo replace the native identity/order or create a second row.
      updated[existingIndex] = existing.nativePosition && !normalizedMessage.nativePosition
        && existing.clientMessageId && existing.clientMessageId === normalizedMessage.clientMessageId
        ? existing
        : { ...normalizedMessage, timestamp: existing.timestamp };
    } else {
      updated.push(normalizedMessage);
    }
    const orderingMessage = updated[existingIndex >= 0 ? existingIndex : updated.length - 1];
    if (updated.length > MAX_REALTIME_MESSAGES) {
      updated = updated.slice(-MAX_REALTIME_MESSAGES);
    }
    slot.realtimeMessages = updated;
    rememberRealtimeOrder(slot, orderingMessage);
    recomputeMergedIfNeeded(slot);
    notify(sessionId);
  }, [getSlot, notify]);

  /**
   * Refreshes the persisted tail. When `newestFirst` is true, fetches the newest
   * page first in one request (stitching on overlap or adopting the fresh tail
   * immediately so older rows load backwards on demand). Otherwise walks forward
   * pages from the confirmed anchor to preserve a scrolled-up reading position.
   */
  const refreshLatestFromServer = useCallback(async (
    sessionId: string,
    opts: {
      limit?: number;
      canRequest?: CanRequestHistory;
      newestFirst?: boolean;
    } = {},
  ) => {
    const slot = getSlot(sessionId);

    return enqueueHistoryMutation(slot, async () => {
      try {
        const result = await refreshLatestSlotFromServer(
          api,
          sessionId,
          slot,
          opts.limit ?? SESSION_MESSAGES_PAGE_SIZE,
          opts.canRequest,
          () => {
            notify(sessionId);
            return persist(sessionId, slot);
          },
          { newestFirst: opts.newestFirst },
        );
        if (result.changed) {
          notify(sessionId);
          persist(sessionId, slot);
        }
        return { slot, ...result };
      } catch (error) {
        console.error(`[SessionStore] latest refresh failed for ${sessionId}:`, error);
        slot.historyError = error instanceof Error ? error.message : String(error);
        slot.status = 'error';
        notify(sessionId);
        // Any earlier forward pages are confirmed and must survive a retry.
        persist(sessionId, slot);
        return { slot, applied: false, changed: false, deferred: true };
      }
    });
  }, [api, getSlot, notify, persist]);

  /**
   * Check if a session's data is stale (>30s old).
   */
  const isStale = useCallback((sessionId: string) => {
    const slot = slots.get(sessionId);
    if (!slot) return true;
    return Boolean(slot.hasNewer) || Date.now() - slot.fetchedAt > STALE_THRESHOLD_MS;
  }, [slots]);

  /**
   * Update or create a streaming message (accumulated text so far).
   * Uses a well-known ID so subsequent calls replace the same message.
   */
  const updateStreaming = useCallback((sessionId: string, accumulatedText: string, msgProvider: LLMProvider) => {
    const slot = getSlot(sessionId);
    const streamId = `__streaming_${sessionId}`;
    const msg: NormalizedMessage = {
      id: streamId,
      sessionId,
      timestamp: new Date().toISOString(),
      provider: msgProvider,
      kind: 'stream_delta',
      content: accumulatedText,
    };
    const idx = slot.realtimeMessages.findIndex(m => m.id === streamId);
    if (idx >= 0) {
      slot.realtimeMessages = [...slot.realtimeMessages];
      slot.realtimeMessages[idx] = msg;
    } else {
      slot.realtimeMessages = [...slot.realtimeMessages, msg];
    }
    recomputeMergedIfNeeded(slot);
    notify(sessionId);
  }, [getSlot, notify]);

  /**
   * Finalize streaming: convert the streaming message to a regular text message.
   * The well-known streaming ID is replaced with a unique text message ID.
   */
  const finalizeStreaming = useCallback((sessionId: string) => {
    const slot = slots.get(sessionId);
    if (!slot) return;
    const streamId = `__streaming_${sessionId}`;
    const idx = slot.realtimeMessages.findIndex(m => m.id === streamId);
    if (idx >= 0) {
      const stream = slot.realtimeMessages[idx];
      slot.realtimeMessages = [...slot.realtimeMessages];
      slot.realtimeMessages[idx] = {
        ...stream,
        id: `text_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        kind: 'text',
        role: 'assistant',
      };
      recomputeMergedIfNeeded(slot);
      notify(sessionId);
    }
  }, [notify, slots]);

  /**
   * Get merged messages for a session (for rendering).
   */
  const getMessages = useCallback((sessionId: string): NormalizedMessage[] => {
    return slots.get(sessionId)?.merged ?? EMPTY;
  }, [slots]);

  /**
   * Get session slot (for status, pagination info, etc.).
   */
  const getSessionSlot = useCallback((sessionId: string): SessionSlot | undefined => {
    return slots.get(sessionId);
  }, [slots]);

  return useMemo(() => ({
    fetchFromServer,
    fetchMore,
    restoreFromCache,
    saveView,
    appendRealtime,
    truncateAt,
    refreshLatestFromServer,
    setActiveSession,
    isStale,
    updateStreaming,
    finalizeStreaming,
    getMessages,
    getSessionSlot,
  }), [
    fetchFromServer, fetchMore, restoreFromCache, saveView, appendRealtime, truncateAt, refreshLatestFromServer,
    setActiveSession, isStale, updateStreaming, finalizeStreaming,
    getMessages, getSessionSlot,
  ]);
}

/** Full store API returned by useSessionStore; chat hooks take it as a parameter. */
export type SessionStore = ReturnType<typeof useSessionStore>;

import { api } from '@/shared/api';
import type { NodeApiClient } from '@/shared/api';
import type { QueuedMessageOperation, StoredQueuedMessage } from '@/shared/types';
import { deploymentStorageKey } from '@/shared/utils';

/**
 * Unsent composer text and queued messages, stored in `auth.db` rather than in
 * the browser.
 *
 * This is what lets a message half-typed on a laptop be finished on a phone —
 * the case the composer previously could not serve at all, because a draft only
 * existed on the machine it was typed on. As with the preference store, a
 * localStorage mirror is kept purely so a reload shows the draft on the first
 * paint instead of a blank composer that fills in a moment later.
 *
 * A scope is a session id, or `project:<projectId>` for a chat that has not
 * been sent yet and so has no session. Drafts used to be keyed by project
 * alone, which meant every session in a project shared one draft.
 */

type DraftRecord = {
  text: string;
  queuedMessage: StoredQueuedMessage | StoredQueuedMessage[] | null;
};

/** Fired after any draft changes, from a local write or from a hydrate. */
export const CHAT_DRAFTS_CHANGED_EVENT = 'chat-drafts:changed';

/**
 * Longer than the preference debounce: this fires on every keystroke, and a
 * draft is only ever read back on a reload or a device switch, so trading a
 * little latency for far fewer requests is the right side of the trade.
 */
const SERVER_WRITE_DEBOUNCE_MS = 1_000;

const EMPTY_DRAFT: DraftRecord = { text: '', queuedMessage: null };

export type NodeDraftStoreConfig = {
  storageKey: string;
  api: Pick<NodeApiClient, 'user'>;
  dispatchWindowEvent?: boolean;
};

export type NodeDraftStore = {
  readDraftText: (scope: string) => string;
  writeDraftText: (scope: string, text: string) => void;
  readQueuedMessage: (scope: string) => StoredQueuedMessage | null;
  readQueuedMessages: (scope: string) => StoredQueuedMessage[];
  enqueueQueuedMessage: (scope: string, message: StoredQueuedMessage) => void;
  writeQueuedMessage: (scope: string, message: StoredQueuedMessage) => void;
  clearQueuedMessage: (scope: string, expected?: StoredQueuedMessage) => void;
  flushChatDraft: (scope: string) => Promise<void>;
  forgetQueuedMessage: (scope: string, expected: StoredQueuedMessage) => boolean;
  holdQueuedMessage: (scope: string, expected: StoredQueuedMessage) => void;
  subscribe: (listener: () => void) => () => void;
  hydrate: () => Promise<void>;
  reset: () => void;
  dispose: () => void;
};

const isRecord = (value: unknown): value is Record<string, unknown> => (
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)
);

function queueValues(value: unknown): StoredQueuedMessage[] {
  return (Array.isArray(value) ? value : value ? [value] : [])
    .filter((entry): entry is StoredQueuedMessage => isRecord(entry) && typeof entry.content === 'string');
}

function packQueue(messages: StoredQueuedMessage[]): DraftRecord['queuedMessage'] {
  return messages.length > 1 ? messages : messages[0] ?? null;
}

function sameReceipt(left: StoredQueuedMessage, right: StoredQueuedMessage): boolean {
  const normalize = (message: StoredQueuedMessage) => ({
    id: message.id ?? null, content: message.content, options: message.options ?? {},
    attachments: message.attachments ?? message.images ?? [], steerHold: message.steerHold ?? null,
  });
  return JSON.stringify(normalize(left)) === JSON.stringify(normalize(right));
}

const isEmptyDraft = (draft: DraftRecord): boolean => (
  draft.text === '' && draft.queuedMessage === null
);

/**
 * Creates a node-isolated draft store with its own localStorage mirror,
 * debounce timer, and server write queue.
 */
export function createNodeDraftStore(config: NodeDraftStoreConfig): NodeDraftStore {
  const mirrorStorageKey = config.storageKey;
  const nodeApi = config.api;
  const dispatchWindowEvent = config.dispatchWindowEvent ?? false;

  const listeners = new Set<() => void>();

  let drafts = new Map<string, DraftRecord>();
  const pendingScopes = new Set<string>();
  // Only explicit queue actions may replace server-owned queued input; typing must never resurrect it.
  const pendingQueuedScopes = new Set<string>();
  // Explicit list edits are sent as operations so stale clients cannot resurrect
  // consumed entries or overwrite messages appended by another device.
  const pendingQueueOperations = new Map<string, QueuedMessageOperation[]>();
  // Writes are ordered per session, and immediate steering waits for its queue receipt to reach the server.
  const serverWrites = new Map<string, Promise<void>>();
  // A lost queue-save response must not be retried by a later textarea autosave:
  // the server might already have consumed it. Explicit edits or a matching hydrate resolve it.
  const queuedWriteFailures = new Map<string, { message: DraftRecord['queuedMessage']; error: Error }>();
  // Hydration and failed writes must not roll back a newer edit or a confirmed server-side queue claim.
  const revisions = new Map<string, number>();
  // Deferred writes from a previous login must not start using the next login's credentials.
  let draftEpoch = 0;
  let serverWriteTimer: ReturnType<typeof setTimeout> | null = null;

  function readMirror(): Map<string, DraftRecord> {
    try {
      const raw = localStorage.getItem(mirrorStorageKey);
      if (!raw) {
        return new Map();
      }

      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed)) {
        return new Map();
      }

      const restored = new Map<string, DraftRecord>();
      for (const [scope, value] of Object.entries(parsed)) {
        if (!isRecord(value)) {
          continue;
        }
        restored.set(scope, {
          text: typeof value.text === 'string' ? value.text : '',
          queuedMessage: packQueue(queueValues(value.queuedMessage)),
        });
      }
      return restored;
    } catch {
      return new Map();
    }
  }

  function writeMirror(): void {
    try {
      localStorage.setItem(mirrorStorageKey, JSON.stringify(Object.fromEntries(drafts)));
    } catch {
      // A full localStorage costs the first-paint restore, not the draft: the
      // server copy is authoritative and arrives on hydrate.
    }
  }

  function notifyListeners(): void {
    for (const listener of listeners) {
      listener();
    }
    if (dispatchWindowEvent && typeof window !== 'undefined') {
      window.dispatchEvent(new Event(CHAT_DRAFTS_CHANGED_EVENT));
    }
  }

  function flushServerWrites(): void {
    serverWriteTimer = null;
    const scopes = [...pendingScopes];
    pendingScopes.clear();

    for (const scope of scopes) {
      const draft = drafts.get(scope) ?? EMPTY_DRAFT;
      const writesQueue = pendingQueuedScopes.delete(scope);
      const queueOperations = pendingQueueOperations.get(scope);
      pendingQueueOperations.delete(scope);
      const revision = revisions.get(scope);
      const epoch = draftEpoch;
      const payload = {
        text: draft.text,
        // Older nodes still receive the complete snapshot. New nodes ignore this
        // field for text-only saves, so a late autosave cannot undo a queue claim.
        queuedMessage: draft.queuedMessage,
        ...(queueOperations ? { queueOperations } : {}),
        ...(!writesQueue ? { preserveQueuedMessage: true } : {}),
      };
      const save = async () => {
        if (epoch !== draftEpoch) return;
        const response = await nodeApi.user.saveDraft(scope, payload);
        if (!response.ok) throw new Error('Failed to save chat draft');
      };
      const previous = serverWrites.get(scope);
      const request = previous ? previous.catch(() => {}).then(save) : save();
      const writing = request.then(() => {
        if (serverWrites.get(scope) === writing) serverWrites.delete(scope);
      }, (error: unknown) => {
        if (serverWrites.get(scope) === writing) serverWrites.delete(scope);
        if (epoch === draftEpoch) {
          if (writesQueue && (drafts.get(scope)?.queuedMessage ?? null) === draft.queuedMessage) {
            queuedWriteFailures.set(scope, {
              message: draft.queuedMessage,
              error: new Error('Queue save was not confirmed. Check the conversation before editing and resending.'),
            });
          } else if (!writesQueue && revisions.get(scope) === revision) {
            pendingScopes.add(scope);
          }
          console.error('Failed to save chat draft:', error);
        }
        throw error;
      });
      serverWrites.set(scope, writing);
      void writing.catch(() => {}); // Queue clicks await this failure; autosaves must not create unhandled rejections.
    }
  }

  function queueServerWrite(scope: string): void {
    pendingScopes.add(scope);

    if (serverWriteTimer !== null) {
      clearTimeout(serverWriteTimer);
    }
    serverWriteTimer = setTimeout(flushServerWrites, SERVER_WRITE_DEBOUNCE_MS);
  }

  function flushServerWritesNow(): void {
    if (serverWriteTimer !== null) {
      clearTimeout(serverWriteTimer);
      serverWriteTimer = null;
    }
    flushServerWrites();
  }

  function updateDraft(
    scope: string,
    update: Partial<DraftRecord>,
    persist = true,
    operations?: QueuedMessageOperation[],
  ): void {
    const current = drafts.get(scope) ?? EMPTY_DRAFT;
    const next: DraftRecord = { ...current, ...update };

    if (next.text === current.text && next.queuedMessage === current.queuedMessage) {
      return;
    }

    const nextDrafts = new Map(drafts);
    if (isEmptyDraft(next)) {
      nextDrafts.delete(scope);
    } else {
      nextDrafts.set(scope, next);
    }
    drafts = nextDrafts;
    revisions.set(scope, (revisions.get(scope) ?? 0) + 1);

    writeMirror();
    if (Object.prototype.hasOwnProperty.call(update, 'queuedMessage')) queuedWriteFailures.delete(scope);
    if (persist) {
      if (Object.prototype.hasOwnProperty.call(update, 'queuedMessage')) {
        pendingQueuedScopes.add(scope);
        if (operations) pendingQueueOperations.set(scope, [...(pendingQueueOperations.get(scope) ?? []), ...operations]);
        else pendingQueueOperations.delete(scope);
      }
      queueServerWrite(scope);
    }
    notifyListeners();
  }

  function readDraftTextImpl(scope: string): string {
    return drafts.get(scope)?.text ?? '';
  }

  function writeDraftTextImpl(scope: string, text: string): void {
    updateDraft(scope, { text });
  }

  function readQueuedMessagesImpl(scope: string): StoredQueuedMessage[] {
    return queueValues(drafts.get(scope)?.queuedMessage).map((queued) => ({
      ...queued, attachments: Array.isArray(queued.attachments) ? queued.attachments
        : Array.isArray(queued.images) ? queued.images : [],
    })).filter((queued) => queued.content.trim() || queued.attachments.length > 0);
  }

  function readQueuedMessageImpl(scope: string): StoredQueuedMessage | null {
    return readQueuedMessagesImpl(scope)[0] ?? null;
  }

  function enqueueQueuedMessageImpl(scope: string, message: StoredQueuedMessage): void {
    const messages = readQueuedMessagesImpl(scope);
    if (message.id && messages.some((entry) => entry.id === message.id)) return;
    updateDraft(scope, { queuedMessage: packQueue([...messages, message]) }, true, [{ kind: 'append', message }]);
    flushServerWritesNow();
  }

  function writeQueuedMessageImpl(scope: string, message: StoredQueuedMessage): void {
    updateDraft(scope, { queuedMessage: message });
    // Queueing is a send-like action, so persist it before the tab can close.
    flushServerWritesNow();
  }

  function clearQueuedMessageImpl(scope: string, expected?: StoredQueuedMessage): void {
    if (expected) {
      const messages = readQueuedMessagesImpl(scope);
      const remaining = messages.filter((message) => !sameReceipt(message, expected));
      if (remaining.length === messages.length) return;
      updateDraft(scope, { queuedMessage: packQueue(remaining) }, true, [{ kind: 'remove', message: expected }]);
    } else {
      updateDraft(scope, { queuedMessage: null });
    }
    // Editing or cancelling must beat the server's next dispatcher poll.
    flushServerWritesNow();
  }

  async function flushChatDraftImpl(scope: string): Promise<void> {
    flushServerWritesNow();
    await serverWrites.get(scope);
    const failedQueue = queuedWriteFailures.get(scope);
    if (failedQueue) throw failedQueue.error;
  }

  function forgetQueuedMessageImpl(scope: string, expected: StoredQueuedMessage): boolean {
    const messages = readQueuedMessagesImpl(scope);
    const remaining = messages.filter((message) => !sameReceipt(message, expected));
    if (remaining.length === messages.length) return false;
    updateDraft(scope, { queuedMessage: packQueue(remaining) }, false);
    return true;
  }

  function holdQueuedMessageImpl(scope: string, expected: StoredQueuedMessage): void {
    const messages = readQueuedMessagesImpl(scope);
    if (!messages.some((message) => sameReceipt(message, expected))) return;
    updateDraft(scope, {
      queuedMessage: packQueue(messages.map((message) => (
        sameReceipt(message, expected) ? { ...message, steerHold: 'unconfirmed' } : message
      ))),
    }, false);
  }

  function subscribeImpl(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  async function hydrateImpl(): Promise<void> {
    const epoch = draftEpoch;
    const startedRevisions = new Map(revisions);
    const writingScopes = new Set(serverWrites.keys());
    let serverDrafts: Array<{ scope?: unknown; text?: unknown; queuedMessage?: unknown }> = [];

    try {
      const response = await nodeApi.user.drafts();
      if (!response.ok) {
        return;
      }

      const payload = (await response.json()) as { drafts?: unknown };
      if (!Array.isArray(payload.drafts)) {
        return;
      }
      serverDrafts = payload.drafts as typeof serverDrafts;
    } catch (error) {
      // Keep the mirror: an offline load must still show what was typed here.
      console.error('Failed to load chat drafts:', error);
      return;
    }
    if (epoch !== draftEpoch) return;
    const locallyChanged = (scope: string) => pendingScopes.has(scope) || writingScopes.has(scope)
      || serverWrites.has(scope) || queuedWriteFailures.has(scope) || startedRevisions.get(scope) !== revisions.get(scope);

    const merged = new Map<string, DraftRecord>();
    for (const draft of serverDrafts) {
      const scope = typeof draft.scope === 'string' ? draft.scope : '';
      const failedQueue = queuedWriteFailures.get(scope);
      if (failedQueue && JSON.stringify(queueValues(draft.queuedMessage)) === JSON.stringify(queueValues(failedQueue.message))) {
        queuedWriteFailures.delete(scope); // An authoritative read confirms the earlier save reached the server.
      }
      if (!scope || locallyChanged(scope)) {
        continue;
      }

      merged.set(scope, {
        text: typeof draft.text === 'string' ? draft.text : '',
        queuedMessage: packQueue(queueValues(draft.queuedMessage)),
      });
    }

    // Local edits whose debounced write has not left the browser yet win over
    // the server snapshot. Every other missing scope was deleted remotely and
    // must also disappear from the mirror.
    for (const [scope, pending] of drafts) {
      if (locallyChanged(scope)) merged.set(scope, pending);
    }

    drafts = merged;
    writeMirror();
    notifyListeners();
  }

  function resetImpl(): void {
    draftEpoch += 1;
    drafts = new Map();
    pendingScopes.clear();
    pendingQueuedScopes.clear();
    pendingQueueOperations.clear();
    serverWrites.clear();
    queuedWriteFailures.clear();
    revisions.clear();
    if (serverWriteTimer !== null) {
      clearTimeout(serverWriteTimer);
      serverWriteTimer = null;
    }
    try {
      localStorage.removeItem(mirrorStorageKey);
    } catch {
      // The in-memory copy is already cleared, which is what readers use.
    }
    notifyListeners();
  }

  function disposeImpl(): void {
    draftEpoch += 1;
    if (serverWriteTimer !== null) {
      clearTimeout(serverWriteTimer);
      serverWriteTimer = null;
    }
    listeners.clear();
  }

  // Read at creation rather than on first use, because the composer's initial
  // input value is a `useState` initializer that runs before any effect.
  if (typeof localStorage !== 'undefined') {
    drafts = readMirror();
  }

  return {
    readDraftText: readDraftTextImpl,
    writeDraftText: writeDraftTextImpl,
    readQueuedMessage: readQueuedMessageImpl,
    readQueuedMessages: readQueuedMessagesImpl,
    enqueueQueuedMessage: enqueueQueuedMessageImpl,
    writeQueuedMessage: writeQueuedMessageImpl,
    clearQueuedMessage: clearQueuedMessageImpl,
    flushChatDraft: flushChatDraftImpl,
    forgetQueuedMessage: forgetQueuedMessageImpl,
    holdQueuedMessage: holdQueuedMessageImpl,
    subscribe: subscribeImpl,
    hydrate: hydrateImpl,
    reset: resetImpl,
    dispose: disposeImpl,
  };
}

// Each node owns its mirror, even when all iframes load the same shared JS bundle.
// Machines sharing the Unified React Shell's page have theirs in `useNodeTransport().drafts`.
export const standaloneDraftStore = createNodeDraftStore({
  storageKey: deploymentStorageKey('chat-drafts'),
  api,
  dispatchWindowEvent: true,
});

/** Reads one scope's composer text, synchronously, for the first render. */
export function readDraftText(scope: string): string {
  return standaloneDraftStore.readDraftText(scope);
}

export function writeDraftText(scope: string, text: string): void {
  standaloneDraftStore.writeDraftText(scope, text);
}

export function readQueuedMessage(scope: string): StoredQueuedMessage | null {
  return standaloneDraftStore.readQueuedMessage(scope);
}

/** Composer reads the entire FIFO, including legacy single-message drafts. */
export function readQueuedMessages(scope: string): StoredQueuedMessage[] {
  return standaloneDraftStore.readQueuedMessages(scope);
}

/** Composer appends one durable receipt without replacing any existing queued turn. */
export function enqueueQueuedMessage(scope: string, message: StoredQueuedMessage): void {
  standaloneDraftStore.enqueueQueuedMessage(scope, message);
}

export function writeQueuedMessage(scope: string, message: StoredQueuedMessage): void {
  standaloneDraftStore.writeQueuedMessage(scope, message);
}

export function clearQueuedMessage(scope: string, expected?: StoredQueuedMessage): void {
  standaloneDraftStore.clearQueuedMessage(scope, expected);
}

/** Chat's queued steering waits for prior queue saves without blocking writes to other sessions. */
export function flushChatDraft(scope: string): Promise<void> {
  return standaloneDraftStore.flushChatDraft(scope);
}

/** Chat forgets only the receipt consumed by the server; it must not issue a second queue deletion. */
export function forgetQueuedMessage(scope: string, expected: StoredQueuedMessage): boolean {
  return standaloneDraftStore.forgetQueuedMessage(scope, expected);
}

/** Chat marks an uncertain local receipt for review without resurrecting it on the server. */
export function holdQueuedMessage(scope: string, expected: StoredQueuedMessage): void {
  standaloneDraftStore.holdQueuedMessage(scope, expected);
}

/** Subscribes to any draft change; returns the unsubscribe function. */
export function subscribeToChatDrafts(listener: () => void): () => void {
  return standaloneDraftStore.subscribe(listener);
}

/**
 * Loads the server's drafts and adopts them as the source of truth.
 */
export function hydrateChatDrafts(): Promise<void> {
  return standaloneDraftStore.hydrate();
}

/** Drops every cached draft on sign-out, so the next user sees none of them. */
export function resetChatDrafts(): void {
  standaloneDraftStore.reset();
}

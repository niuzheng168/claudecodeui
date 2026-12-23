import type { NormalizedMessage } from '@/shared/types';
import { splitSessionMessageFiles } from '@/modules/chat/utils/sessionMessageFiles';

const LOCAL_USER_DEDUPE_WINDOW_MS = 5 * 60 * 1000;
const LOCAL_USER_DEDUPE_CLOCK_SKEW_MS = 10_000;
const LOCAL_ATTACHMENT_ONLY_DEDUPE_WINDOW_MS = 30_000;

type UserTurnFingerprint = {
  text: string;
  imageCount: number;
  fileCount: number;
};

function userTurnFingerprint(message: NormalizedMessage): UserTurnFingerprint | null {
  if (message.kind !== 'text' || message.role !== 'user') return null;

  // A live message from a shared session still names its files in its text; the stored one may not.
  const { text: content, files } = splitSessionMessageFiles(message.content || '');
  const text = content.trim();
  const imageCount = Array.isArray(message.images) ? message.images.length : 0;
  const fileCount = (Array.isArray(message.files) ? message.files.length : 0) + files.length;
  if (!text && imageCount === 0 && fileCount === 0) return null;

  return { text, imageCount, fileCount };
}

function userTurnFingerprintsMatch(
  local: UserTurnFingerprint,
  server: UserTurnFingerprint,
): boolean {
  return (
    local.text === server.text
    && local.imageCount === server.imageCount
    && local.fileCount === server.fileCount
  );
}

function readMessageTime(message: NormalizedMessage): number | null {
  const time = Date.parse(message.timestamp);
  return Number.isFinite(time) ? time : null;
}

function findServerEchoForLocalUser(
  localMessage: NormalizedMessage,
  serverMessages: NormalizedMessage[],
  claimedServerIds: Set<string>,
): NormalizedMessage | null {
  const localFingerprint = userTurnFingerprint(localMessage);
  const localTime = readMessageTime(localMessage);
  if (!localFingerprint || localTime === null) {
    return null;
  }

  // The echo of an edited message may only be retired by a row that was not
  // in the transcript when the cut was made. Text and a time window are not
  // enough for it: a rewind that branches re-stamps every surviving turn to
  // the moment of the copy, so an earlier turn with the same words — "yes",
  // "continue", the typo being corrected — lands inside the window and would
  // retire the message the user just sent.
  const firstEligibleIndex = localMessage.replacesAfterRowCount ?? 0;

  const dedupeWindow = localFingerprint.text
    ? LOCAL_USER_DEDUPE_WINDOW_MS
    : LOCAL_ATTACHMENT_ONLY_DEDUPE_WINDOW_MS;
  let closestMatch: NormalizedMessage | null = null;
  let closestTimeDifference = Number.POSITIVE_INFINITY;

  for (let index = firstEligibleIndex; index < serverMessages.length; index++) {
    const serverMessage = serverMessages[index];
    if (claimedServerIds.has(serverMessage.id)
      || serverMessage.sessionId !== localMessage.sessionId
      || serverMessage.provider !== localMessage.provider
      || (serverMessage.clientMessageId && localMessage.clientMessageId
        && serverMessage.clientMessageId !== localMessage.clientMessageId)) {
      continue;
    }

    const serverFingerprint = userTurnFingerprint(serverMessage);
    if (!serverFingerprint || !userTurnFingerprintsMatch(localFingerprint, serverFingerprint)) {
      continue;
    }

    const serverTime = readMessageTime(serverMessage);
    if (
      serverTime === null
      || serverTime < localTime - LOCAL_USER_DEDUPE_CLOCK_SKEW_MS
      || serverTime - localTime > dedupeWindow
    ) {
      continue;
    }

    const timeDifference = Math.abs(serverTime - localTime);
    if (timeDifference < closestTimeDifference) {
      closestMatch = serverMessage;
      closestTimeDifference = timeDifference;
    }
  }

  return closestMatch;
}

/**
 * Used by the session store to retire optimistic and accepted native input
 * echoes. Exact send identities take precedence over legacy text/time matching,
 * and matches remain one-to-one so repeated sends cannot claim one native row.
 */
export function removeOptimisticUserEchoes(
  serverMessages: NormalizedMessage[],
  realtimeMessages: NormalizedMessage[],
): NormalizedMessage[] {
  const claimedServerIds = new Set<string>();
  const matchedRealtime = new Set<NormalizedMessage>();

  // Native history may timestamp every correction with the enclosing turn's
  // start, even hours before the user typed it. The persisted clientId is the
  // binding receipt; content, attachment representations and clock skew are not.
  for (const message of realtimeMessages) {
    if (message.kind !== 'text' || message.role !== 'user' || !message.clientMessageId) continue;
    const serverEcho = serverMessages.slice(message.replacesAfterRowCount ?? 0).find((candidate) =>
      candidate.kind === 'text' && candidate.role === 'user'
      && candidate.sessionId === message.sessionId && candidate.provider === message.provider
      && candidate.clientMessageId === message.clientMessageId && !claimedServerIds.has(candidate.id));
    if (!serverEcho) continue;
    matchedRealtime.add(message);
    claimedServerIds.add(serverEcho.id);
  }

  return realtimeMessages.filter((message) => {
    if (matchedRealtime.has(message)) return false;
    if (!message.id.startsWith('local_')) {
      return true;
    }

    const serverEcho = findServerEchoForLocalUser(message, serverMessages, claimedServerIds);
    if (!serverEcho) {
      return true;
    }

    claimedServerIds.add(serverEcho.id);
    return false;
  });
}

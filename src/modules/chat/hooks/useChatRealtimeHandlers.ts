import { useEffect, useRef } from 'react';
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';

import type { ServerEvent,MarkSessionIdle,MarkSessionProcessing,PendingPermissionRequest,ProjectSession,LLMProvider,NormalizedMessage,GetSessionActivity,MarkSessionBackground,SessionOpenElsewhere,SideQuestionEvent,SteerOutcome } from '@/shared/types';
import { showCompletionTitleIndicator } from '@/modules/chat/utils/pageTitleNotification';
import { playSessionNotification } from '@/shared/spokenSessionNames';
import { useNodeTransport } from '@/shared/transport';
import type { SessionStore } from '@/modules/chat/hooks/useSessionStore';
import { normalizedToChatMessages } from '@/modules/chat/hooks/useChatMessages';
import { sideQuestionStore } from '@/modules/chat/hooks/useSideQuestions';
import { collectRunningBackgroundTasks, listRunningBackgroundLaunches, readBackgroundTaskId, readBackgroundTaskStatus } from '@/modules/chat/utils/backgroundTasks';
import { readBackgroundTaskStops, recordRefusedTaskStop } from '@/modules/chat/utils/backgroundTaskStops';

const isActionablePermissionRequest = (request: { toolName?: unknown } | null | undefined): boolean => {
  return request?.toolName !== 'ExitPlanMode' && request?.toolName !== 'exit_plan_mode';
};

const hasActionablePermissionRequests = (requests: Array<{ toolName?: unknown }> | null | undefined): boolean => {
  return Array.isArray(requests) && requests.some((request) => isActionablePermissionRequest(request));
};

type UseChatRealtimeHandlersArgs = {
  isActive: boolean;
  subscribe: (listener: (event: ServerEvent) => void) => () => void;
  provider: LLMProvider;
  selectedSession: ProjectSession | null;
  currentSessionId: string | null;
  setTokenBudget: (budget: Record<string, unknown> | null) => void;
  pendingPermissionRequests: PendingPermissionRequest[];
  setPendingPermissionRequests: Dispatch<SetStateAction<PendingPermissionRequest[]>>;
  streamTimerRef: MutableRefObject<number | null>;
  accumulatedStreamRef: MutableRefObject<string>;
  /**
   * Highest live `seq` observed per session. Essential for reconnect catch-up:
   * `chat.subscribe` sends this value as `lastSeq` so the server replays only
   * the events this client actually missed. Written here on every sequenced
   * frame; read wherever a `chat.subscribe` is sent (session open, reconnect).
   */
  lastSeqRef: MutableRefObject<Map<string, number>>;
  /** When each session's `chat.subscribe` was last sent; guards stale idle acks. */
  statusCheckSentAtRef: MutableRefObject<Map<string, number>>;
  /**
   * Sessions whose current run already streams to this socket. Kept current
   * here from acks, live frames and terminal events, so a run this tab never
   * attached to can be told apart and subscribed to.
   */
  watchedRunSessionsRef?: MutableRefObject<Set<string>>;
  /**
   * Sessions awaiting a fresh `chat_subscribed` replay from `lastSeq: 0` after
   * a manual refresh; resets the streaming buffer right before replayed frames.
   */
  pendingReplayResetSessionsRef?: MutableRefObject<Set<string>>;
  onSessionProcessing?: MarkSessionProcessing;
  onSessionIdle?: MarkSessionIdle;
  /** Reports the tasks a session still runs once its turn ends, so it reads as background work rather than idle. */
  onSessionBackground?: MarkSessionBackground;
  getSessionActivity?: GetSessionActivity;
  requestLatestMessages: (sessionId: string, allowNetwork?: boolean) => Promise<void>;
  sessionStore: SessionStore;
  /** A Claude turn was refused because `claude` in a terminal has the session open; the composer may offer to take it over. */
  onSessionOpenElsewhere?: (sessionId: string, holder: SessionOpenElsewhere) => void;
  /** A Claude turn was refused because it needs a new process, which would stop the session's background work; the composer may offer to send it anyway. `messageId` names the refused send. */
  onBackgroundWorkRefusal?: (sessionId: string, messageId: string | null) => void;
  /**
   * Reports what became of a message sent into a running turn, so the
   * composer can settle its card: the server's acceptance or refusal, and —
   * for every live user message, steered or not — `delivered` with its id.
   */
  onSteerOutcome?: (sessionId: string, messageId: string, outcome: SteerOutcome) => void;
  /**
   * When true (side-chat panel), ignore every frame whose `sessionId` does not
   * match this view's active session, and suppress global side effects
   * (completion sounds, document title indicators, and side-question store updates).
   */
  scopedToViewedSession?: boolean;
  /**
   * Session id owned by a sibling ChatInterface (e.g. an open side chat) so
   * the main chat handler ignores its websocket frames and never double-handles
   * streams, completion sounds, or permission prompts.
   */
  excludedSessionId?: string | null;
};

/* ------------------------------------------------------------------ */
/*  Hook                                                              */
/* ------------------------------------------------------------------ */

/**
 * Routes server events into the session store and processing-state map.
 *
 * This is intentionally a thin reducer over the unified `kind`-based
 * protocol: every frame is keyed by the stable app session id, so there is
 * no session-id handoff, no provider branching, and no navigation here.
 * Sidebar events (`session_upserted`, `loading_progress`) are handled by
 * `useProjectsState`, not in this hook.
 */
export function useChatRealtimeHandlers({
  isActive,
  subscribe,
  provider,
  selectedSession,
  currentSessionId,
  setTokenBudget,
  pendingPermissionRequests,
  setPendingPermissionRequests,
  streamTimerRef,
  accumulatedStreamRef,
  lastSeqRef,
  statusCheckSentAtRef,
  watchedRunSessionsRef: providedWatchedRunSessionsRef,
  pendingReplayResetSessionsRef,
  onSessionProcessing,
  onSessionIdle,
  onSessionBackground,
  getSessionActivity,
  requestLatestMessages,
  sessionStore,
  onSessionOpenElsewhere,
  onBackgroundWorkRefusal,
  onSteerOutcome,
  scopedToViewedSession = false,
  excludedSessionId = null,
}: UseChatRealtimeHandlersArgs) {
  const { preferences } = useNodeTransport();
  // ChatInterface shares one set between this hook and its sibling; a caller
  // that passes none (a test mounting the hook alone) gets a private one.
  const ownWatchedRunSessionsRef = useRef(new Set<string>());
  const watchedRunSessionsRef = providedWatchedRunSessionsRef ?? ownWatchedRunSessionsRef;
  // Session switches can send `chat.subscribe` before this effect has a chance
  // to rebind the websocket listener. Read the visible session id from a ref
  // so a fast `chat_subscribed` ack is matched against the current view, not
  // the previous render's closed-over selection.
  const activeViewSessionIdRef = useRef<string | null>(selectedSession?.id || currentSessionId || null);
  activeViewSessionIdRef.current = selectedSession?.id || currentSessionId || null;
  const excludedSessionIdRef = useRef<string | null>(excludedSessionId);
  excludedSessionIdRef.current = excludedSessionId;
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;

  // Keep the latest pending-permission snapshot available to the websocket
  // listener so back-to-back permission events can dedupe and re-arm the
  // notification sound before React finishes a rerender.
  const pendingPermissionRequestsRef = useRef(pendingPermissionRequests);

  useEffect(() => {
    pendingPermissionRequestsRef.current = pendingPermissionRequests;
  }, [pendingPermissionRequests]);

  useEffect(() => {
    // What a session that has finished responding is left with: the tasks it
    // launched that are still running, or nothing, which marks it idle. The
    // store's records are what the transcript's cards fold their live status
    // from, so this reads the same answer they draw.
    const reportRemainingBackgroundWork = (sid: string) => {
      const { ended } = readBackgroundTaskStops(sid);
      onSessionBackground?.(sid, collectRunningBackgroundTasks(normalizedToChatMessages(sessionStore.getMessages(sid)))
        .filter((task) => !ended.has(task.taskId)));
    };

    const handleEvent = (msg: ServerEvent) => {
      if (!msg.kind) {
        return;
      }

      const activeViewSessionId = activeViewSessionIdRef.current;
      const explicitSid = typeof msg.sessionId === 'string' && msg.sessionId ? msg.sessionId : null;
      const sid = explicitSid || activeViewSessionId;
      // The notification sound may name only the event's own session: the
      // fallback to the viewed session above would name the wrong one.
      const soundSessionId = explicitSid || undefined;

      if (msg.kind !== 'websocket_reconnected') {
        if (scopedToViewedSession) {
          if (!activeViewSessionId || explicitSid !== activeViewSessionId) {
            return;
          }
        } else if (excludedSessionIdRef.current && explicitSid === excludedSessionIdRef.current) {
          return;
        }
      }

      // Record replay progress for every sequenced live event.
      if (sid && typeof msg.seq === 'number') {
        // Only a run's stream carries `seq`, so this socket is receiving it.
        if (msg.kind !== 'complete') {
          watchedRunSessionsRef.current.add(sid);
        }
        const known = lastSeqRef.current.get(sid) ?? 0;
        if (msg.seq > known) {
          lastSeqRef.current.set(sid, msg.seq);
        }
      }

      switch (msg.kind) {
        case 'websocket_reconnected':
          // Completed runs are read over REST; live replay/status comes from
          // useChatSessionState's socket subscription independently. Never
          // make that subscription wait for (or repeat after) a slow history
          // read, and refresh even if the old UI still says "processing".
          if (activeViewSessionId) {
            void requestLatestMessages(activeViewSessionId, isActiveRef.current);
          }
          return;

        // Settled by useChatSteering; neither accepted nor refused corrections
        // start/end a run or become an assistant/error transcript row.
        case 'chat_steer_result':
          return;

        case 'history_truncated': {
          // An already-sent message was replaced. Every client watching this
          // session drops the superseded turns before the replacement streams
          // in, so a second tab does not end up showing the question twice.
          if (sid && typeof msg.anchorId === 'string') {
            sessionStore.truncateAt(sid, msg.anchorId);
          }
          return;
        }

        case 'chat_subscribed': {
          // Ack for chat.subscribe: authoritative processing state plus any
          // pending tool-permission prompts for the run.
          if (!sid) return;

          if (pendingReplayResetSessionsRef?.current.delete(sid) && sid === activeViewSessionId) {
            if (streamTimerRef.current) {
              clearTimeout(streamTimerRef.current);
              streamTimerRef.current = null;
            }
            accumulatedStreamRef.current = '';
          }

          if (msg.isProcessing) {
            watchedRunSessionsRef.current.add(sid);
            onSessionProcessing?.(sid, {
              canInterrupt: typeof msg.canInterrupt === 'boolean' ? msg.canInterrupt : undefined,
            });
          } else {
            // Same staleness rule as the idle below: a send that started
            // after this subscribe went out is a run this socket is watching.
            const sentAt = statusCheckSentAtRef.current.get(sid);
            const activity = getSessionActivity?.(sid);
            const startedSinceSubscribe = Boolean(
              activity && !activity.background && sentAt !== undefined && activity.startedAt >= sentAt,
            );
            if (!startedSinceSubscribe) {
              watchedRunSessionsRef.current.delete(sid);
            }
            // Idle ack: ignore it if a newer request started after the
            // subscribe was sent — the ack describes the older state.
            onSessionIdle?.(sid, {
              ifStartedBefore: statusCheckSentAtRef.current.get(sid),
            });
          }

          const isViewedSession = sid === activeViewSessionId;
          if (isViewedSession && Array.isArray(msg.pendingPermissions)) {
            const nextPendingPermissionRequests = msg.pendingPermissions as PendingPermissionRequest[];
            const hadActionablePermissionRequests = hasActionablePermissionRequests(pendingPermissionRequestsRef.current);
            const hasPendingActionablePermissionRequests = hasActionablePermissionRequests(nextPendingPermissionRequests);

            pendingPermissionRequestsRef.current = nextPendingPermissionRequests;
            setPendingPermissionRequests(nextPendingPermissionRequests);

            if (hasPendingActionablePermissionRequests && !hadActionablePermissionRequests) {
              void playSessionNotification({ event: 'attention', sessionId: soundSessionId, preferences });
            }
          }
          return;
        }

        case 'chat_steer_accepted': {
          // Only the tab that sent the message gets this; it is not a
          // transcript row.
          if (sid && typeof msg.messageId === 'string') {
            onSteerOutcome?.(sid, msg.messageId, 'accepted');
          }
          return;
        }

        case 'chat_abort_result':
        case 'protocol_error': {
          if (sid && msg.kind === 'protocol_error' && msg.code === 'NO_SUCH_TASK' && readBackgroundTaskStops(sid).stopping.size > 0) {
            // The task ended without this page hearing of it; the strip drops
            // it instead of the conversation gaining an error about it.
            recordRefusedTaskStop(sid, typeof msg.taskId === 'string' ? msg.taskId : undefined);
            if (getSessionActivity?.(sid)?.background) {
              reportRemainingBackgroundWork(sid);
            }
            return;
          }
          // A message sent into a turn that had already ended. The run is not
          // failing — it finished — so nothing is shown or idled here; the
          // composer sends the message as the next turn instead.
          if (sid && msg.code === 'STEER_UNAVAILABLE' && typeof msg.messageId === 'string') {
            onSteerOutcome?.(sid, msg.messageId, 'refused');
            return;
          }
          console.error('[Chat] Protocol error:', msg.code, msg.error);
          // The ✕ on a task whose end never reached this client (its process
          // went away, say): settle its card and chip instead of reporting a
          // failure the user can do nothing about.
          if (sid && msg.code === 'NO_SUCH_TASK' && typeof msg.taskId === 'string') {
            const rows = normalizedToChatMessages(sessionStore.getMessages(sid))
              .filter((message) => readBackgroundTaskId(message) === msg.taskId);
            // A resumed agent can name the task on more than one running row.
            const launches = listRunningBackgroundLaunches(rows);
            for (const launch of launches) {
              handleEvent({
                kind: 'task_status',
                event: 'updated',
                id: `task_gone_${launch.toolId}`,
                sessionId: sid,
                provider,
                timestamp: new Date().toISOString(),
                taskId: msg.taskId,
                toolUseId: launch.toolId,
                status: 'stopped',
              });
            }
            if (launches.length > 0) {
              return;
            }
            // Its end arrived before the refusal: the card has settled already.
            if (rows.some((message) => {
              const status = readBackgroundTaskStatus(message);
              return status !== undefined && status !== 'running';
            })) {
              return;
            }
          }
          if (sid) {
            // Surface the failure in the conversation and stop the spinner —
            // the run never started (or was rejected), so no `complete` follows.
            // Control failures concern the task/request, not the live response.
            if (msg.kind !== 'chat_abort_result' && !['NO_SUCH_TASK', 'TASK_ID_REQUIRED', 'TASK_STOP_FAILED'].includes(String(msg.code))) {
              onSessionIdle?.(sid);
              // A refused send never became a run on this socket; if the
              // session is busy with another run, that one still has to attach.
              watchedRunSessionsRef.current.delete(sid);
            }
            sessionStore.appendRealtime(sid, {
              id: `protocol_error_${Date.now()}`,
              sessionId: sid,
              timestamp: new Date().toISOString(),
              provider,
              kind: 'error',
              content: String(msg.error || 'Request failed'),
            } as NormalizedMessage);
          }
          return;
        }

        case 'side_question': {
          if (scopedToViewedSession) {
            return;
          }
          // A side question never touches the session's transcript: it goes
          // to the side-question store, for whichever session it names, and
          // never falls through to the message-kind handling below.
          sideQuestionStore.applyEvent(msg as unknown as SideQuestionEvent);
          return;
        }

        // Sidebar/global events — owned by useProjectsState.
        case 'session_upserted':
        case 'loading_progress':
        // Owned by useScheduledMessages / useSessionPullRequests; not a transcript row.
        case 'scheduled_messages_changed':
        case 'pr_auto_drive_changed':
          return;

        default:
          break;
      }

      /* -------------------------------------------------------------- */
      /*  Provider NormalizedMessage handling                            */
      /* -------------------------------------------------------------- */

      // --- Streaming: buffer for performance ---
      if (msg.kind === 'stream_delta') {
        const text = (msg.content as string) || '';
        if (!text) return;
        if (sid && sid === activeViewSessionId) {
          accumulatedStreamRef.current += text;
          if (!streamTimerRef.current) {
            streamTimerRef.current = window.setTimeout(() => {
              streamTimerRef.current = null;
              if (sid) {
                sessionStore.updateStreaming(sid, accumulatedStreamRef.current, provider);
              }
            }, 100);
          }
        } else if (sid) {
          // Route to store for non-active sessions without corrupting the viewed stream buffer.
          sessionStore.appendRealtime(sid, msg as unknown as NormalizedMessage);
        }
        return;
      }

      if (msg.kind === 'stream_end') {
        if (sid && sid === activeViewSessionId) {
          if (streamTimerRef.current) {
            clearTimeout(streamTimerRef.current);
            streamTimerRef.current = null;
          }
          if (accumulatedStreamRef.current) {
            sessionStore.updateStreaming(sid, accumulatedStreamRef.current, provider);
          }
          sessionStore.finalizeStreaming(sid);
          accumulatedStreamRef.current = '';
        } else if (sid) {
          sessionStore.finalizeStreaming(sid);
        }
        return;
      }

      // --- All other messages: route to store ---
      const shouldPersist =
        msg.kind !== 'complete'
        && msg.kind !== 'status'
        && msg.kind !== 'permission_request'
        && msg.kind !== 'permission_resolved'
        && msg.kind !== 'permission_cancelled';

      if (sid && shouldPersist) {
        sessionStore.appendRealtime(sid, msg as unknown as NormalizedMessage);
      }

      // A user message on the live stream is a steered message the agent just
      // read (the turn's own prompt is never echoed); the composer drops its
      // card if it is one of its own.
      if (sid && msg.kind === 'text' && msg.role === 'user' && typeof msg.id === 'string') {
        onSteerOutcome?.(sid, msg.id, 'delivered');
      }

      // --- UI side effects for specific kinds ---
      switch (msg.kind) {
        case 'complete': {
          // Flush any remaining streaming state belonging to the viewed session.
          if (sid && sid === activeViewSessionId) {
            if (streamTimerRef.current) {
              clearTimeout(streamTimerRef.current);
              streamTimerRef.current = null;
            }
            if (accumulatedStreamRef.current) {
              sessionStore.updateStreaming(sid, accumulatedStreamRef.current, provider);
              sessionStore.finalizeStreaming(sid);
            }
            accumulatedStreamRef.current = '';
          }

          // `complete` is the unified terminal event — every provider run ends
          // with exactly one, regardless of success, failure, or abort. The
          // indicator derives from the processing map, so the entry changes
          // immediately and atomically: a turn that ended with tasks still
          // running leaves the session as background work — the CLI is held
          // open for them — and any other leaves it idle. An abort releases
          // the CLI and takes that work down with it.
          if (sid) {
            // The run is over; the session's next one starts unwatched.
            watchedRunSessionsRef.current.delete(sid);
          }
          if (sid && !msg.aborted) {
            reportRemainingBackgroundWork(sid);
          } else {
            onSessionIdle?.(sid);
          }
          if (sid === activeViewSessionId) {
            pendingPermissionRequestsRef.current = [];
            setPendingPermissionRequests([]);
          }

          if (msg.aborted) {
            // Stop can finalize persisted tool/input rows after the last
            // live snapshot. Reconcile them without playing a success sound.
            if (sid && sid === activeViewSessionId) {
              void requestLatestMessages(sid, isActiveRef.current);
            }
            break;
          }

          // Celebrate only successful runs (failed runs end with success: false).
          if (!scopedToViewedSession && msg.success !== false) {
            showCompletionTitleIndicator();
            void playSessionNotification({ event: 'finished', sessionId: soundSessionId, preferences });
          }

          // The session id is stable for the whole conversation (allocated
          // before the first send), so the only follow-up is syncing the
          // viewed conversation with the now-persisted transcript.
          if (sid && sid === activeViewSessionId) {
            void requestLatestMessages(sid, isActiveRef.current);
          }

          break;
        }

        // 'error' is an informational message row, not a terminal event —
        // providers emit it for mid-run stderr output too. Run teardown is
        // always signalled by the unified 'complete' that follows.

        case 'permission_request': {
          if (!msg.requestId) break;
          if (isActionablePermissionRequest({ toolName: msg.toolName })) {
            void playSessionNotification({ event: 'attention', sessionId: soundSessionId, preferences });
          }

          if (sid === activeViewSessionId) {
            const previousPendingPermissionRequests = pendingPermissionRequestsRef.current;
            if (!previousPendingPermissionRequests.some((request) => request.requestId === msg.requestId)) {
              const nextPendingPermissionRequests = [...previousPendingPermissionRequests, {
                requestId: msg.requestId as string,
                toolName: (msg.toolName as string) || 'UnknownTool',
                input: msg.input,
                context: msg.context,
                sessionId: sid || null,
                receivedAt: new Date(),
              }];

              pendingPermissionRequestsRef.current = nextPendingPermissionRequests;
              setPendingPermissionRequests(nextPendingPermissionRequests);
            }
          }
          if (sid) {
            onSessionProcessing?.(sid);
          }
          break;
        }

        // `permission_resolved` arrives when any client answers the prompt: it
        // retracts a replayed `permission_request` after a mid-run refresh and
        // clears the prompt in other tabs watching the same run.
        case 'permission_resolved':
        case 'permission_cancelled': {
          if (msg.requestId && sid === activeViewSessionId) {
            const nextPendingPermissionRequests = pendingPermissionRequestsRef.current.filter(
              (request: PendingPermissionRequest) => request.requestId !== msg.requestId,
            );

            pendingPermissionRequestsRef.current = nextPendingPermissionRequests;
            setPendingPermissionRequests(nextPendingPermissionRequests);
          }
          break;
        }

        case 'status': {
          if (msg.text === 'token_budget' && msg.tokenBudget) {
            // The counter shows the viewed session's context; budgets from
            // other concurrently running sessions must not overwrite it.
            if (sid === activeViewSessionId) {
              setTokenBudget(msg.tokenBudget as Record<string, unknown>);
            }
          } else if (sid && (msg.text || typeof msg.canInterrupt === 'boolean')) {
            onSessionProcessing?.(sid, {
              ...(typeof msg.text === 'string' ? { statusText: msg.text } : {}),
              canInterrupt: typeof msg.canInterrupt === 'boolean' ? msg.canInterrupt : undefined,
            });
          }
          break;
        }

        case 'task_status': {
          // A task's notification, or the patch that killed it, can leave a
          // session that was only doing background work with nothing left
          // to do. A turn in flight is left alone: its `complete` reports.
          if (
            sid
            && (msg.event === 'notification' || msg.event === 'updated')
            && getSessionActivity?.(sid)?.background
          ) {
            reportRemainingBackgroundWork(sid);
          }
          // The notification carries only a summary; the task's actual result
          // is folded onto its card by the history reader, so a card that
          // just settled live shows it only after a sync — the same sync a
          // turn's `complete` triggers. Without it the result waited for a
          // manual reload.
          if (sid && sid === activeViewSessionId && msg.event === 'notification') {
            void requestLatestMessages(sid, isActiveRef.current);
          }
          break;
        }

        case 'error': {
          const takeOver = msg.takeOver as Record<string, unknown> | undefined;
          if (sid && msg.code === 'CLAUDE_SESSION_OPEN_ELSEWHERE' && takeOver?.canTakeOver === true) {
            onSessionOpenElsewhere?.(sid, {
              pid: Number(takeOver.pid),
              entrypoint: String(takeOver.entrypoint ?? ''),
              messageId: typeof takeOver.messageId === 'string' ? takeOver.messageId : null,
            });
          }
          const backgroundWork = msg.backgroundWork as Record<string, unknown> | undefined;
          if (sid && msg.code === 'CLAUDE_BACKGROUND_WORK_RUNNING') {
            onBackgroundWorkRefusal?.(sid, typeof backgroundWork?.messageId === 'string' ? backgroundWork.messageId : null);
          }
          break;
        }

        // text, tool_use, tool_result, thinking, task_notification
        // → already routed to store above, no UI side effects needed
        default:
          break;
      }
    };

    return subscribe(handleEvent);
  }, [
    preferences,
    subscribe,
    provider,
    selectedSession,
    currentSessionId,
    setTokenBudget,
    pendingPermissionRequests,
    setPendingPermissionRequests,
    streamTimerRef,
    accumulatedStreamRef,
    lastSeqRef,
    watchedRunSessionsRef,
    pendingReplayResetSessionsRef,
    statusCheckSentAtRef,
    onSessionProcessing,
    onSessionIdle,
    onSessionBackground,
    getSessionActivity,
    requestLatestMessages,
    sessionStore,
    onSessionOpenElsewhere,
    onBackgroundWorkRefusal,
    onSteerOutcome,
    scopedToViewedSession,
  ]);
}

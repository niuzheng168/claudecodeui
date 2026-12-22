import { useCallback, useEffect, useRef, useState } from 'react';

import type { BackgroundTaskOutput, SubagentActivity, SubagentTranscript } from '@/shared/types';
import { ApiRequestError } from '@/shared/api';
import { useNodeApi } from '@/shared/transport';

/** How often an open viewer re-reads a running agent or command. */
export const SUBAGENT_TRANSCRIPT_POLL_MS = 3_000;

/** How many entries one page of the full transcript asks for. */
export const SUBAGENT_TRANSCRIPT_PAGE = 500;

/**
 * What a node answered, read so an old node degrades instead of failing:
 * one without the route serves its app page (HTML, status 200) for any
 * unknown `/api/…` path, so a body that is not JSON — or a bare 404 — means
 * the node predates the route. A JSON 404 with the route's own code means the
 * node has the route but no transcript for this agent.
 */
type NodeAnswer<T> =
  | { kind: 'ok'; data: T }
  | { kind: 'unsupported' }
  | { kind: 'notFound'; message: string };

const NOT_FOUND_CODES = new Set(['SUBAGENT_NOT_FOUND', 'BACKGROUND_TASK_OUTPUT_NOT_FOUND']);

async function readNodeAnswer<T>(response: Response): Promise<NodeAnswer<T>> {
  let body: { success?: boolean; data?: T; error?: unknown } | null;
  try {
    body = await response.json();
  } catch {
    return { kind: 'unsupported' };
  }
  if (!body || typeof body !== 'object') {
    return { kind: 'unsupported' };
  }
  if (response.ok && body.success !== false && body.data) {
    return { kind: 'ok', data: body.data };
  }

  const error = body.error && typeof body.error === 'object' ? body.error as { code?: unknown; message?: unknown } : null;
  const code = typeof error?.code === 'string' ? error.code : undefined;
  const message = typeof error?.message === 'string' ? error.message : typeof body.error === 'string' ? body.error : '';
  if (response.status === 404) {
    return code && NOT_FOUND_CODES.has(code) ? { kind: 'notFound', message } : { kind: 'unsupported' };
  }
  throw new ApiRequestError(message || `Request failed (${response.status})`, { code, status: response.status });
}

type LoadedTranscript = Omit<SubagentTranscript, 'activity' | 'offset'> & { activity: SubagentActivity[] };

/**
 * Lays one page over what was already read: entries before the page's offset
 * are kept, the page replaces everything from there, and the agent's details
 * a page leaves out are kept from earlier pages.
 */
function mergeTranscriptPage(previous: LoadedTranscript | null, page: SubagentTranscript, keepBefore: number): LoadedTranscript {
  const { activity, offset: _offset, ...fields } = page;
  const details = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
  return {
    ...previous,
    ...(details as Omit<SubagentTranscript, 'activity' | 'offset'>),
    activity: [...(previous?.activity.slice(0, keepBefore) ?? []), ...activity],
  };
}

export type SubagentTranscriptState =
  | { phase: 'loading' }
  /** The node predates the route; only what the card already holds can be shown. */
  | { phase: 'unsupported' }
  | { phase: 'notFound'; message: string }
  | { phase: 'error'; message: string }
  | { phase: 'ready'; transcript: LoadedTranscript; loadingMore: boolean };

type TranscriptOptions = {
  sessionId: string | null;
  agentId: string | null;
  /** Whether to read at all: the viewer is open, the card is expanded. */
  enabled: boolean;
  /**
   * Read only the newest entries, replaced on every poll — the inline card's
   * view of a running agent — instead of paging from the first one.
   */
  tail?: number;
};

/**
 * Reads a subagent's full transcript for the viewer, a page at a time, and
 * keeps re-reading it every few seconds while the agent runs — the
 * transcript is the only place a running agent's progress lands. A poll
 * re-reads the last page loaded, so entries that grew a result since are
 * redrawn and new ones appended; reading stops once the agent settles or the
 * viewer closes. A failed poll keeps what was already read.
 */
export function useSubagentTranscript({ sessionId, agentId, enabled, tail }: TranscriptOptions): {
  state: SubagentTranscriptState;
  loadMore: () => void;
} {
  const api = useNodeApi();
  // What was read, for which agent: a read for another agent (or none at all)
  // is still loading as far as this one is concerned.
  const key = enabled && sessionId && agentId ? `${sessionId}\u0000${agentId}\u0000${tail ?? ''}` : null;
  const [stored, setStored] = useState<{ key: string | null; state: SubagentTranscriptState }>({ key: null, state: { phase: 'loading' } });
  const state: SubagentTranscriptState = stored.key === key ? stored.state : { phase: 'loading' };
  // Where the last page read starts: what a poll re-reads from.
  const lastPageOffsetRef = useRef(0);
  const stateRef = useRef(state);
  useEffect(() => {
    stateRef.current = state;
  });

  useEffect(() => {
    if (!key || !sessionId || !agentId) {
      return undefined;
    }

    let cancelled = false;
    let nextRead: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    lastPageOffsetRef.current = 0;
    const setState = (next: (previous: SubagentTranscriptState) => SubagentTranscriptState) => {
      setStored((current) => ({ key, state: next(current.key === key ? current.state : { phase: 'loading' }) }));
    };

    const read = async () => {
      let running = false;
      try {
        const offset = lastPageOffsetRef.current;
        const answer = await readNodeAnswer<SubagentTranscript>(await api.subagentTranscript(
          sessionId,
          agentId,
          tail ? { tail } : { offset, limit: SUBAGENT_TRANSCRIPT_PAGE },
          { signal: controller.signal },
        ));
        if (cancelled) return;
        if (answer.kind !== 'ok') {
          // A later read that finds nothing keeps what an earlier one found.
          setState((previous) => (previous.phase === 'ready' ? previous : answer.kind === 'unsupported'
            ? { phase: 'unsupported' }
            : { phase: 'notFound', message: answer.message }));
          return;
        }
        const page = answer.data;
        running = page.status === 'running';
        setState((previous) => ({
          phase: 'ready',
          // A tail read replaces the whole window it shows.
          transcript: mergeTranscriptPage(previous.phase === 'ready' ? previous.transcript : null, page, tail ? 0 : offset),
          loadingMore: previous.phase === 'ready' ? previous.loadingMore : false,
        }));
      } catch (error) {
        if (cancelled) return;
        setState((previous) => (previous.phase === 'ready'
          ? previous
          : { phase: 'error', message: error instanceof Error ? error.message : String(error) }));
        // A transient failure of a running agent's read is retried.
        running = stateRef.current.phase === 'ready' && stateRef.current.transcript.status === 'running';
      }
      if (running && !cancelled) {
        nextRead = setTimeout(read, SUBAGENT_TRANSCRIPT_POLL_MS);
      }
    };
    void read();

    return () => {
      cancelled = true;
      controller.abort();
      clearTimeout(nextRead);
    };
  }, [api, key, sessionId, agentId, tail]);

  const loadMore = useCallback(() => {
    const current = stateRef.current;
    if (!key || !sessionId || !agentId || current.phase !== 'ready' || current.loadingMore || current.transcript.nextOffset === null) {
      return;
    }
    const offset = current.transcript.nextOffset;
    const setState = (next: (previous: SubagentTranscriptState) => SubagentTranscriptState) => {
      setStored((stale) => (stale.key === key ? { key, state: next(stale.state) } : stale));
    };
    setState((previous) => (previous.phase === 'ready' ? { ...previous, loadingMore: true } : previous));
    void (async () => {
      try {
        const answer = await readNodeAnswer<SubagentTranscript>(
          await api.subagentTranscript(sessionId, agentId, { offset, limit: SUBAGENT_TRANSCRIPT_PAGE }),
        );
        if (answer.kind === 'ok') {
          // Polls now re-read from the page just added.
          lastPageOffsetRef.current = offset;
        }
        setState((previous) => {
          if (previous.phase !== 'ready') return previous;
          if (answer.kind !== 'ok') return { ...previous, loadingMore: false };
          return { phase: 'ready', transcript: mergeTranscriptPage(previous.transcript, answer.data, offset), loadingMore: false };
        });
      } catch {
        setState((previous) => (previous.phase === 'ready' ? { ...previous, loadingMore: false } : previous));
      }
    })();
  }, [api, key, sessionId, agentId]);

  return { state, loadMore };
}

export type BackgroundTaskOutputState =
  | { phase: 'loading' }
  | { phase: 'unsupported' }
  | { phase: 'notFound'; message: string }
  | { phase: 'error'; message: string }
  | { phase: 'ready'; output: BackgroundTaskOutput };

/**
 * Reads the tail of a backgrounded command's output and re-reads it every few
 * seconds while the command runs, so the viewer follows it like `tail -f`.
 */
export function useBackgroundTaskOutput({ sessionId, taskId, enabled }: {
  sessionId: string | null;
  taskId: string | null;
  enabled: boolean;
}): BackgroundTaskOutputState {
  const api = useNodeApi();
  const key = enabled && sessionId && taskId ? `${sessionId}\u0000${taskId}` : null;
  const [stored, setStored] = useState<{ key: string | null; state: BackgroundTaskOutputState }>({ key: null, state: { phase: 'loading' } });

  useEffect(() => {
    if (!key || !sessionId || !taskId) {
      return undefined;
    }

    let cancelled = false;
    let nextRead: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    const setState = (next: BackgroundTaskOutputState | ((previous: BackgroundTaskOutputState) => BackgroundTaskOutputState)) => {
      setStored((current) => {
        const previous = current.key === key ? current.state : { phase: 'loading' as const };
        return { key, state: typeof next === 'function' ? next(previous) : next };
      });
    };

    const read = async () => {
      let running = false;
      try {
        const answer = await readNodeAnswer<BackgroundTaskOutput>(
          await api.backgroundTaskOutput(sessionId, taskId, {}, { signal: controller.signal }),
        );
        if (cancelled) return;
        if (answer.kind !== 'ok') {
          setState((previous) => (previous.phase === 'ready' ? previous : answer.kind === 'unsupported'
            ? { phase: 'unsupported' }
            : { phase: 'notFound', message: answer.message }));
          return;
        }
        running = answer.data.status === 'running';
        setState({ phase: 'ready', output: answer.data });
      } catch (error) {
        if (cancelled) return;
        setState((previous) => (previous.phase === 'ready'
          ? previous
          : { phase: 'error', message: error instanceof Error ? error.message : String(error) }));
      }
      if (running && !cancelled) {
        nextRead = setTimeout(read, SUBAGENT_TRANSCRIPT_POLL_MS);
      }
    };
    void read();

    return () => {
      cancelled = true;
      controller.abort();
      clearTimeout(nextRead);
    };
  }, [api, key, sessionId, taskId]);

  return stored.key === key ? stored.state : { phase: 'loading' };
}

import { createContext, useContext } from 'react';

import type { BackgroundTaskStatus, SubagentActivity } from '@/shared/types';

/**
 * What the transcript viewer is asked to show: one agent's full transcript,
 * or one backgrounded command's output.
 *
 * `fallback` is what the card that opened it already holds — the preview
 * history attached, the launch's result — and is what the viewer shows when
 * the node is too old to serve the full transcript.
 */
export type SubagentViewerTarget =
  | {
    kind: 'agent';
    agentId: string;
    title?: string;
    fallback?: {
      activity?: SubagentActivity[];
      activityCount?: number;
      prompt?: string;
      result?: string;
      status?: BackgroundTaskStatus;
      model?: string;
    };
  }
  | {
    kind: 'output';
    taskId: string;
    title?: string;
    fallbackOutput?: string;
  };

/**
 * Opens the transcript viewer of the session the transcript belongs to.
 *
 * Provided by ChatInterface beside the session id, since the cards that open
 * it — an agent card, a command row, a background-task chip — sit several
 * components deep. Null outside a session (an exported document, a shared
 * session's page), where there is nothing to read from, and the cards then
 * offer no viewer.
 */
export const SubagentViewerContext = createContext<((target: SubagentViewerTarget) => void) | null>(null);

/** Opens the transcript viewer, or null when there is none to open. */
export function useOpenSubagentViewer(): ((target: SubagentViewerTarget) => void) | null {
  return useContext(SubagentViewerContext);
}

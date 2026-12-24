import path from 'node:path';

import { CopilotEventReader, readCopilotTranscript } from '@/modules/providers/list/copilot/copilot-events.service.js';
import type { CopilotEvent, CopilotTask } from '@/modules/providers/list/copilot/copilot-events.service.js';
import { copilotSessionHolders } from '@/modules/providers/list/copilot/copilot-settings.service.js';
import {
  normalizedMessagesToSubagentActivity, prepareTranscriptMessages, truncateSubagentActivity,
} from '@/shared/index.js';
import type { NormalizedMessage } from '@/shared/index.js';

/** How many of an agent's latest steps its card carries; the viewer reads the rest on demand. */
const MAX_AGENT_PREVIEW = 200;

export type CopilotHistory = {
  events: CopilotEvent[];
  /** The conversation as the chat draws it, oldest first. */
  messages: NormalizedMessage[];
  tasks: CopilotTask[];
  /** What an agent was told, thought and did. */
  agentMessages(task: CopilotTask): NormalizedMessage[];
};

/** Folds every result onto its call; the last one says how background work came out. */
function attachResults(rows: NormalizedMessage[]): void {
  const results = new Map(rows.filter((row) => row.kind === 'tool_result' && row.toolId).map((row) => [row.toolId, row]));
  for (const row of rows) {
    const result = row.kind === 'tool_use' ? results.get(row.toolId) : undefined;
    if (!result) continue;
    row.toolResult = {
      content: String(result.content ?? ''), isError: result.isError === true,
      ...(result.toolUseResult !== undefined ? { toolUseResult: result.toolUseResult } : {}),
    };
  }
}

/**
 * Reads a whole conversation from its transcript. Agents write into the same
 * file as the session that launched them, so their rows are told apart by the
 * call that did. The session pages, the agent viewer and the output viewer
 * all start from this.
 */
export async function readCopilotHistory(transcriptPath: string, sessionId: string): Promise<CopilotHistory> {
  const nativeId = path.basename(path.dirname(transcriptPath));
  const [events, holders] = await Promise.all([readCopilotTranscript(transcriptPath), copilotSessionHolders(nativeId)]);
  const reader = new CopilotEventReader({ sessionId, nativeId });
  const messages: NormalizedMessage[] = [];
  const byAgent = new Map<string, NormalizedMessage[]>();
  const place = (row: NormalizedMessage) => {
    const { parentToolUseId } = row;
    if (typeof parentToolUseId !== 'string') messages.push(row);
    else if (byAgent.has(parentToolUseId)) byAgent.get(parentToolUseId)!.push(row);
    else byAgent.set(parentToolUseId, [row]);
  };
  try {
    for (const event of events) reader.read(event).forEach(place);
    // Work that has not reported is still going only while some process has the session open.
    if (!holders.length) reader.abandon(events[events.length - 1]?.timestamp ?? '').forEach(place);
  } finally {
    reader.close();
  }
  const tasks = [...reader.tasks.values()];

  const lists = [messages, ...byAgent.values()];
  for (const rows of lists) attachResults(rows);
  const calls = new Map(lists.flat().filter((row) => row.kind === 'tool_use').map((row) => [row.toolId, row]));
  for (const task of tasks) {
    const call = task.kind === 'agent' ? calls.get(task.toolCallId) : undefined;
    if (!call) continue;
    const activity = normalizedMessagesToSubagentActivity(byAgent.get(task.toolCallId) ?? []).filter((entry) => entry.kind !== 'user');
    call.subagent = { ...reader.agentInfo(task), activityCount: activity.length };
    if (activity.length) call.subagentTools = activity.slice(-MAX_AGENT_PREVIEW).map(truncateSubagentActivity);
  }
  return {
    events, tasks, messages: prepareTranscriptMessages(messages),
    agentMessages: (task) => byAgent.get(task.toolCallId) ?? [],
  };
}

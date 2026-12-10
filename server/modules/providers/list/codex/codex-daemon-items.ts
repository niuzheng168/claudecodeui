import type { AnyRecord, NativeTranscriptPosition, SubagentInfo } from '@/shared/index.js';
import { readObjectRecord } from '@/shared/index.js';

/**
 * The tool id of the card a spawned agent's thread is drawn on.
 *
 * A native thread reports on its agents across several items — the
 * `spawnAgent` call, then every `wait` / `sendInput` that names the agent and
 * carries its latest state — and none of the later ones knows the spawn's own
 * id. Keying the card by the agent's thread lets each of them address it
 * without remembering anything, live or on a history read.
 */
export function codexAgentToolId(threadId: string): string {
  return `codex-agent-${threadId}`;
}

/** A native collab agent state (`CollabAgentStatus`) as a card's status. */
function readCollabAgentStatus(status: unknown): SubagentInfo['status'] {
  switch (status) {
    case 'completed':
      return 'completed';
    case 'errored':
      return 'failed';
    case 'interrupted':
    case 'shutdown':
      return 'stopped';
    default:
      // `pendingInit` and `running`.
      return 'running';
  }
}

/** The one-line summary a spawned agent's card shows: the head of its task. */
function describeCollabPrompt(prompt: string): string | undefined {
  const head = prompt.split('\n', 1)[0]?.trim();
  if (!head) return undefined;
  return head.length > 80 ? `${head.slice(0, 79)}…` : head;
}

/**
 * Projects a `collabAgentToolCall`. A `spawnAgent` becomes the agent's `Task`
 * card, keyed by its thread (`codexAgentToolId`). Every other collab call —
 * `wait`, `sendInput`, `closeAgent`… — is orchestration the transcript does
 * not draw, but the agent states it carries are the only word on how each
 * agent stands, so each becomes a `codex_agent_state` record: the history
 * reader folds those into the cards, and the live normalizer turns them into
 * task events (and, once an agent has answered, the answer on its card).
 */
function projectCollabAgentItem(item: AnyRecord, base: AnyRecord): AnyRecord[] {
  const receivers = Array.isArray(item.receiverThreadIds)
    ? item.receiverThreadIds.filter((id: unknown): id is string => typeof id === 'string' && id.length > 0)
    : [];
  const states = readObjectRecord(item.agentsStates) ?? {};

  if (item.tool === 'spawnAgent') {
    const threadId = receivers[0];
    const prompt = typeof item.prompt === 'string' ? item.prompt : '';
    const state = threadId ? readObjectRecord(states[threadId]) : null;
    const toolCallId = threadId ? codexAgentToolId(threadId) : item.id;
    const status: SubagentInfo['status'] = item.status === 'failed' ? 'failed' : readCollabAgentStatus(state?.status);
    const records: AnyRecord[] = [{
      ...base, type: 'tool_use', toolName: 'Task', toolCallId,
      toolInput: {
        ...(describeCollabPrompt(prompt) ? { description: describeCollabPrompt(prompt) } : {}),
        ...(prompt ? { prompt } : {}),
      },
      subagent: {
        id: threadId ?? item.id,
        status,
        ...(typeof item.model === 'string' && item.model ? { model: item.model } : {}),
      },
    }];
    if (threadId && state) {
      records.push(...projectAgentState(base, item.id, threadId, state));
    }
    return records;
  }

  return receivers.flatMap((threadId: string) => {
    const state = readObjectRecord(states[threadId]);
    return state ? projectAgentState(base, item.id, threadId, state) : [];
  });
}

function projectAgentState(base: AnyRecord, itemId: string, threadId: string, state: AnyRecord): AnyRecord[] {
  // `notFound` says the parent's runtime has lost track of the agent (a close
  // already ran, or the runtime restarted), not how the agent ended: it must
  // not overwrite what an earlier state said, and an agent with nothing
  // settled is asked its own thread instead.
  if (state.status === 'notFound') return [];
  return [{
    ...base,
    uuid: `${itemId}:${threadId}`,
    type: 'codex_agent_state',
    toolCallId: codexAgentToolId(threadId),
    agentThreadId: threadId,
    status: readCollabAgentStatus(state.status),
    ...(typeof state.message === 'string' && state.message ? { message: state.message } : {}),
  }];
}

/**
 * Used by the Codex daemon runtime and history reader. Projects app-server
 * items onto the existing provider normalizer, preserving IDs across progress,
 * completion, and history reloads rather than synthesizing a second transcript.
 */
export function projectCodexDaemonItem(
  value: unknown,
  turnId: string,
  timestamp: string,
  nativePosition?: NativeTranscriptPosition,
): AnyRecord[] {
  const item = readObjectRecord(value);
  if (!item || typeof item.id !== 'string') return [];
  const base = { uuid: item.id, itemId: item.id, timestamp, ...(nativePosition ? { nativePosition } : {}) };
  const status = item.status === 'inProgress' ? 'in_progress' : item.status;
  const live = { ...base, type: 'item', status };

  switch (item.type) {
    case 'userMessage':
      return [{
        ...base,
        turnId,
        ...(typeof item.clientId === 'string' && item.clientId.length > 0 ? { clientMessageId: item.clientId } : {}),
        message: { role: 'user', content: item.content },
        images: Array.isArray(item.content)
          ? item.content.filter((part: AnyRecord) => part?.type === 'localImage')
            .map((part: AnyRecord) => ({ path: part.path }))
          : undefined,
      }];
    case 'agentMessage':
      return [{ ...base, message: { role: 'assistant', content: item.text || '' } }];
    case 'reasoning':
      return [{
        ...base, type: 'thinking',
        message: { content: Array.isArray(item.summary) ? item.summary.join('\n') : '' },
      }];
    case 'commandExecution':
      return [{
        ...live, itemType: 'command_execution',
        command: item.command, output: item.aggregatedOutput || '', exitCode: item.exitCode,
      }];
    case 'mcpToolCall':
      return [{
        ...live, itemType: 'mcp_tool_call', server: item.server, tool: item.tool,
        arguments: item.arguments, result: item.result, error: item.error,
      }];
    case 'fileChange': {
      const changes: AnyRecord[] = Array.isArray(item.changes) ? item.changes : [];
      const records: AnyRecord[] = [{
        ...live, itemType: 'file_change',
        changes: changes.map((change) => ({
          ...change, kind: readObjectRecord(change.kind)?.type ?? change.kind,
        })),
      }];
      if (status !== 'in_progress') {
        for (const [index, change] of changes.entries()) {
          records.push({
            ...base, uuid: `${item.id}_${index}_result`, type: 'tool_result',
            toolCallId: `${item.id}_${index}`, output: change.diff || '',
            isError: status === 'failed',
          });
        }
      }
      return records;
    }
    case 'plan':
      return [{ ...base, type: 'tool_use', toolName: 'ExitPlanMode', toolCallId: item.id, toolInput: { plan: item.text || '' } }];
    case 'webSearch':
      return [{ ...live, itemType: 'web_search', query: item.action?.query ?? item.query ?? '' }];
    case 'dynamicToolCall': {
      const records: AnyRecord[] = [{
        ...base, type: 'tool_use', toolName: item.tool || 'Tool',
        toolCallId: item.id, toolInput: item.arguments,
      }];
      if (status !== 'in_progress') {
        records.push({
          ...base, uuid: `${item.id}_result`, type: 'tool_result',
          toolCallId: item.id, output: JSON.stringify(item.contentItems ?? item.result ?? ''),
          isError: status === 'failed' || item.success === false,
        });
      }
      return records;
    }
    case 'collabAgentToolCall':
      return projectCollabAgentItem(item, base);
    case 'contextCompaction':
      return [{ ...base, type: 'status_note', content: 'Codex compacted this conversation.' }];
    case 'enteredReviewMode':
      return [{
        ...base,
        type: 'status_note',
        content: typeof item.review === 'string' && item.review.trim()
          ? `Started Codex code review: ${item.review.trim()}`
          : 'Started Codex code review.',
      }];
    case 'exitedReviewMode':
      return typeof item.review === 'string' && item.review.trim()
        ? [{ ...base, message: { role: 'assistant', content: item.review } }]
        : [{ ...base, type: 'status_note', content: 'Finished Codex code review.' }];
    default:
      return [];
  }
}

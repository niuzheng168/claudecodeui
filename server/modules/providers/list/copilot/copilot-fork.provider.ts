import { stat } from 'node:fs/promises';

import { copilotDirectory } from '@/modules/providers/list/copilot/copilot-client.service.js';
import { readCopilotTranscript } from '@/modules/providers/list/copilot/copilot-events.service.js';
import type { CopilotEvent } from '@/modules/providers/list/copilot/copilot-events.service.js';
import { copilotTranscriptPath } from '@/modules/providers/list/copilot/copilot-settings.service.js';
import { AppError } from '@/shared/index.js';
import type { IProviderFork } from '@/shared/index.js';

const MAX_NAME_LENGTH = 100;

/**
 * The first event a branch leaves out. A branch from a prompt keeps the
 * answer to it, as Codex's does, so it ends at the next prompt; one from a
 * reply ends with the step that wrote it, tool calls and their results
 * included. Null when it keeps everything.
 */
export function findCopilotForkEnd(events: CopilotEvent[], anchorId: string): string | null | undefined {
  const index = events.findIndex((event) => event.id === anchorId && !event.agentId);
  if (index === -1) return undefined;
  const later = events.slice(index + 1);
  if (events[index].type === 'user.message') {
    return later.find((event) => event.type === 'user.message' && !event.agentId && event.data.delivery !== 'steering')?.id ?? null;
  }
  // What Codey wrote down itself, such as a slash command's answer, stands between two turns.
  if (events[index].type === 'session.info') return later[0]?.id ?? null;
  const stepEnd = later.findIndex((event) => event.type === 'assistant.turn_end' && !event.agentId);
  return stepEnd === -1 ? null : later[stepEnd + 1]?.id ?? null;
}

/** Branches a conversation with Copilot's own fork, also while the original is running. */
export class CopilotForkProvider implements IProviderFork {
  async forkSession(input: {
    providerSessionId: string;
    jsonlPath: string;
    projectPath: string;
    upToAnchorId?: string;
    title?: string;
  }): Promise<{ providerSessionId: string; jsonlPath: string }> {
    const end = input.upToAnchorId
      ? findCopilotForkEnd(await readCopilotTranscript(copilotTranscriptPath(input.providerSessionId)), input.upToAnchorId)
      : null;
    if (end === undefined) {
      throw new AppError('This message is no longer in the conversation\'s transcript. Reload the session and try again.', {
        code: 'FORK_ANCHOR_NOT_FOUND', statusCode: 409,
      });
    }
    // eslint-disable-next-line no-control-regex -- Copilot refuses names with quotes or control characters.
    const name = input.title?.replace(/["\u0000-\u001f]+/g, ' ').trim().slice(0, MAX_NAME_LENGTH).trim();
    const { sessionId } = await copilotDirectory.use((client) => client.rpc.sessions.fork({
      sessionId: input.providerSessionId, ...(end ? { toEventId: end } : {}), ...(name ? { name } : {}),
    }));
    const jsonlPath = copilotTranscriptPath(sessionId);
    // Confirmed rather than assumed: the caller is about to record that this file exists.
    if (!(await stat(jsonlPath).catch(() => null))) {
      throw new AppError('Copilot reported a fork but wrote no transcript for it.', { code: 'FORK_FAILED', statusCode: 502 });
    }
    return { providerSessionId: sessionId, jsonlPath };
  }
}

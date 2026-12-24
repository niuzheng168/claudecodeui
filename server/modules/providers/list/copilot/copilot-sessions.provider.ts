import { open, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';

import { appConfigDb, sessionsDb } from '@/modules/database/index.js';
import { copilotDirectory } from '@/modules/providers/list/copilot/copilot-client.service.js';
import { readCopilotTranscript } from '@/modules/providers/list/copilot/copilot-events.service.js';
import type { CopilotEvent } from '@/modules/providers/list/copilot/copilot-events.service.js';
import { readCopilotHistory } from '@/modules/providers/list/copilot/copilot-history.service.js';
import { findCopilotProcess, findCopilotProcessByNativeId } from '@/modules/providers/list/copilot/copilot-process.service.js';
import {
  copilotSessionDirectory, copilotSessionsRoot, copilotTranscriptPath, isCopilotSessionId, readCopilotWorkspace,
} from '@/modules/providers/list/copilot/copilot-settings.service.js';
import { summarizeCopilotUsage } from '@/modules/providers/list/copilot/copilot-usage.service.js';
import { applyDiscoveredSessionParent } from '@/modules/providers/services/session-lineage.service.js';
import {
  AppError, normalizeSessionName, normalizedMessagesToSubagentActivity, pageSubagentTranscript, readObjectRecord, sliceTailPage,
} from '@/shared/index.js';
import type {
  BackgroundTaskOutput, FetchHistoryOptions, FetchHistoryResult, IProviderSessions, IProviderSessionSynchronizer,
  NormalizedMessage, SubagentTranscript, SubagentTranscriptPageRequest,
} from '@/shared/index.js';

const LAST_MESSAGE_TAIL_BYTES = 512 * 1024;
/** Set once every conversation that was there before Codey knew Copilot is indexed; the shared scan cursor is newer than those. */
const INDEXED_KEY = 'copilot_sessions_indexed_v1';
/** Copilot allows no quotes in a name; the fork's own name and ID follow the original's. */
const FORKED_FROM = /^Forked from (?:"[^"]*" )?\(([a-f\d-]{36})\)/;

const isPrompt = (event: CopilotEvent): boolean => event.type === 'user.message' && !event.agentId;

/** Registry history facet over Copilot's own transcripts, which its terminal and editors write too. */
export class CopilotSessionsProvider implements IProviderSessions {
  /** Live events are turned into rows by the session's process, which knows what came before them. */
  normalizeMessage(raw: unknown, sessionId: string | null): NormalizedMessage[] {
    const value = readObjectRecord(raw);
    if (value?.provider !== 'copilot' || typeof value.kind !== 'string' || typeof value.id !== 'string') return [];
    return [{ ...value, sessionId: sessionId ?? value.sessionId ?? '' } as NormalizedMessage];
  }

  async fetchHistory(sessionId: string, options: FetchHistoryOptions = {}): Promise<FetchHistoryResult> {
    const limit = options.limit === undefined ? 50 : options.limit;
    const offset = options.offset ?? 0;
    const transcript = options.transcriptPath
      ?? this.transcriptOf(options.providerSessionId ?? sessionsDb.getSessionById(sessionId)?.provider_session_id ?? sessionId);
    if (!transcript || !(await stat(transcript).catch(() => null))) {
      return { messages: [], total: 0, hasMore: false, offset, limit };
    }
    const history = await readCopilotHistory(transcript, sessionId);
    const { page, hasMore } = sliceTailPage(history.messages, limit, offset);
    return {
      messages: page, total: history.messages.length, hasMore, offset, limit,
      tokenUsage: summarizeCopilotUsage(history.events) ?? undefined,
    };
  }

  /** Removes the conversation from Copilot itself, so its terminal no longer offers it either. */
  async deletePersistedSession(providerSessionId: string): Promise<boolean> {
    const directory = copilotSessionDirectory(providerSessionId);
    await findCopilotProcessByNativeId(providerSessionId)?.retire();
    if (!(await stat(directory).catch(() => null))) return false;
    // Copilot also drops it from its search index. Signed out, removing its files still deletes it.
    await copilotDirectory.use((client) => client.deleteSession(providerSessionId)).catch(() => {});
    await rm(directory, { recursive: true, force: true });
    return true;
  }

  async resolveEditAnchor(sessionId: string, anchorId: string): Promise<{ found: boolean; resumeThroughId: string | null }> {
    const events = await this.readEvents(sessionId);
    const index = events.findIndex((event) => event.id === anchorId && isPrompt(event));
    if (index === -1) return { found: false, resumeThroughId: null };
    return { found: true, resumeThroughId: events.slice(0, index).some(isPrompt) ? events[index - 1].id : null };
  }

  /** Copilot can drop the end of a conversation in place, so the session keeps its ID. */
  async rewindSession(sessionId: string, keepThroughId: string | null): Promise<void> {
    const nativeId = this.nativeIdOf(sessionId);
    const events = await this.readEvents(sessionId);
    const kept = keepThroughId === null ? events.findIndex(isPrompt) - 1 : events.findIndex((event) => event.id === keepThroughId);
    const first = events[kept + 1];
    if (!nativeId || !first || (keepThroughId !== null && kept === -1)) {
      throw new AppError('This point of the conversation is no longer in its transcript. Reload the session and try again.', {
        code: 'EDIT_ANCHOR_NOT_FOUND', statusCode: 409,
      });
    }
    const running = findCopilotProcess(sessionId);
    if (running) {
      await running.truncate(first.id);
      return;
    }
    await copilotDirectory.use(async (client) => {
      const session = await client.resumeSession(nativeId, { clientName: 'codey', suppressResumeEvent: true });
      try {
        await session.rpc.history.truncate({ eventId: first.id });
      } finally {
        await session.disconnect().catch(() => {});
      }
    });
  }

  async readSubagentTranscript(sessionId: string, agentId: string, page: SubagentTranscriptPageRequest): Promise<SubagentTranscript | null> {
    const transcript = this.transcriptOf(this.nativeIdOf(sessionId));
    if (!transcript || !(await stat(transcript).catch(() => null))) return null;
    const history = await readCopilotHistory(transcript, sessionId);
    const task = history.tasks.find((candidate) => candidate.kind === 'agent' && candidate.nativeId === agentId);
    if (!task) return null;
    const activity = normalizedMessagesToSubagentActivity(history.agentMessages(task));
    const prompt = activity.find((entry) => entry.kind === 'user')?.content;
    return {
      agentId, status: task.status, ...pageSubagentTranscript(activity, page), description: task.description,
      ...(prompt ? { prompt } : {}), ...(task.model ? { model: task.model } : {}), ...(task.name ? { name: task.name } : {}),
    };
  }

  /** Copilot keeps a command's output in its process while it runs, and on the call's row once it has ended. */
  async readBackgroundTaskOutput(sessionId: string, taskId: string, options: { tailBytes: number }): Promise<BackgroundTaskOutput | null> {
    const transcript = this.transcriptOf(this.nativeIdOf(sessionId));
    if (!transcript || !(await stat(transcript).catch(() => null))) return null;
    const history = await readCopilotHistory(transcript, sessionId);
    const task = history.tasks.find((candidate) => candidate.kind === 'shell' && candidate.taskId === taskId);
    if (!task) return null;
    const recorded = task.status === 'running' ? undefined
      : [...history.messages, ...history.tasks.flatMap((agent) => history.agentMessages(agent))]
        .find((row) => row.kind === 'tool_use' && row.toolId === task.toolCallId)?.toolResult?.content;
    const output = Buffer.from(findCopilotProcess(sessionId)?.outputs.get(task.toolCallId) ?? recorded ?? '');
    return {
      taskId, status: task.status, outputFile: '', size: output.length, truncated: output.length > options.tailBytes,
      content: output.subarray(Math.max(0, output.length - options.tailBytes)).toString('utf8'),
    };
  }

  private nativeIdOf(sessionId: string): string | null {
    const session = sessionsDb.getSessionById(sessionId);
    return session ? session.provider_session_id : sessionId;
  }

  private transcriptOf(nativeId: string | null): string | null {
    return nativeId && isCopilotSessionId(nativeId) ? copilotTranscriptPath(nativeId) : null;
  }

  private async readEvents(sessionId: string): Promise<CopilotEvent[]> {
    const transcript = this.transcriptOf(this.nativeIdOf(sessionId));
    return transcript ? readCopilotTranscript(transcript).catch(() => []) : [];
  }
}

/**
 * When someone last said something. Copilot also appends rows when nobody
 * did, such as its accounting as a process exits; dated by those, a session
 * archived long after its last message would come back as recent.
 */
async function readLastMessageTime(transcriptPath: string): Promise<string | undefined> {
  const file = await open(transcriptPath);
  try {
    const { size } = await file.stat();
    const buffer = Buffer.alloc(Math.min(size, LAST_MESSAGE_TAIL_BYTES));
    await file.read(buffer, 0, buffer.length, size - buffer.length);
    for (const line of buffer.toString('utf8').split('\n').reverse()) {
      if (!/^\{"type":"(?:user\.message|assistant\.message|tool\.execution_\w+)"/.test(line)) continue;
      try {
        const time = Date.parse(String(readObjectRecord(JSON.parse(line))?.timestamp));
        if (Number.isFinite(time)) return new Date(time).toISOString();
      } catch {
        // Still being written.
      }
    }
    return undefined;
  } finally {
    await file.close();
  }
}

/** Registry/watcher index of every conversation under Copilot's home, whoever started it. */
export class CopilotSessionSynchronizer implements IProviderSessionSynchronizer {
  async synchronize(since?: Date): Promise<number> {
    const entries = await readdir(copilotSessionsRoot(), { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const cursor = appConfigDb.get(INDEXED_KEY) ? since : undefined;
    let count = 0;
    for (const entry of entries) {
      if (!entry.isDirectory() || !isCopilotSessionId(entry.name)) continue;
      const file = copilotTranscriptPath(entry.name);
      const info = await stat(file).catch(() => null);
      if (info && !(cursor && info.mtime < cursor) && await this.synchronizeFile(file)) count += 1;
    }
    appConfigDb.set(INDEXED_KEY, new Date().toISOString());
    return count;
  }

  async synchronizeFile(file: string): Promise<string | null> {
    const id = path.basename(path.dirname(file));
    if (!isCopilotSessionId(id) || path.resolve(file) !== copilotTranscriptPath(id)) return null;
    if (sessionsDb.isProviderSessionSuperseded(id, 'copilot')) return null;
    const existing = sessionsDb.getSessionByProviderSessionId(id);
    if (existing?.is_ephemeral) return null;
    const workspace = await readCopilotWorkspace(id);
    // A session opened and closed without a word has no message.
    const lastMessageAt = await readLastMessageTime(file).catch(() => undefined);
    if (!workspace || (!lastMessageAt && !existing)) return null;

    const name = normalizeSessionName(workspace.name ?? undefined, existing?.custom_name || 'Copilot Session');
    const appSessionId = sessionsDb.createSession(
      id, 'copilot', workspace.cwd, name, workspace.createdAt ?? undefined, lastMessageAt ?? existing?.updated_at ?? undefined, file,
    );
    // A name given in Copilot's terminal beats the one Codey generated, though not one given here.
    if (workspace.userNamed) sessionsDb.updateSessionSyncedName(appSessionId, name, id);
    await applyDiscoveredSessionParent(appSessionId, 'copilot', id, existing ? null : await this.readForkSource(file));
    return appSessionId;
  }

  private async readForkSource(file: string): Promise<string | null> {
    const events = await readCopilotTranscript(file).catch((): CopilotEvent[] => []);
    const fork = events.filter((event) => event.type === 'session.info' && event.data.infoType === 'fork').pop();
    return FORKED_FROM.exec(String(fork?.data.message ?? ''))?.[1] ?? null;
  }
}

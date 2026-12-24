import { readCopilotTranscript } from '@/modules/providers/list/copilot/copilot-events.service.js';
import type { CopilotEvent } from '@/modules/providers/list/copilot/copilot-events.service.js';
import { readObjectRecord } from '@/shared/index.js';
import type { AnyRecord, ProviderTokenUsage } from '@/shared/index.js';

const count = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0;

/**
 * Adds up what a session's model calls reported. The transcript keeps each
 * call as `session.usage_record`; a running session announces the same call as
 * `assistant.usage`. Copilot counts cached tokens in `inputTokens` already.
 */
export class CopilotUsageMeter {
  private latest: AnyRecord | null = null;
  private context: number | null = null;
  private window: number | undefined;
  private spent = 0;

  /** Whether the event changed the reading. */
  observe(event: CopilotEvent): boolean {
    const { data } = event;
    if (event.type === 'session.usage_record' || event.type === 'assistant.usage') {
      const usage = event.type === 'assistant.usage' ? data : readObjectRecord(data.usage);
      if (!usage) return false;
      this.spent += count(usage.inputTokens) + count(usage.outputTokens);
      // A subagent has a context of its own; only what it spent counts here.
      if (!event.agentId) {
        this.latest = usage;
        this.context = count(usage.inputTokens) + count(usage.outputTokens);
        this.window = count(usage.maxPromptTokens) || this.window;
      }
      return true;
    }
    if (event.agentId) return false;
    // The original gets a row about the fork too, which says "Forked this session into".
    if (event.type === 'session.info' && data.infoType === 'fork' && String(data.message).startsWith('Forked from')) {
      // A fork starts with a copy of the calls the original session paid for.
      this.spent = 0;
      return true;
    }
    if (event.type === 'session.compaction_complete' && data.success === true && count(data.postCompactionTokens)) {
      this.context = count(data.postCompactionTokens);
      return true;
    }
    if (event.type === 'session.usage_info' && count(data.tokenLimit)) this.window = count(data.tokenLimit);
    return false;
  }

  read(): ProviderTokenUsage | null {
    if (!this.latest) return null;
    const input = count(this.latest.inputTokens);
    const output = count(this.latest.outputTokens);
    const cacheReadTokens = count(this.latest.cacheReadTokens);
    const cacheCreationTokens = count(this.latest.cacheWriteTokens);
    return {
      used: this.context ?? input + output, ...(this.window ? { total: this.window } : {}), sessionTokens: this.spent,
      inputTokens: input, outputTokens: output, cacheReadTokens, cacheCreationTokens,
      cacheTokens: cacheReadTokens + cacheCreationTokens, breakdown: { input, output },
    };
  }
}

/** Token use of a session, for the usage route and history pages. */
export function summarizeCopilotUsage(events: CopilotEvent[]): ProviderTokenUsage | null {
  const meter = new CopilotUsageMeter();
  for (const event of events) meter.observe(event);
  return meter.read();
}

/** The usage route reads a session's transcript through this when no history was loaded for it. */
export async function readCopilotTokenUsage(transcriptPath: string): Promise<ProviderTokenUsage> {
  return summarizeCopilotUsage(await readCopilotTranscript(transcriptPath)) ?? {
    used: 0, sessionTokens: 0, contextUsageAvailable: false, inputTokens: 0, outputTokens: 0, breakdown: { input: 0, output: 0 },
  };
}

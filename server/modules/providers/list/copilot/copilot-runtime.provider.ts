import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import path from 'node:path';

import { notifyRunFailed, notifyRunStopped } from '@/modules/notifications/index.js';
import { copilotDirectory, isOwnCopilotRuntime } from '@/modules/providers/list/copilot/copilot-client.service.js';
import { prepareCopilotObservation } from '@/modules/providers/list/copilot/copilot-foreign-turns.service.js';
import { copilotCatalog, copilotContextTier } from '@/modules/providers/list/copilot/copilot-models.provider.js';
import { copilotPrompts } from '@/modules/providers/list/copilot/copilot-permissions.service.js';
import { CopilotProcess, findCopilotProcess, listCopilotProcesses } from '@/modules/providers/list/copilot/copilot-process.service.js';
import type { CopilotSettings } from '@/modules/providers/list/copilot/copilot-process.service.js';
import { copilotSessionHolders } from '@/modules/providers/list/copilot/copilot-settings.service.js';
import { resolveExistingSharedSkillRoots } from '@/modules/providers/shared/skills/shared-skill-roots.js';
import { isAllowedImageSourcePath, normalizeAttachmentDescriptors, resolveImageAbsolutePath } from '@/shared/image-attachments.js';
import {
  AppError, createCompleteMessage, createNormalizedMessage, errorMessage, readObjectRecord, readOptionalString,
} from '@/shared/index.js';
import type { AnyRecord, IProviderRuntime } from '@/shared/index.js';
import type {
  ProviderRuntimeContext, ProviderRuntimeWriter, SideQuestionOutcome, SideQuestionRequest, SideQuestionSink,
} from '@/shared/types.js';

const SLASH_COMMAND = /^\/([\w:.-]+)(?:\s+([\s\S]*))?$/;

const steerUnavailable = (message = 'This turn cannot take messages now. Keep the draft or queue it for the next turn.') => (
  new AppError(message, { code: 'STEER_UNAVAILABLE', statusCode: 409 })
);

/** Codey's permission modes in Copilot's terms, which splits them over a permission mode and an agent mode. */
function permissionSettings(options: AnyRecord): Pick<CopilotSettings, 'permissionMode' | 'agentMode' | 'approveReads' | 'approveEdits'> {
  const mode = readObjectRecord(options.toolsSettings)?.skipPermissions === true && options.permissionMode !== 'plan'
    ? 'bypassPermissions' : options.permissionMode;
  return {
    permissionMode: mode === 'bypassPermissions' ? 'allow-all' : mode === 'auto' ? 'assisted' : 'manual',
    agentMode: mode === 'plan' ? 'plan' : 'interactive',
    approveReads: true,
    approveEdits: mode === 'acceptEdits',
  };
}

async function resolveSettings(options: AnyRecord, context: ProviderRuntimeContext): Promise<CopilotSettings> {
  const catalog = await context.getProviderModels();
  const model = await context.resolveResumeModel(readOptionalString(options.sessionId), readOptionalString(options.model)) || catalog.DEFAULT || undefined;
  // The merged catalog also holds models the user added, with the levels they declared.
  const efforts = catalog.OPTIONS.find((option) => option.value === model)?.effort;
  const requested = readOptionalString(options.effort) ?? readOptionalString(options.reasoningEffort);
  const effort = efforts?.values.some(({ value }) => value === requested) ? requested : efforts?.default;
  return {
    ...(model ? { model } : {}), ...(effort ? { effort } : {}),
    contextTier: copilotContextTier(await copilotCatalog.find(model)),
    ...permissionSettings(options),
  };
}

async function resolveAttachments(options: AnyRecord, cwd: string) {
  const descriptors = normalizeAttachmentDescriptors([...(Array.isArray(options.images) ? options.images : []), ...(Array.isArray(options.files) ? options.files : [])]);
  return Promise.all(descriptors.map(async (descriptor) => {
    const file = await realpath(resolveImageAbsolutePath(cwd, descriptor.path));
    if (!isAllowedImageSourcePath(file, cwd)) {
      throw new AppError('Attachments must be in the workspace or Codey\'s upload store.', { code: 'ATTACHMENT_NOT_ALLOWED', statusCode: 400 });
    }
    return { type: 'file' as const, path: file, displayName: descriptor.name ?? path.basename(file) };
  }));
}

/** Processes of a terminal or an editor that have the conversation open. Two writers would each miss what the other adds. */
async function assertNotOpenElsewhere(nativeId: string): Promise<void> {
  const [holder] = (await copilotSessionHolders(nativeId)).filter((pid) => !isOwnCopilotRuntime(pid));
  if (!holder) return;
  throw new AppError(`This conversation is open in another GitHub Copilot process (PID ${holder}). Close it there and send again, or fork this session to continue here.`, {
    code: 'COPILOT_SESSION_OPEN_ELSEWHERE', statusCode: 409,
  });
}

export function createCopilotRuntime(): IProviderRuntime {
  /** Turns whose process is still being found or started; Stop has nothing else to reach then. */
  const starting = new Map<string, { aborted: boolean }>();

  /** The session's process, ready for a turn with these settings. */
  async function acquire(input: {
    key: string; nativeId: string | null; cwd: string; options: AnyRecord; settings: CopilotSettings;
    writer: ProviderRuntimeWriter; context: ProviderRuntimeContext;
  }): Promise<CopilotProcess> {
    const { key, nativeId, cwd, options, settings, writer, context } = input;
    const resident = findCopilotProcess(key);
    if (nativeId) {
      await assertNotOpenElsewhere(nativeId).catch(async (error) => {
        await resident?.retire();
        throw error;
      });
    }
    if (resident && resident.nativeId === nativeId && resident.cwd === cwd && !(await resident.wasContinuedElsewhere())) {
      await resident.configure(settings);
      return resident;
    }
    await resident?.retire();
    return CopilotProcess.open({
      key, nativeId, cwd, settings, writer,
      skillDirectories: await resolveExistingSharedSkillRoots(cwd),
      ...(nativeId ? {} : { memoryLaunchId: readOptionalString(options.memoryLaunchId) }),
      unattended: options.unattended === true,
      startFollowUpRun: context.startFollowUpRun,
      sideChatOf: context.sideChatOf?.(key) ?? null,
      sessionName: readOptionalString(options.sessionSummary) ?? null,
    });
  }

  async function run(command: string, options: AnyRecord, writer: ProviderRuntimeWriter, context: ProviderRuntimeContext): Promise<void> {
    const key = readOptionalString(options.sessionId) ?? randomUUID();
    const existing = context.resolveProviderSessionId(readOptionalString(options.sessionId));
    const report = { userId: writer.userId ?? null, provider: 'copilot', sessionId: key, sessionName: options.sessionSummary ?? null };
    const start = { aborted: false };
    starting.set(key, start);
    let sessionId = existing ?? key;
    let outcome: { aborted: boolean; failure: string | null; failureShown: boolean; cause?: unknown };
    try {
      const cwd = path.resolve(readOptionalString(options.cwd) ?? readOptionalString(options.projectPath) ?? process.cwd());
      const attachments = await resolveAttachments(options, cwd);
      const settings = await resolveSettings(options, context);
      const [, name, argument = ''] = SLASH_COMMAND.exec(command.trim()) ?? [];
      const isPlan = name === 'plan';
      if (isPlan && !argument.trim()) {
        throw new AppError('Use /plan in the composer to switch modes, or /plan <prompt> to start planning.', { code: 'PLAN_PROMPT_REQUIRED', statusCode: 400 });
      }
      if (name === 'compact' && !existing) {
        throw new AppError('Start a conversation before compacting it with /compact.', { code: 'COMPACT_WITHOUT_SESSION', statusCode: 400 });
      }
      const proc = await acquire({
        key, nativeId: existing, cwd, options, writer, context,
        settings: isPlan ? { ...settings, permissionMode: 'manual', agentMode: 'plan' } : settings,
      });
      sessionId = proc.nativeId;
      writer.setSessionId?.(sessionId);
      if (!existing) writer.send(createNormalizedMessage({ kind: 'session_created', provider: 'copilot', sessionId, newSessionId: sessionId }));
      starting.delete(key);

      let prompt: { prompt: string; displayPrompt?: string } | null = { prompt: isPlan ? argument.trim() : command };
      if (start.aborted) {
        outcome = { aborted: true, failure: null, failureShown: false };
      } else if (name === 'compact') {
        outcome = await proc.compact(writer, argument.trim());
      } else {
        // Text that only looks like a command, such as a path, is sent as it is.
        const invoked = name && !isPlan ? await proc.invokeCommand(writer, name, argument.trim()) : undefined;
        if (invoked !== undefined) prompt = invoked;
        outcome = prompt
          ? await proc.runTurn({ writer, ...prompt, attachments, clientTurnId: readOptionalString(options.clientMessageId) ?? randomUUID() })
          : { aborted: false, failure: null, failureShown: false };
      }
      if (!outcome.aborted) await proc.written();
    } catch (error) {
      outcome = { aborted: start.aborted, failure: errorMessage(error), failureShown: false, cause: error };
    } finally {
      starting.delete(key);
    }

    if (outcome.aborted) {
      // The gateway says so too once Stop has returned, but takes a run that ends before then without a word for a crash.
      writer.send(createCompleteMessage({ provider: 'copilot', sessionId, exitCode: 0, aborted: true }));
      notifyRunStopped({ ...report, stopReason: 'aborted' } as never);
      return;
    }
    if (outcome.failure) {
      if (!outcome.failureShown) {
        writer.send(createNormalizedMessage({
          kind: 'error', provider: 'copilot', sessionId, content: outcome.failure,
          ...(outcome.cause instanceof AppError ? { code: outcome.cause.code } : {}),
        }));
      }
      writer.send(createCompleteMessage({ provider: 'copilot', sessionId, exitCode: 1 }));
      notifyRunFailed({ ...report, error: outcome.failure } as never);
      return;
    }
    writer.send(createCompleteMessage({ provider: 'copilot', sessionId, exitCode: 0 }));
    notifyRunStopped({ ...report, stopReason: 'completed' } as never);
  }

  async function steer(sessionId: string, command: string, options: AnyRecord) {
    // A direct sender waits for its own row back; a queued message is echoed by the gateway.
    const rowId = readOptionalString(options.messageId) ?? null;
    const proc = findCopilotProcess(sessionId);
    if (!proc?.canSteer || SLASH_COMMAND.test(command.trim())) {
      if (rowId) return false;
      throw steerUnavailable(proc?.canSteer ? 'A slash command runs as its own turn. Keep it queued for the next turn.' : undefined);
    }
    const attachments = await resolveAttachments(options, proc.cwd).catch((error) => { throw steerUnavailable(errorMessage(error)); });
    const clientTurnId = rowId ?? readOptionalString(options.clientMessageId) ?? randomUUID();
    await proc.steer(command, attachments, clientTurnId, rowId);
    return rowId ? true : { clientMessageId: clientTurnId };
  }

  /** Opens a conversation no process of ours serves just long enough to ask about it. */
  function askClosedSession(nativeId: string, cwd: string | null, question: string, onChunk: (text: string) => void): Promise<string> {
    return copilotDirectory.use(async (client) => {
      const session = await client.resumeSession(nativeId, {
        clientName: 'codey', suppressResumeEvent: true, ...(cwd ? { workingDirectory: cwd } : {}),
        events: {
          onEvent: (event) => {
            const data = event.type === 'ui.ephemeral_query' ? readObjectRecord(event.data) : null;
            if (data?.phase === 'chunk' && data.chunk) onChunk(String(data.chunk));
          },
        },
      });
      try {
        return (await session.rpc.ui.ephemeralQuery({ question })).answer;
      } finally {
        await session.disconnect().catch(() => {});
      }
    });
  }

  async function askSideQuestion(request: SideQuestionRequest, sink: SideQuestionSink): Promise<SideQuestionOutcome> {
    const { signal } = request;
    let answer = '';
    const onChunk = (text: string) => {
      if (signal.aborted) return;
      answer += text;
      sink.delta(text);
    };
    try {
      const proc = findCopilotProcess(request.appSessionId);
      if (!proc && !request.providerSessionId) throw new Error('Send this session its first message before asking about it.');
      const asked = proc
        ? proc.askAside(request.question, onChunk)
        : askClosedSession(request.providerSessionId!, request.projectPath, request.question, onChunk);
      // Copilot cannot take a question back; one nobody waits for is answered into the void.
      const dismissed = new Promise<never>((_resolve, reject) => {
        const stop = () => reject(new Error('The side question was dismissed.'));
        if (signal.aborted) stop();
        else signal.addEventListener('abort', stop, { once: true });
      });
      return { status: 'done', answer: await Promise.race([asked, dismissed]) };
    } catch (error) {
      return { status: 'error', error: errorMessage(error), answer };
    }
  }

  return {
    run,
    steer,
    askSideQuestion,
    prepareObservation: prepareCopilotObservation,
    canInterrupt: (sessionId) => starting.has(sessionId) || findCopilotProcess(sessionId)?.isBusy === true,
    canSteer: (sessionId) => findCopilotProcess(sessionId)?.canSteer === true,
    async abort(sessionId) {
      const start = starting.get(sessionId);
      if (start) {
        start.aborted = true;
        return true;
      }
      const proc = findCopilotProcess(sessionId);
      if (!proc) return false;
      if (proc.isBusy) {
        await proc.abort();
        return true;
      }
      // Between turns there is only background work to stop, and it ends with the process.
      await proc.retire();
      return false;
    },
    listBackgroundWork: () => listCopilotProcesses().flatMap((proc) => {
      const tasks = proc.tasks();
      const scheduled = proc.scheduled();
      return tasks.length || scheduled.length ? [{ sessionId: proc.key, tasks, ...(scheduled.length ? { scheduled } : {}) }] : [];
    }),
    stopBackgroundTask: async (sessionId, taskId) => await findCopilotProcess(sessionId)?.stopTask(taskId) ?? false,
    permissions: {
      resolve: (requestId, decision) => copilotPrompts.answer(requestId, decision),
      listPending: (sessionId) => copilotPrompts.list(sessionId),
    },
  };
}

/** The provider registry drives GitHub Copilot through this. */
export const copilotRuntime = createCopilotRuntime();

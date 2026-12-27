import { query } from '@anthropic-ai/claude-agent-sdk';

import { resolveClaudeExecutableOption } from '@/modules/providers/list/claude/claude-executable.js';
import { buildClaudeContextLaunch, codeyClaudeGateway, findManagedClaudeModel } from '@/modules/providers/services/codey-claude-gateway.service.js';
import { stripHostSessionLineageEnv } from '@/modules/providers/services/session-lineage.service.js';
import { errorMessage, SIDE_QUESTION_ANSWER_SEPARATOR, stripServerInternalEnv } from '@/shared/utils.js';
import type {
  AnyRecord,
  BackgroundTaskSummary,
  ProviderRuntimeContext,
  SideQuestionOutcome,
  SideQuestionRequest,
  SideQuestionSink,
} from '@/shared/types.js';

/**
 * Asks a question on the side of a Claude session, on a read-only fork of
 * its native process.
 *
 * The streaming machinery below runs that forked query with a read-only tool
 * set, works around the three traps documented inline, and turns the SDK's
 * stream into one `SideQuestionOutcome`.
 */

// The CLI/SDK tools a side question is allowed to use: look, never touch.
const SIDE_QUESTION_TOOLS = ['Read', 'Grep', 'Glob'];

// A short instruction appended to the `claude_code` preset so the fork knows
// it is answering a side question, not continuing the conversation.
const SIDE_QUESTION_SYSTEM_PROMPT_APPEND =
  'This is a side question asked apart from the ongoing conversation, on a read-only '
  + 'copy of it. Do not use any tool that changes anything. Answer briefly, in the '
  + 'language the question was asked in.';

/**
 * The live-tasks note placed above the question in the fork's prompt.
 *
 * Trap 3: the live task list has to be told to the fork in the prompt itself
 * — the system prompt's own note about them got lost to the fork's own
 * notices in 2 of 3 answers measured on 2026-10-26 — and it has to say
 * plainly that any notice of these tasks stopping is an artifact of the fork
 * reporting them as such on resume (trap 1), not a real event.
 */
function buildLiveTasksNote(liveTasks: BackgroundTaskSummary[], now: () => number): string {
  if (liveTasks.length === 0) {
    return 'No background tasks are running; any shown as running has ended.';
  }
  const nowMs = now();
  const lines = liveTasks.map((task) => {
    const label = task.description.trim() || task.taskType;
    const seconds = Math.max(0, Math.round((nowMs - task.startedAt) / 1000));
    return `- ${label} (still running, ${seconds}s)`;
  });
  return [
    'The session has these background tasks still running on its own turn:',
    ...lines,
    'Any notice that one of these has stopped is an artifact of this read-only fork, not real.',
  ].join('\n');
}

function buildForkPromptText(question: string, liveTasks: BackgroundTaskSummary[], now: () => number): string {
  return `${buildLiveTasksNote(liveTasks, now)}\n\n${question}`;
}

type ForkExtraOptions = {
  resume?: string;
  forkSession?: true;
  model?: string;
  pathToClaudeCodeExecutable?: string;
  env: NodeJS.ProcessEnv;
};

/**
 * The model and environment the fork starts with. On a managed node both come
 * from its model gateway, as for the session's own turns: the fork loads no
 * settings that could sign it in, and without the catalog's window Claude Code
 * takes a long session for one that no longer fits.
 */
async function forkLaunch(
  model: string | null,
  gateway: Pick<typeof codeyClaudeGateway, 'isManaged' | 'buildEnvironment' | 'getModels'>,
): Promise<{ model: string | undefined; env: NodeJS.ProcessEnv }> {
  const env = stripServerInternalEnv(stripHostSessionLineageEnv(gateway.buildEnvironment()));
  if (!gateway.isManaged()) return { model: model || undefined, env };
  const { OPTIONS, DEFAULT } = await gateway.getModels();
  const managed = findManagedClaudeModel(OPTIONS, model) ?? findManagedClaudeModel(OPTIONS, DEFAULT);
  if (!managed) return { model: model || undefined, env };
  return managed.contextWindow ? buildClaudeContextLaunch(managed.value, managed.contextWindow, env) : { model: managed.value, env };
}

/**
 * Runs one read-only, forked Claude query to completion and turns its
 * stream into a `SideQuestionOutcome`. Never rejects: every failure, thrown
 * or reported, comes back as an `error` outcome.
 */
async function runSideQuestionQuery(
  request: SideQuestionRequest,
  sink: SideQuestionSink,
  promptText: string,
  extraOptions: ForkExtraOptions,
  createQueryFn: NonNullable<ProviderRuntimeContext['createQuery']>,
): Promise<SideQuestionOutcome> {
  const abortController = new AbortController();
  const onAbort = () => abortController.abort();
  if (request.signal.aborted) {
    abortController.abort();
  } else {
    request.signal.addEventListener('abort', onAbort);
  }

  // Trap 2: a string prompt lets the SDK close stdin the moment the early
  // (or real) result arrives. An async iterable that stays open until we
  // release it keeps the process alive for the real answer.
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const promptStream = (async function* () {
    yield { type: 'user', message: { role: 'user', content: promptText }, parent_tool_use_id: null };
    await held;
  })();

  const options: AnyRecord = {
    ...extraOptions,
    persistSession: false,
    tools: SIDE_QUESTION_TOOLS,
    allowedTools: SIDE_QUESTION_TOOLS,
    permissionMode: 'dontAsk',
    // settingSources: [] only disables settings files. strictMcpConfig is the
    // option that actually ignores project .mcp.json, user settings and
    // plugin MCP config, so the fork cannot start the user's MCP servers
    // (SDK 0.3.165, checked in node_modules/@anthropic-ai/claude-agent-sdk).
    settingSources: [],
    strictMcpConfig: true,
    maxTurns: 4,
    includePartialMessages: true,
    cwd: request.projectPath ?? undefined,
    abortController,
    systemPrompt: { type: 'preset', preset: 'claude_code', append: SIDE_QUESTION_SYSTEM_PROMPT_APPEND },
  };

  const finish = (outcome: SideQuestionOutcome): SideQuestionOutcome => {
    request.signal.removeEventListener('abort', onAbort);
    release();
    return outcome;
  };

  let answer = '';
  let hasText = false;
  // Trap 1: a resumed fork reports the session's background tasks as
  // stopped and closes that with an empty `result` before any real turn
  // runs. Nothing before the first top-level `assistant` message counts.
  let sawTopLevelAssistant = false;
  let forkId = request.providerSessionId;

  let queryInstance: AsyncIterable<AnyRecord>;
  try {
    queryInstance = createQueryFn({ prompt: promptStream, options }) as AsyncIterable<AnyRecord>;
  } catch (error) {
    return finish({ status: 'error', error: errorMessage(error), answer });
  }

  try {
    for await (const message of queryInstance) {
      if (typeof message.session_id === 'string' && message.session_id && message.session_id !== forkId) {
        forkId = message.session_id;
        sink.forked?.(message.session_id);
      }

      if (message.type === 'stream_event' && !message.parent_tool_use_id) {
        const delta = message.event;
        if (delta?.type === 'content_block_delta' && delta.delta?.type === 'text_delta') {
          const text = String(delta.delta.text ?? '');
          if (text.length > 0) {
            sink.delta(text);
            answer += text;
            hasText = true;
          }
        }
        continue;
      }

      if (message.type === 'assistant' && !message.parent_tool_use_id) {
        sawTopLevelAssistant = true;
        const content = message.message?.content;
        const hasToolUse = Array.isArray(content)
          && content.some((block: AnyRecord) => block?.type === 'tool_use');
        // The seam is not text: it only separates text already delivered,
        // never opens the answer.
        if (hasToolUse && hasText) {
          sink.delta(SIDE_QUESTION_ANSWER_SEPARATOR);
          answer += SIDE_QUESTION_ANSWER_SEPARATOR;
        }
        continue;
      }

      if (message.type === 'result') {
        if (!sawTopLevelAssistant) {
          continue;
        }
        const subtype = message.subtype;
        const resultText = typeof message.result === 'string' ? message.result : '';
        // Claude Code answers a request it could not make, such as one without a sign-in, in its own words.
        if (subtype === 'success' && message.is_error === true) {
          return finish({ status: 'error', error: resultText || 'Claude could not answer.', answer: '' });
        }
        if (subtype === 'success') {
          if (hasText) {
            return finish({ status: 'done', answer });
          }
          if (resultText.length > 0) {
            sink.delta(resultText);
            return finish({ status: 'done', answer: resultText });
          }
          return finish({ status: 'error', error: 'Claude returned no answer.', answer: '' });
        }
        if (subtype === 'error_max_turns') {
          // The turn cap cut it short; what it said so far is the answer.
          if (hasText) {
            return finish({ status: 'done', answer });
          }
          return finish({ status: 'error', error: 'Claude reached its turn limit before answering.', answer: '' });
        }
        return finish({ status: 'error', error: `Claude ended the side question (${subtype}).`, answer });
      }
    }
    return finish({ status: 'error', error: 'The side question ended with no answer.', answer });
  } catch (error) {
    return finish({ status: 'error', error: errorMessage(error), answer });
  }
}

/**
 * Answers a side question on a read-only fork of the session's native
 * Claude process (`resume` + `forkSession: true`). See the module doc for
 * the shared streaming rules and the three traps this works around.
 */
export async function askClaudeSideQuestion(
  request: SideQuestionRequest,
  sink: SideQuestionSink,
  deps: {
    createQuery?: ProviderRuntimeContext['createQuery'];
    liveTasks: BackgroundTaskSummary[];
    now?: () => number;
    gateway?: Parameters<typeof forkLaunch>[1];
  },
): Promise<SideQuestionOutcome> {
  const createQueryFn = deps.createQuery
    ?? (query as unknown as NonNullable<ProviderRuntimeContext['createQuery']>);
  const now = deps.now ?? Date.now;
  const promptText = buildForkPromptText(request.question, deps.liveTasks, now);
  const gateway = deps.gateway ?? codeyClaudeGateway;
  let launch: Awaited<ReturnType<typeof forkLaunch>>;
  try {
    launch = await forkLaunch(request.model, gateway);
  } catch (error) {
    return { status: 'error', error: errorMessage(error), answer: '' };
  }

  return runSideQuestionQuery(request, sink, promptText, {
    resume: request.providerSessionId ?? undefined,
    forkSession: true,
    // Keeps the fork on the session's prompt cache; left unset lets the SDK
    // pick its own default instead of sending another provider's model id.
    model: launch.model,
    // The session's own CLI: a managed node has no `claude` on its PATH.
    pathToClaudeCodeExecutable: resolveClaudeExecutableOption(gateway),
    env: launch.env,
  }, createQueryFn);
}

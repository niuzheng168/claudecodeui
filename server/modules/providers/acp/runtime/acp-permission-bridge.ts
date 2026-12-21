import { randomUUID } from 'node:crypto';

import {
  createNotificationEvent,
  notifyUserIfEnabled,
} from '@/modules/notifications/index.js';
import {
  createNormalizedMessage,
  readObjectRecord,
} from '@/shared/utils.js';
import type {
  AnyRecord,
  LLMProvider,
  ProviderPermissionDecision,
  ProviderRuntimePermissionGateway,
  ProviderRuntimeWriter,
} from '@/shared/types.js';

import type {
  AcpDialect,
  AcpQuestionItem,
} from '../dialects/acp-dialect.js';

import { normalizeAcpToolName } from './acp-message-normalizer.js';

const notificationEvent = createNotificationEvent as (event: AnyRecord) => unknown;

const MAX_REMEMBERED_SESSIONS = 500;
const DEFAULT_APPROVAL_TIMEOUT_MS = 55_000;
const DEFAULT_QUESTION_TIMEOUT_MS = 30 * 60_000;

export type AcpPermissionOption = {
  optionId: string;
  name?: string;
  kind?: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | string;
};

export type AcpPermissionRequestContext = {
  appSessionId: string;
  providerSessionId: string | null;
  permissionMode: string;
  writer: ProviderRuntimeWriter;
  signal: AbortSignal;
};

type PendingApproval = {
  requestId: string;
  appSessionId: string;
  toolName: string;
  input: unknown;
  context: AnyRecord;
  receivedAt: string;
  timer: ReturnType<typeof setTimeout> | undefined;
  cleanupAbort: () => void;
  resolveDecision: (decision: ProviderPermissionDecision) => void;
  cancel: (reason: string) => void;
};

type RememberedRule = {
  toolKind: string;
  pattern: string;
};

export type AcpPermissionBridgeOptions = {
  approvalTimeoutMs?: number;
  questionTimeoutMs?: number;
  notifyOnActionRequired?: boolean;
};

function readTimeoutFromEnv(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/**
 * Bridges ACP `session/request_permission`, `elicitation/create`, and dialect
 * custom interactive requests (`cursor/ask_question`, etc.) to Codey's
 * `ProviderRuntimePermissionGateway` (`chat.permission-response`).
 */
export class AcpPermissionBridge implements ProviderRuntimePermissionGateway {
  private readonly dialect: AcpDialect;
  private readonly provider: LLMProvider;
  private readonly approvalTimeoutMs: number;
  private readonly questionTimeoutMs: number;
  private readonly notifyOnActionRequired: boolean;

  private readonly pending = new Map<string, PendingApproval>();
  private readonly rememberedBySession = new Map<string, RememberedRule[]>();

  constructor(dialect: AcpDialect, options: AcpPermissionBridgeOptions = {}) {
    this.dialect = dialect;
    this.provider = dialect.id;
    this.approvalTimeoutMs = options.approvalTimeoutMs
      ?? readTimeoutFromEnv('ACP_TOOL_APPROVAL_TIMEOUT_MS', DEFAULT_APPROVAL_TIMEOUT_MS);
    this.questionTimeoutMs = options.questionTimeoutMs
      ?? readTimeoutFromEnv('ACP_QUESTION_TIMEOUT_MS', DEFAULT_QUESTION_TIMEOUT_MS);
    this.notifyOnActionRequired = options.notifyOnActionRequired !== false;
  }

  /**
   * Resolves one pending approval or question prompt. Idempotent: late replies
   * after timeout, abort, or disconnect are safe no-ops.
   */
  resolve(requestId: string, decision: ProviderPermissionDecision): void {
    const entry = this.pending.get(requestId);
    if (!entry) {
      return;
    }
    entry.resolveDecision(decision);
  }

  /** Returns active pending prompts for `sessionId` (used for WebSocket reconnect recovery). */
  listPending(sessionId: string): unknown[] {
    const result: unknown[] = [];
    for (const entry of this.pending.values()) {
      if (entry.appSessionId === sessionId) {
        result.push({
          requestId: entry.requestId,
          sessionId: entry.appSessionId,
          toolName: entry.toolName,
          input: entry.input,
          context: entry.context,
          receivedAt: entry.receivedAt,
        });
      }
    }
    return result;
  }

  /** Cancels all pending approvals/questions belonging to one app session. */
  cancelForSession(appSessionId: string, reason: string): void {
    for (const entry of [...this.pending.values()]) {
      if (entry.appSessionId === appSessionId) {
        entry.cancel(reason);
      }
    }
  }

  /**
   * Attempts to handle an incoming ACP RPC request as a permission, question,
   * elicitation, or dialect custom request. Returns `{ handled: false }` when
   * the method is not an interaction request (e.g. `fs/*` / `terminal/*`).
   */
  async handleIncomingRequest(
    method: string,
    params: unknown,
    ctx: AcpPermissionRequestContext,
  ): Promise<{ handled: true; result: unknown } | { handled: false }> {
    // 1. Dialect custom hook runs FIRST so question requests disguised as
    //    `session/request_permission` (e.g. Cursor `__ask_question_skip__`) are
    //    NEVER auto-approved by `bypassPermissions`.
    const customAction = this.dialect.handleCustomRequest?.(method, params);
    if (customAction) {
      switch (customAction.kind) {
        case 'reply':
          return { handled: true, result: customAction.reply };
        case 'assistant_message_and_reply':
          ctx.writer.send(
            createNormalizedMessage({
              kind: 'text',
              provider: this.provider,
              sessionId: ctx.appSessionId,
              role: 'assistant',
              content: customAction.text,
            }),
          );
          return { handled: true, result: customAction.reply };
        case 'status_and_reply':
          ctx.writer.send(
            createNormalizedMessage({
              kind: 'status',
              provider: this.provider,
              sessionId: ctx.appSessionId,
              status: customAction.status,
              content: customAction.status,
            }),
          );
          return { handled: true, result: customAction.reply };
        case 'ask_user_question': {
          const result = await this.promptUserQuestions(
            customAction.questions,
            customAction.mapAnswer,
            ctx,
          );
          return { handled: true, result };
        }
      }
    }

    // 2. Standard ACP `elicitation/create` form/question request (never auto-approved).
    if (method === 'elicitation/create') {
      const result = await this.handleElicitationCreate(params, ctx);
      return { handled: true, result };
    }

    // 3. Standard ACP `session/request_permission`.
    if (method === 'session/request_permission') {
      const result = await this.handlePermissionRequest(params, ctx);
      return { handled: true, result };
    }

    return { handled: false };
  }

  private async handlePermissionRequest(
    params: unknown,
    ctx: AcpPermissionRequestContext,
  ): Promise<{ outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } }> {
    const record = readObjectRecord(params) ?? {};
    const options = parsePermissionOptions(record.options);
    const toolCall = readObjectRecord(record.toolCall) ?? {};
    const toolKind = typeof toolCall.kind === 'string' ? toolCall.kind.toLowerCase() : '';
    const toolName = normalizeAcpToolName(
      typeof toolCall.title === 'string' ? toolCall.title : undefined,
      toolKind || undefined,
    );
    const pattern = extractApprovalPattern(toolCall);

    // Auto-approval checks: bypassPermissions, acceptEdits (edit tools only), or remembered rule.
    if (ctx.permissionMode === 'bypassPermissions') {
      const picked = pickOption(options, ['allow_once', 'allow_always']);
      return toSelectedOrCancelled(picked, options);
    }

    if (
      ctx.permissionMode === 'acceptEdits'
      && (toolKind === 'edit' || toolName === 'Edit' || toolName === 'Write' || toolName === 'MultiEdit')
    ) {
      const picked = pickOption(options, ['allow_once', 'allow_always']);
      return toSelectedOrCancelled(picked, options);
    }

    if (this.isRemembered(ctx.appSessionId, toolKind || toolName.toLowerCase(), pattern)) {
      const picked = pickOption(options, ['allow_always', 'allow_once']);
      return toSelectedOrCancelled(picked, options);
    }

    // Interactive human approval.
    const toolInput = toolCall.rawInput !== undefined
      ? toolCall.rawInput
      : {
        ...(typeof toolCall.title === 'string' ? { title: toolCall.title } : {}),
        ...(Array.isArray(toolCall.locations) ? { locations: toolCall.locations } : {}),
      };

    const decision = await this.waitForUserDecision({
      appSessionId: ctx.appSessionId,
      toolName,
      input: toolInput,
      context: {
        provider: this.provider,
        toolKind: toolKind || undefined,
        pattern,
        options: options.map((o) => ({ optionId: o.optionId, name: o.name, kind: o.kind })),
        canRemember: options.some((o) => o.kind === 'allow_always'),
      },
      timeoutMs: this.approvalTimeoutMs,
      writer: ctx.writer,
      signal: ctx.signal,
    });

    if (!decision) {
      return { outcome: { outcome: 'cancelled' } };
    }

    if (decision.allow) {
      if (decision.rememberEntry) {
        this.remember(ctx.appSessionId, toolKind || toolName.toLowerCase(), pattern);
        const picked = pickOption(options, ['allow_always', 'allow_once']);
        return toSelectedOrCancelled(picked, options);
      }
      const picked = pickOption(options, ['allow_once', 'allow_always']);
      return toSelectedOrCancelled(picked, options);
    }

    const rejected = pickOption(options, ['reject_once', 'reject_always']);
    return toSelectedOrCancelled(rejected, options);
  }

  private async handleElicitationCreate(
    params: unknown,
    ctx: AcpPermissionRequestContext,
  ): Promise<Record<string, unknown>> {
    const record = readObjectRecord(params) ?? {};
    const message = typeof record.message === 'string' ? record.message : 'Agent requested additional input';
    const schema = readObjectRecord(record.requestedSchema);
    const properties = readObjectRecord(schema?.properties);

    const questions: AcpQuestionItem[] = [];
    if (properties && Object.keys(properties).length > 0) {
      for (const [fieldName, fieldSpec] of Object.entries(properties)) {
        const spec = readObjectRecord(fieldSpec) ?? {};
        const enumValues = Array.isArray(spec.enum)
          ? spec.enum.filter((v): v is string => typeof v === 'string')
          : [];
        questions.push({
          questionId: fieldName,
          header: typeof spec.title === 'string' ? spec.title : fieldName,
          question: typeof spec.description === 'string' ? spec.description : `${message} (${fieldName})`,
          options: enumValues.map((value) => ({ label: value, value })),
          multiSelect: false,
          custom: enumValues.length === 0,
        });
      }
    } else {
      questions.push({
        questionId: 'response',
        header: 'Input',
        question: message,
        options: [],
        multiSelect: false,
        custom: true,
      });
    }

    return (await this.promptUserQuestions(
      questions,
      (decision) => {
        if (!decision.allow) {
          return { action: 'decline' };
        }
        const answers = extractQuestionAnswerMap(decision.updatedInput, questions);
        return { action: 'accept', content: answers };
      },
      ctx,
    )) as Record<string, unknown>;
  }

  private async promptUserQuestions(
    questions: AcpQuestionItem[],
    mapAnswer: (decision: ProviderPermissionDecision) => unknown,
    ctx: AcpPermissionRequestContext,
  ): Promise<unknown> {
    const decision = await this.waitForUserDecision({
      appSessionId: ctx.appSessionId,
      toolName: 'AskUserQuestion',
      input: {
        questions: questions.map((q) => ({
          question: q.question,
          ...(q.header ? { header: q.header } : {}),
          options: q.options.map((o) => ({
            label: o.label,
            ...(o.description ? { description: o.description } : {}),
          })),
          multiSelect: q.multiSelect === true,
          ...(q.custom === false ? { custom: false } : {}),
        })),
      },
      context: {
        provider: this.provider,
        isQuestion: true,
      },
      timeoutMs: this.questionTimeoutMs,
      writer: ctx.writer,
      signal: ctx.signal,
    });

    if (!decision) {
      return { outcome: { outcome: 'cancelled' } };
    }
    return mapAnswer(decision);
  }

  private waitForUserDecision(input: {
    appSessionId: string;
    toolName: string;
    input: unknown;
    context: AnyRecord;
    timeoutMs: number;
    writer: ProviderRuntimeWriter;
    signal: AbortSignal;
  }): Promise<ProviderPermissionDecision | null> {
    if (input.signal.aborted) {
      return Promise.resolve(null);
    }

    const requestId = `acp_perm_${randomUUID()}`;
    const receivedAt = new Date().toISOString();

    return new Promise<ProviderPermissionDecision | null>((resolve) => {
      let settled = false;

      const finish = (decision: ProviderPermissionDecision | null, cancelReason?: string) => {
        if (settled) {
          return;
        }
        settled = true;
        this.pending.delete(requestId);
        if (entry.timer !== undefined) {
          clearTimeout(entry.timer);
          entry.timer = undefined;
        }
        entry.cleanupAbort();

        if (decision) {
          input.writer.send(
            createNormalizedMessage({
              kind: 'permission_resolved',
              provider: this.provider,
              sessionId: input.appSessionId,
              requestId,
              toolName: input.toolName,
            }),
          );
          resolve(decision);
        } else {
          input.writer.send(
            createNormalizedMessage({
              kind: 'permission_cancelled',
              provider: this.provider,
              sessionId: input.appSessionId,
              requestId,
              toolName: input.toolName,
              reason: cancelReason ?? 'cancelled',
            }),
          );
          resolve(null);
        }
      };

      const onAbort = () => {
        finish(null, 'aborted');
      };

      const entry: PendingApproval = {
        requestId,
        appSessionId: input.appSessionId,
        toolName: input.toolName,
        input: input.input,
        context: input.context,
        receivedAt,
        timer: undefined,
        cleanupAbort: () => {
          input.signal.removeEventListener('abort', onAbort);
        },
        resolveDecision: (decision) => finish(decision),
        cancel: (reason) => finish(null, reason),
      };

      input.signal.addEventListener('abort', onAbort, { once: true });

      if (input.timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          finish(null, 'timeout');
        }, input.timeoutMs);
        entry.timer.unref?.();
      }

      this.pending.set(requestId, entry);

      input.writer.send(
        createNormalizedMessage({
          kind: 'permission_request',
          provider: this.provider,
          sessionId: input.appSessionId,
          requestId,
          toolName: input.toolName,
          input: input.input,
          context: input.context,
        }),
      );

      if (this.notifyOnActionRequired) {
        try {
          void notifyUserIfEnabled({
            userId: input.writer.userId ?? null,
            event: notificationEvent({
              event: 'action_required',
              provider: this.provider,
              sessionId: input.appSessionId,
              title: input.toolName === 'AskUserQuestion'
                ? `${this.dialect.displayName} is asking a question`
                : `${this.dialect.displayName} needs permission (${input.toolName})`,
              dedupeKey: requestId,
            }),
          });
        } catch {
          // Notifications are best-effort and must never fail approval handling.
        }
      }
    });
  }

  private isRemembered(appSessionId: string, toolKind: string, pattern: string): boolean {
    const rules = this.rememberedBySession.get(appSessionId);
    if (!rules || rules.length === 0) {
      return false;
    }
    return rules.some((rule) => rule.toolKind === toolKind && (rule.pattern === '*' || rule.pattern === pattern));
  }

  private remember(appSessionId: string, toolKind: string, pattern: string): void {
    const rules = this.rememberedBySession.get(appSessionId) ?? [];
    if (!rules.some((rule) => rule.toolKind === toolKind && rule.pattern === pattern)) {
      rules.push({ toolKind, pattern });
    }
    // Move session to newest position for LRU eviction.
    this.rememberedBySession.delete(appSessionId);
    this.rememberedBySession.set(appSessionId, rules);
    while (this.rememberedBySession.size > MAX_REMEMBERED_SESSIONS) {
      const oldest = this.rememberedBySession.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.rememberedBySession.delete(oldest);
    }
  }
}

function parsePermissionOptions(raw: unknown): AcpPermissionOption[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const result: AcpPermissionOption[] = [];
  for (const item of raw) {
    const rec = readObjectRecord(item);
    if (rec && typeof rec.optionId === 'string' && rec.optionId.length > 0) {
      result.push({
        optionId: rec.optionId,
        name: typeof rec.name === 'string' ? rec.name : undefined,
        kind: typeof rec.kind === 'string' ? rec.kind : undefined,
      });
    }
  }
  return result;
}

function pickOption(
  options: readonly AcpPermissionOption[],
  preferredKinds: readonly string[],
): AcpPermissionOption | undefined {
  for (const kind of preferredKinds) {
    const found = options.find((opt) => opt.kind === kind);
    if (found) {
      return found;
    }
  }
  return undefined;
}

/**
 * Validates that the selected `optionId` actually belongs to the request's
 * advertised `options` array before sending it back to the agent.
 */
function toSelectedOrCancelled(
  selected: AcpPermissionOption | undefined,
  options: readonly AcpPermissionOption[],
): { outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } } {
  if (selected && options.some((opt) => opt.optionId === selected.optionId)) {
    return { outcome: { outcome: 'selected', optionId: selected.optionId } };
  }
  return { outcome: { outcome: 'cancelled' } };
}

function extractApprovalPattern(toolCall: Record<string, unknown>): string {
  const rawInput = readObjectRecord(toolCall.rawInput);
  if (typeof rawInput?.command === 'string' && rawInput.command.trim()) {
    return rawInput.command.trim().split(/\s+/)[0];
  }
  if (typeof rawInput?.path === 'string' && rawInput.path.trim()) {
    return rawInput.path.trim();
  }
  if (typeof rawInput?.file_path === 'string' && rawInput.file_path.trim()) {
    return rawInput.file_path.trim();
  }
  if (Array.isArray(toolCall.locations) && toolCall.locations.length > 0) {
    const first = readObjectRecord(toolCall.locations[0]);
    if (typeof first?.path === 'string' && first.path.trim()) {
      return first.path.trim();
    }
  }
  if (typeof toolCall.title === 'string' && toolCall.title.trim()) {
    return toolCall.title.trim();
  }
  return '*';
}

function extractQuestionAnswerMap(
  updatedInput: unknown,
  questions: readonly AcpQuestionItem[],
): Record<string, string> {
  const answersObj = readObjectRecord(readObjectRecord(updatedInput)?.answers);
  const rawAnswersArr = Array.isArray(readObjectRecord(updatedInput)?.answers)
    ? (readObjectRecord(updatedInput)?.answers as unknown[])
    : null;
  const output: Record<string, string> = {};

  questions.forEach((question, index) => {
    const key = question.questionId || question.question;
    let raw: unknown;
    if (rawAnswersArr) {
      raw = rawAnswersArr[index];
    } else if (answersObj) {
      raw = answersObj[question.question] ?? answersObj[key];
    }
    if (Array.isArray(raw)) {
      output[key] = raw.filter((v): v is string => typeof v === 'string').join(', ');
    } else if (typeof raw === 'string') {
      output[key] = raw;
    }
  });
  return output;
}

import { codeyInboundMessagesDb, sessionsDb } from '@/modules/database/index.js';
import { projectHomeService, readHome } from '@/modules/project-home/index.js';
import type { TaskInput } from '@/modules/project-home/index.js';
import {
  continueSession,
  PROVIDER_ID,
  startSession,
} from '@/modules/session-messages/index.js';
import type {
  SessionStartInput,
  SessionStartResult,
  SessionTurnInput,
} from '@/modules/session-messages/index.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';
import type { ProviderRuntimeGateway } from '@/modules/websocket/index.js';
import { AppError } from '@/shared/index.js';

export const AUTOMATION_EXECUTION_MODES = ['reuse_session', 'new_worktree', 'new_task_folder'] as const;
export type AutomationExecutionMode = typeof AUTOMATION_EXECUTION_MODES[number];

export type AutomationExecuteRequest = {
  /** Idempotency key (e.g. `arun-<16hex>`). */
  startId: string;
  mode: AutomationExecutionMode;
  /** Target directory path (required for `new_worktree`; optional fallback for `reuse_session`/`new_task_folder`). */
  path?: string | null;
  /** Project Home relative folder (resolved via `projectHomeService.resolve`). */
  home?: string | null;
  /** Existing CloudCLI session ID to continue in `reuse_session` mode. */
  reuseSessionId?: string | null;
  /** Branch name to create in `new_worktree` mode. */
  branch?: string | null;
  /** Task folder specification (`codey-auto-<n>`) in `new_task_folder` mode. */
  task?: TaskInput | null;
  /** Codey workbench project ID (`p-<16hex>`) for project memory brief attachment. */
  workbenchProjectId?: string | null;
  /** Provider ID matching `/^[a-z][a-z0-9_-]{1,31}$/` with an available runtime. */
  provider: string;
  model?: string | null;
  effort?: string | null;
  permissionMode?: string | null;
  /** Rendered prompt text (<= 64 KB). */
  text: string;
};

export type AutomationExecuteResponse = {
  sessionId: string;
  reusedSession: boolean;
  provider: string;
  path: string;
  branch: string | null;
  worktreePath: string | null;
  taskFolderPath: string | null;
  model: string | null;
  effort: string | null;
};

type SessionLookupRow = {
  session_id: string;
  provider: string;
  project_path: string | null;
  isArchived?: number;
  is_ephemeral?: number;
};

type InboundClaimStore = Pick<typeof codeyInboundMessagesDb, 'claim' | 'complete' | 'release'>;

export type AutomationExecutorDependencies = {
  inboundDb?: InboundClaimStore;
  getSessionById?: (sessionId: string) => SessionLookupRow | null | undefined;
  isSessionBusy?: (sessionId: string, runtime: ProviderRuntimeGateway) => boolean;
  resolveHome?: (segments: string[]) => Promise<string>;
  startSession?: (
    input: SessionStartInput,
    context: { userId: number; runtime: ProviderRuntimeGateway },
  ) => Promise<SessionStartResult>;
  continueSession?: (
    input: SessionTurnInput,
    context: { userId: number; runtime: ProviderRuntimeGateway },
  ) => Promise<{ sessionId: string; provider: string; model: string | null; effort: string | null }>;
};

function invalidExecute(message: string): AppError {
  return new AppError(message, { code: 'AUTOMATION_EXECUTE_INVALID', statusCode: 400 });
}

function defaultIsSessionBusy(sessionId: string, runtime: ProviderRuntimeGateway): boolean {
  return chatRunRegistry.isProcessing(sessionId) || runtime.hasBackgroundWork?.(sessionId) === true;
}

async function resolveTargetPath(
  input: Pick<AutomationExecuteRequest, 'path' | 'home'>,
  resolveHome: (segments: string[]) => Promise<string>,
  modeLabel: string,
): Promise<string> {
  if (typeof input.path === 'string' && input.path.trim()) {
    return input.path.trim();
  }
  if (typeof input.home === 'string' && input.home.trim()) {
    return resolveHome(readHome(input.home));
  }
  throw invalidExecute(`path or home is required for ${modeLabel}.`);
}

/**
 * Executes one automation run on this node with `startId` idempotency across
 * all three execution modes (`reuse_session`, `new_worktree`, `new_task_folder`).
 */
export async function executeAutomationRun(
  input: AutomationExecuteRequest,
  context: { userId: number; runtime: ProviderRuntimeGateway },
  deps: AutomationExecutorDependencies = {},
): Promise<AutomationExecuteResponse> {
  if (!PROVIDER_ID.test(input.provider)) {
    throw invalidExecute('provider is invalid.');
  }
  if (!context.runtime.hasRuntime(input.provider)) {
    throw new AppError(`This machine cannot run ${input.provider} sessions.`, {
      code: 'AUTOMATION_PROVIDER_UNAVAILABLE',
      statusCode: 409,
    });
  }

  const inboundDb = deps.inboundDb ?? codeyInboundMessagesDb;
  const getSessionById = deps.getSessionById ?? ((id) => sessionsDb.getSessionById(id));
  const isSessionBusy = deps.isSessionBusy ?? defaultIsSessionBusy;
  const resolveHome = deps.resolveHome ?? ((segments) => projectHomeService.resolve(segments));
  const start = deps.startSession ?? ((startInput, ctx) => startSession(startInput, ctx));
  const cont = deps.continueSession ?? ((turnInput, ctx) => continueSession(turnInput, ctx));

  const claimKey = `auto:${input.startId}`;
  const claim = inboundDb.claim(claimKey, 'automation-execute');
  if (claim.state === 'done') {
    return claim.result as AutomationExecuteResponse;
  }
  if (claim.state !== 'new') {
    throw new AppError(
      claim.state === 'in_progress'
        ? 'This automation run is already being started.'
        : 'This machine stopped while starting this automation run; it may or may not exist.',
      {
        code: claim.state === 'in_progress' ? 'AUTOMATION_EXECUTE_IN_PROGRESS' : 'AUTOMATION_EXECUTE_UNCONFIRMED',
        statusCode: 409,
      },
    );
  }

  let result: AutomationExecuteResponse;
  try {
    if (input.mode === 'reuse_session') {
      result = await executeReuseSession(input, context, { getSessionById, isSessionBusy, resolveHome, start, cont });
    } else if (input.mode === 'new_worktree') {
      result = await executeNewWorktree(input, context, { start });
    } else if (input.mode === 'new_task_folder') {
      result = await executeNewTaskFolder(input, context, { resolveHome, start });
    } else {
      throw invalidExecute('mode must be reuse_session, new_worktree, or new_task_folder.');
    }
  } catch (error) {
    inboundDb.release(claimKey);
    throw error;
  }

  inboundDb.complete(claimKey, result);
  return result;
}

async function executeReuseSession(
  input: AutomationExecuteRequest,
  context: { userId: number; runtime: ProviderRuntimeGateway },
  deps: {
    getSessionById: (sessionId: string) => SessionLookupRow | null | undefined;
    isSessionBusy: (sessionId: string, runtime: ProviderRuntimeGateway) => boolean;
    resolveHome: (segments: string[]) => Promise<string>;
    start: (input: SessionStartInput, ctx: { userId: number; runtime: ProviderRuntimeGateway }) => Promise<SessionStartResult>;
    cont: (input: SessionTurnInput, ctx: { userId: number; runtime: ProviderRuntimeGateway }) => Promise<{ sessionId: string; provider: string; model: string | null; effort: string | null }>;
  },
): Promise<AutomationExecuteResponse> {
  const reuseId = typeof input.reuseSessionId === 'string' && input.reuseSessionId.trim()
    ? input.reuseSessionId.trim()
    : null;

  if (reuseId) {
    const existing = deps.getSessionById(reuseId);
    const reusable = Boolean(
      existing
      && !existing.isArchived
      && !existing.is_ephemeral
      && existing.provider === input.provider,
    );
    if (reusable && existing) {
      if (deps.isSessionBusy(reuseId, context.runtime)) {
        throw new AppError('The automation session is busy; refusing to interrupt an active turn.', {
          code: 'AUTOMATION_SESSION_BUSY',
          statusCode: 409,
        });
      }
      try {
        const turn = await deps.cont(
          {
            sessionId: reuseId,
            text: input.text,
            model: input.model ?? null,
            effort: input.effort ?? null,
            permissionMode: input.permissionMode ?? null,
          },
          context,
        );
        return {
          sessionId: turn.sessionId,
          reusedSession: true,
          provider: turn.provider,
          path: existing.project_path ?? input.path ?? '',
          branch: null,
          worktreePath: null,
          taskFolderPath: null,
          model: turn.model,
          effort: turn.effort,
        };
      } catch (error) {
        if (error instanceof AppError && error.code === 'SESSION_TURN_BUSY') {
          throw new AppError('The automation session is busy; refusing to interrupt an active turn.', {
            code: 'AUTOMATION_SESSION_BUSY',
            statusCode: 409,
          });
        }
        throw error;
      }
    }
  }

  // First run, deleted/archived session, or changed provider: create a fresh rolling session.
  const targetPath = await resolveTargetPath(input, deps.resolveHome, 'reuse_session');
  const started = await deps.start(
    {
      path: targetPath,
      provider: input.provider,
      text: input.text,
      branch: null,
      task: null,
      workbenchProjectId: input.workbenchProjectId ?? null,
      model: input.model ?? null,
      effort: input.effort ?? null,
      permissionMode: input.permissionMode ?? null,
    },
    context,
  );
  return {
    sessionId: started.sessionId,
    reusedSession: false,
    provider: started.provider,
    path: started.path,
    branch: started.branch,
    worktreePath: null,
    taskFolderPath: null,
    model: started.model,
    effort: started.effort,
  };
}

async function executeNewWorktree(
  input: AutomationExecuteRequest,
  context: { userId: number; runtime: ProviderRuntimeGateway },
  deps: {
    start: (input: SessionStartInput, ctx: { userId: number; runtime: ProviderRuntimeGateway }) => Promise<SessionStartResult>;
  },
): Promise<AutomationExecuteResponse> {
  if (typeof input.path !== 'string' || !input.path.trim()) {
    throw invalidExecute('path is required for new_worktree.');
  }
  if (typeof input.branch !== 'string' || !input.branch.trim()) {
    throw invalidExecute('branch is required for new_worktree.');
  }
  const started = await deps.start(
    {
      path: input.path.trim(),
      provider: input.provider,
      text: input.text,
      branch: input.branch.trim(),
      task: null,
      workbenchProjectId: input.workbenchProjectId ?? null,
      model: input.model ?? null,
      effort: input.effort ?? null,
      permissionMode: input.permissionMode ?? null,
    },
    context,
  );
  return {
    sessionId: started.sessionId,
    reusedSession: false,
    provider: started.provider,
    path: started.path,
    branch: started.branch,
    worktreePath: started.path,
    taskFolderPath: null,
    model: started.model,
    effort: started.effort,
  };
}

async function executeNewTaskFolder(
  input: AutomationExecuteRequest,
  context: { userId: number; runtime: ProviderRuntimeGateway },
  deps: {
    resolveHome: (segments: string[]) => Promise<string>;
    start: (input: SessionStartInput, ctx: { userId: number; runtime: ProviderRuntimeGateway }) => Promise<SessionStartResult>;
  },
): Promise<AutomationExecuteResponse> {
  if (!input.task) {
    throw invalidExecute('task is required for new_task_folder.');
  }
  const homePath = await resolveTargetPath(input, deps.resolveHome, 'new_task_folder');
  const started = await deps.start(
    {
      path: homePath,
      provider: input.provider,
      text: input.text,
      branch: null,
      task: input.task,
      workbenchProjectId: input.workbenchProjectId ?? null,
      model: input.model ?? null,
      effort: input.effort ?? null,
      permissionMode: input.permissionMode ?? null,
    },
    context,
  );
  return {
    sessionId: started.sessionId,
    reusedSession: false,
    provider: started.provider,
    path: started.path,
    branch: started.branch,
    worktreePath: null,
    taskFolderPath: started.path,
    model: started.model,
    effort: started.effort,
  };
}

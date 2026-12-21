import express from 'express';
import type { Request, Response } from 'express';

import { readTaskInput } from '@/modules/project-home/index.js';
import type { TaskInput } from '@/modules/project-home/index.js';
import { PROVIDER_ID } from '@/modules/session-messages/index.js';
import type { ProviderRuntimeGateway } from '@/modules/websocket/index.js';
import { AppError, asyncHandler, createApiSuccessResponse } from '@/shared/index.js';

import {
  AUTOMATION_EXECUTION_MODES,
  executeAutomationRun,
} from './services/automation-executor.service.js';
import type {
  AutomationExecuteRequest,
  AutomationExecuteResponse,
  AutomationExecutionMode,
} from './services/automation-executor.service.js';
import {
  DEFAULT_PRECHECK_TIMEOUT_SECONDS,
  MAX_PRECHECK_COMMAND_CHARS,
  MAX_PRECHECK_TIMEOUT_SECONDS,
  MIN_PRECHECK_TIMEOUT_SECONDS,
  runAutomationPrecheck,
} from './services/precheck-runner.service.js';
import type {
  AutomationPrecheckRequest,
  AutomationPrecheckResponse,
  PrecheckTriggerSource,
} from './services/precheck-runner.service.js';

type AuthenticatedRequest = Request & { user?: { id?: number | string } };

const MAX_PROMPT_BYTES = 64 * 1024;
const START_ID = /^[A-Za-z0-9_-]{8,64}$/;
const META_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const SESSION_ID = /^[A-Za-z0-9._:-]{1,160}$/;
const WORKBENCH_PROJECT_ID = /^p-[a-f0-9]{16}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const TRIGGER_SOURCES = new Set<PrecheckTriggerSource>(['scheduled', 'manual', 'webhook']);

const PRECHECK_ALLOWED_FIELDS = new Set([
  'runId',
  'automationId',
  'triggerSource',
  'cwd',
  'home',
  'repoSubdir',
  'command',
  'timeoutSeconds',
  'envMeta',
]);

const EXECUTE_ALLOWED_FIELDS = new Set([
  'startId',
  'mode',
  'path',
  'home',
  'reuseSessionId',
  'branch',
  'task',
  'workbenchProjectId',
  'provider',
  'model',
  'effort',
  'permissionMode',
  'text',
]);

function readPlainObject(value: unknown, code: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AppError('Request body must be a JSON object.', { code, statusCode: 400 });
  }
  return value as Record<string, unknown>;
}

function readOptionalMetaId(value: unknown, field: string, code: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !META_ID.test(value)) {
    throw new AppError(`${field} is invalid.`, { code, statusCode: 400 });
  }
  return value;
}

function readOptionalPathString(value: unknown, field: string, code: string): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !value.trim() || value.length > 1024 || CONTROL_CHARS.test(value)) {
    throw new AppError(`${field} is invalid.`, { code, statusCode: 400 });
  }
  return value.trim();
}

function readOptionalChoice(value: unknown, field: string, code: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !value.trim() || value.length > 200 || CONTROL_CHARS.test(value)) {
    throw new AppError(`${field} is invalid.`, { code, statusCode: 400 });
  }
  return value.trim();
}

function readTriggerSource(value: unknown, code: string): PrecheckTriggerSource | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !TRIGGER_SOURCES.has(value as PrecheckTriggerSource)) {
    throw new AppError('triggerSource must be scheduled, manual, or webhook.', { code, statusCode: 400 });
  }
  return value as PrecheckTriggerSource;
}

function requireUserId(req: Request): number {
  const userId = Number((req as AuthenticatedRequest).user?.id);
  if (!Number.isInteger(userId)) {
    throw new AppError('Project automations require an authenticated node user.', {
      code: 'AUTOMATION_UNAVAILABLE',
      statusCode: 403,
    });
  }
  return userId;
}

export type AutomationsRoutesDependencies = {
  runtime: ProviderRuntimeGateway;
  precheckRunner?: (request: AutomationPrecheckRequest) => Promise<AutomationPrecheckResponse>;
  executor?: (
    request: AutomationExecuteRequest,
    context: { userId: number; runtime: ProviderRuntimeGateway },
  ) => Promise<AutomationExecuteResponse>;
};

/**
 * `/api/automations`: node execution endpoints called by the Codey Portal
 * automation scheduler and dry-run tester (protected by standard node auth / Portal SSO).
 */
export function createAutomationsRoutes({
  runtime,
  precheckRunner = runAutomationPrecheck,
  executor = executeAutomationRun,
}: AutomationsRoutesDependencies) {
  const router = express.Router();

  router.post(
    '/precheck',
    asyncHandler(async (req: Request, res: Response) => {
      requireUserId(req);
      const code = 'AUTOMATION_PRECHECK_INVALID';
      const invalid = (message: string) => new AppError(message, { code, statusCode: 400 });
      const body = readPlainObject(req.body, code);

      if (Object.keys(body).some((key) => !PRECHECK_ALLOWED_FIELDS.has(key))) {
        throw invalid('The request has unsupported fields.');
      }

      const envMeta = body.envMeta !== undefined && body.envMeta !== null
        ? readPlainObject(body.envMeta, code)
        : null;
      if (envMeta && Object.keys(envMeta).some((key) => !['runId', 'automationId', 'triggerSource'].includes(key))) {
        throw invalid('envMeta has unsupported fields.');
      }

      const runId = readOptionalMetaId(body.runId ?? envMeta?.runId, 'runId', code);
      const automationId = readOptionalMetaId(body.automationId ?? envMeta?.automationId, 'automationId', code);
      const triggerSource = readTriggerSource(body.triggerSource ?? envMeta?.triggerSource, code) ?? 'manual';
      const cwd = readOptionalPathString(body.cwd, 'cwd', code);
      const home = readOptionalPathString(body.home, 'home', code);
      const repoSubdir = readOptionalPathString(body.repoSubdir, 'repoSubdir', code);

      if (!cwd && !home) {
        throw invalid('cwd or home is required.');
      }

      if (
        typeof body.command !== 'string'
        || !body.command.trim()
        || body.command.length > MAX_PRECHECK_COMMAND_CHARS
        || body.command.includes('\0')
      ) {
        throw invalid(`command must be 1–${MAX_PRECHECK_COMMAND_CHARS} characters.`);
      }

      let timeoutSeconds = DEFAULT_PRECHECK_TIMEOUT_SECONDS;
      if (body.timeoutSeconds !== undefined && body.timeoutSeconds !== null) {
        if (
          typeof body.timeoutSeconds !== 'number'
          || !Number.isFinite(body.timeoutSeconds)
          || body.timeoutSeconds < MIN_PRECHECK_TIMEOUT_SECONDS
          || body.timeoutSeconds > MAX_PRECHECK_TIMEOUT_SECONDS
        ) {
          throw invalid(
            `timeoutSeconds must be between ${MIN_PRECHECK_TIMEOUT_SECONDS} and ${MAX_PRECHECK_TIMEOUT_SECONDS}.`,
          );
        }
        timeoutSeconds = body.timeoutSeconds;
      }

      const result = await precheckRunner({
        runId,
        automationId,
        triggerSource,
        cwd,
        home,
        repoSubdir,
        command: body.command,
        timeoutSeconds,
      });
      res.json(createApiSuccessResponse(result));
    }),
  );

  router.post(
    '/execute',
    asyncHandler(async (req: Request, res: Response) => {
      const userId = requireUserId(req);
      const code = 'AUTOMATION_EXECUTE_INVALID';
      const invalid = (message: string) => new AppError(message, { code, statusCode: 400 });
      const body = readPlainObject(req.body, code);

      if (Object.keys(body).some((key) => !EXECUTE_ALLOWED_FIELDS.has(key))) {
        throw invalid('The request has unsupported fields.');
      }

      if (typeof body.startId !== 'string' || !START_ID.test(body.startId)) {
        throw invalid('startId is invalid.');
      }

      if (
        typeof body.mode !== 'string'
        || !(AUTOMATION_EXECUTION_MODES as readonly string[]).includes(body.mode)
      ) {
        throw invalid('mode must be reuse_session, new_worktree, or new_task_folder.');
      }
      const mode = body.mode as AutomationExecutionMode;

      if (typeof body.provider !== 'string' || !PROVIDER_ID.test(body.provider)) {
        throw invalid('provider is invalid.');
      }

      if (
        typeof body.text !== 'string'
        || !body.text.trim()
        || Buffer.byteLength(body.text, 'utf8') > MAX_PROMPT_BYTES
      ) {
        throw invalid(`text must be 1–${MAX_PROMPT_BYTES} bytes.`);
      }

      const targetPath = readOptionalPathString(body.path, 'path', code);
      const home = readOptionalPathString(body.home, 'home', code);
      const model = readOptionalChoice(body.model, 'model', code);
      const effort = readOptionalChoice(body.effort, 'effort', code);
      const permissionMode = readOptionalChoice(body.permissionMode, 'permissionMode', code);

      let reuseSessionId: string | null = null;
      if (body.reuseSessionId !== undefined && body.reuseSessionId !== null && body.reuseSessionId !== '') {
        if (typeof body.reuseSessionId !== 'string' || !SESSION_ID.test(body.reuseSessionId)) {
          throw invalid('reuseSessionId is invalid.');
        }
        reuseSessionId = body.reuseSessionId;
      }

      let branch: string | null = null;
      if (body.branch !== undefined && body.branch !== null && body.branch !== '') {
        if (typeof body.branch !== 'string' || body.branch.length > 200 || CONTROL_CHARS.test(body.branch)) {
          throw invalid('branch is invalid.');
        }
        branch = body.branch.trim();
      }

      let task: TaskInput | null = null;
      if (body.task !== undefined && body.task !== null) {
        try {
          task = readTaskInput(body.task);
        } catch (error) {
          throw invalid(error instanceof Error ? `task: ${error.message}.` : 'task is invalid.');
        }
      }

      let workbenchProjectId: string | null = null;
      if (body.workbenchProjectId !== undefined && body.workbenchProjectId !== null && body.workbenchProjectId !== '') {
        if (typeof body.workbenchProjectId !== 'string' || !WORKBENCH_PROJECT_ID.test(body.workbenchProjectId)) {
          throw invalid('workbenchProjectId is invalid.');
        }
        workbenchProjectId = body.workbenchProjectId;
      }

      if (mode === 'new_worktree') {
        if (task) throw invalid('new_worktree cannot include task.');
        if (!targetPath) throw invalid('path is required for new_worktree.');
        if (!branch) throw invalid('branch is required for new_worktree.');
      } else if (mode === 'new_task_folder') {
        if (branch) throw invalid('new_task_folder cannot include branch.');
        if (!task) throw invalid('task is required for new_task_folder.');
        if (!targetPath && !home) throw invalid('path or home is required for new_task_folder.');
      } else {
        if (branch || task) throw invalid('reuse_session cannot include branch or task.');
        if (!reuseSessionId && !targetPath && !home) {
          throw invalid('reuseSessionId, path, or home is required for reuse_session.');
        }
      }

      const result = await executor(
        {
          startId: body.startId,
          mode,
          path: targetPath,
          home,
          reuseSessionId,
          branch,
          task,
          workbenchProjectId,
          provider: body.provider,
          model,
          effort,
          permissionMode,
          text: body.text,
        },
        { userId, runtime },
      );
      res.json(createApiSuccessResponse(result));
    }),
  );

  return router;
}

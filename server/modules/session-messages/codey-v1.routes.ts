import { pathToFileURL } from 'node:url';

import express from 'express';
import type { Request, Response } from 'express';

import { codeyInboundMessagesDb, sessionsDb } from '@/modules/database/index.js';
import { readTaskInput } from '@/modules/project-home/index.js';
import type { TaskInput } from '@/modules/project-home/index.js';
import { applyClaudeArchiveChanges } from '@/modules/providers/index.js';
import { askSession, readSessionAnswer } from '@/modules/session-messages/services/session-ask.service.js';
import { abortSessionRun, answerSessionPermission, readSessionLive, stopSessionWork } from '@/modules/session-messages/services/session-live.service.js';
import { sendOwnerNotice } from '@/modules/session-messages/services/owner-notice.service.js';
import { sessionBranches } from '@/modules/session-messages/services/session-branches.service.js';
import { findUserWords } from '@/modules/session-messages/services/session-words.service.js';
import { deliverSessionMessage } from '@/modules/session-messages/services/session-message-delivery.service.js';
import { continueSession, lastReply, PROVIDER_ID, startOptions, startSession } from '@/modules/session-messages/services/session-start.service.js';
import type { SessionMessageResult } from '@/modules/session-messages/services/session-message-delivery.service.js';
import type { ProviderRuntimeGateway } from '@/modules/websocket/index.js';
import { AppError, asyncHandler, createApiSuccessResponse } from '@/shared/utils.js';

type AuthenticatedRequest = Request & { user?: { id?: number | string } };

/** The internal API version the Portal checks before using these routes. */
export const CODEY_NODE_CONTRACT = 1;
const MAX_TEXT_CHARS = 32_000;
const MAX_QUESTION_CHARS = 100_000;
const MAX_QUOTE_CHARS = 500;
const MAX_ARCHIVE_SESSIONS = 100;
const SESSION_ID = /^[A-Za-z0-9._:-]{1,160}$/;
const MESSAGE_ID = /^[A-Za-z0-9_-]{8,64}$/;
const RUN_ID = /^[A-Za-z0-9_-]{8,80}$/;
const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_PERMISSION_MESSAGE_CHARS = 4_000;
const ADDRESS = /^codey:\/\/n-[a-f0-9]{24}\/[A-Za-z0-9._:-]{1,160}$/;
const STATUS: Record<SessionMessageResult['status'], string> = { started: 'started', queued: 'queued', delivered: 'handed_off' };

function invalid(message: string): AppError {
  return new AppError(message, { code: 'SESSION_MESSAGE_INVALID', statusCode: 400 });
}

function optionalText(value: unknown, name: string, pattern?: RegExp): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || !value.trim() || value.length > 160 || (pattern && !pattern.test(value))) {
    throw invalid(`${name} is invalid.`);
  }
  return value.trim();
}

/** The user's words a message goes on, which the Portal found in the sending session (`/sessions/<id>/words` there). */
function readSaid(value: unknown): { text: string; at: string | null; before: string } | null {
  if (value === undefined || value === null) return null;
  const { text, at, before } = value as Record<string, unknown>;
  if (typeof value !== 'object' || typeof text !== 'string' || !text.trim() || text.length > 2000
    || (before !== undefined && (typeof before !== 'string' || before.length > 2000))) throw invalid('said is invalid.');
  return { text: text.trim(), at: typeof at === 'string' && Number.isFinite(Date.parse(at)) ? at : null, before: typeof before === 'string' ? before.trim() : '' };
}

/**
 * `/api/codey/v1`: what the Portal calls on this machine for its session
 * messages API (codey/docs/codey-api-v1.md). Only the Portal reaches it, with
 * the same signed assertion as any proxied request.
 */
export function createCodeyV1Routes({ runtime, environment = process.env }: {
  runtime: ProviderRuntimeGateway;
  environment?: NodeJS.ProcessEnv;
}) {
  const router = express.Router();

  router.get('/info', (_req: Request, res: Response) => {
    const features = ['messages', 'sessions', 'session-archive', 'session-start', 'session-start-options', 'session-start-task', 'session-turn', 'session-stop', 'session-ask', 'session-live', 'automations', 'session-words', 'session-branches', 'owner-notice', 'copilot-native'];
    if (environment.CODEY_MACHINE_UPDATE_MODULE) features.push('machine-update');
    res.json(createApiSuccessResponse({ contract: CODEY_NODE_CONTRACT, features }));
  });

  /**
   * Archives or restores Claude sessions by Claude Code's session ID, for an
   * archive Claude Desktop made on another of the owner's machines that runs
   * them here over SSH. Says which ones this machine lists, which tells the
   * Portal the change has reached the session.
   */
  router.post(
    '/sessions/archive',
    asyncHandler(async (req: Request, res: Response) => {
      const invalidArchive = (message: string) => new AppError(message, { code: 'SESSION_ARCHIVE_INVALID', statusCode: 400 });
      const sessions = ((req.body ?? {}) as Record<string, unknown>).sessions;
      if (!Array.isArray(sessions) || !sessions.length || sessions.length > MAX_ARCHIVE_SESSIONS) {
        throw invalidArchive(`sessions must list 1–${MAX_ARCHIVE_SESSIONS} sessions.`);
      }
      const changes = sessions.map((value) => {
        const entry = (value ?? {}) as Record<string, unknown>;
        if (entry.provider !== 'claude') throw invalidArchive('Only Claude sessions can be archived this way.');
        if (typeof entry.sessionId !== 'string' || !SESSION_ID.test(entry.sessionId)) throw invalidArchive('sessionId is invalid.');
        if (typeof entry.archived !== 'boolean') throw invalidArchive('archived must be true or false.');
        const lastActivityAt = entry.lastActivityAt === undefined ? null : Date.parse(String(entry.lastActivityAt));
        if (lastActivityAt !== null && !Number.isFinite(lastActivityAt)) throw invalidArchive('lastActivityAt is invalid.');
        return { providerSessionId: entry.sessionId, archived: entry.archived, lastActivityAt };
      });
      const result = await applyClaudeArchiveChanges(changes);
      res.json(createApiSuccessResponse({
        sessions: result.sessions.map(({ providerSessionId, sessionId }) => ({
          provider: 'claude', sessionId: providerSessionId, listed: sessionId !== null,
        })),
      }));
    }),
  );

  /**
   * Starts a new session with a first message, once per start ID: a repeated
   * request gets the first result instead of a second session.
   */
  router.post(
    '/sessions/start',
    asyncHandler(async (req: Request, res: Response) => {
      const userId = Number((req as AuthenticatedRequest).user?.id);
      if (!Number.isInteger(userId)) {
        throw new AppError('Starting sessions needs a Codey-managed node.', { code: 'SESSION_START_UNAVAILABLE', statusCode: 403 });
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const invalidStart = (message: string) => new AppError(message, { code: 'SESSION_START_INVALID', statusCode: 400 });
      if (Object.keys(body).some((key) => !['startId', 'path', 'provider', 'text', 'branch', 'task', 'workbenchProjectId', 'model', 'effort', 'permissionMode', 'parentSessionId'].includes(key))) {
        throw invalidStart('The request has unsupported fields.');
      }
      for (const name of ['model', 'effort', 'permissionMode'] as const) {
        const value = body[name];
        if (value !== undefined && value !== null && (typeof value !== 'string' || !value.trim() || value.length > 200 || /[\u0000-\u001f\u007f]/.test(value))) {
          throw invalidStart(`${name} is invalid.`);
        }
      }
      if (typeof body.startId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(body.startId)) throw invalidStart('startId is invalid.');
      if (typeof body.path !== 'string' || !body.path.trim() || body.path.length > 1024) throw invalidStart('path is invalid.');
      if (typeof body.provider !== 'string' || !PROVIDER_ID.test(body.provider)) {
        throw invalidStart('provider is invalid.');
      }
      const provider = body.provider;
      if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > MAX_TEXT_CHARS) {
        throw invalidStart(`text must be 1–${MAX_TEXT_CHARS} characters.`);
      }
      if (body.branch !== undefined && body.branch !== null && (typeof body.branch !== 'string' || body.branch.length > 200)) {
        throw invalidStart('branch is invalid.');
      }
      let task: TaskInput | null = null;
      if (body.task !== undefined && body.task !== null) {
        if (body.branch) throw invalidStart('A start has a branch or a task, not both.');
        try {
          task = readTaskInput(body.task);
        } catch (error) {
          throw invalidStart(error instanceof Error ? `task: ${error.message}.` : 'task is invalid.');
        }
      }
      if (body.workbenchProjectId !== undefined && body.workbenchProjectId !== null
        && (typeof body.workbenchProjectId !== 'string' || !/^p-[a-f0-9]{16}$/.test(body.workbenchProjectId))) {
        throw invalidStart('workbenchProjectId is invalid.');
      }
      if (body.parentSessionId !== undefined && body.parentSessionId !== null
        && (typeof body.parentSessionId !== 'string' || !SESSION_ID.test(body.parentSessionId))) {
        throw invalidStart('parentSessionId is invalid.');
      }
      const key = `start:${body.startId}`;
      const claim = codeyInboundMessagesDb.claim(key, 'session-start');
      if (claim.state === 'done') {
        res.json(createApiSuccessResponse(claim.result));
        return;
      }
      if (claim.state !== 'new') {
        throw new AppError(claim.state === 'in_progress' ? 'This session is being started.'
          : 'This machine stopped while starting this session; it may or may not exist.', {
          code: claim.state === 'in_progress' ? 'SESSION_START_IN_PROGRESS' : 'SESSION_START_UNCONFIRMED', statusCode: 409,
        });
      }
      let result;
      try {
        result = await startSession({
          path: body.path, provider, text: body.text,
          branch: typeof body.branch === 'string' && body.branch ? body.branch : null,
          task,
          workbenchProjectId: typeof body.workbenchProjectId === 'string' ? body.workbenchProjectId : null,
          model: typeof body.model === 'string' ? body.model : null,
          effort: typeof body.effort === 'string' ? body.effort : null,
          permissionMode: typeof body.permissionMode === 'string' ? body.permissionMode : null,
          parentSessionId: typeof body.parentSessionId === 'string' ? body.parentSessionId : null,
        }, { userId, runtime });
      } catch (error) {
        codeyInboundMessagesDb.release(key);
        throw error;
      }
      codeyInboundMessagesDb.complete(key, result);
      res.json(createApiSuccessResponse(result));
    }),
  );

  /** What a start may choose here: each agent's models, efforts and permission modes (codey/docs/codey-ado-intake.md §7). */
  router.get('/sessions/start-options', asyncHandler(async (req: Request, res: Response) => {
    if (!Number.isInteger(Number((req as AuthenticatedRequest).user?.id))) {
      throw new AppError('Starting sessions needs a Codey-managed node.', { code: 'SESSION_START_UNAVAILABLE', statusCode: 403 });
    }
    res.json(createApiSuccessResponse({ agents: await startOptions((provider) => runtime.hasRuntime(provider)) }));
  }));

  /** The session's reply to its last user message and whether it is still working, for a diagnosis the Portal reads. */
  router.get('/sessions/:sessionId/last-reply', asyncHandler(async (req: Request, res: Response) => {
    if (!Number.isInteger(Number((req as AuthenticatedRequest).user?.id))) {
      throw new AppError('Reading sessions needs a Codey-managed node.', { code: 'SESSION_TURN_UNAVAILABLE', statusCode: 403 });
    }
    const id = String(req.params.sessionId ?? '');
    if (!SESSION_ID.test(id)) throw invalid('sessionId is invalid.');
    res.json(createApiSuccessResponse(await lastReply(id, runtime)));
  }));

  /** The owner's own message as one more turn of an idle session, once per turnId; options as for a start. */
  router.post('/sessions/:sessionId/turn', asyncHandler(async (req: Request, res: Response) => {
    const userId = Number((req as AuthenticatedRequest).user?.id);
    if (!Number.isInteger(userId)) {
      throw new AppError('Continuing sessions needs a Codey-managed node.', { code: 'SESSION_TURN_UNAVAILABLE', statusCode: 403 });
    }
    const id = String(req.params.sessionId ?? '');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const invalidTurn = (message: string) => new AppError(message, { code: 'SESSION_TURN_INVALID', statusCode: 400 });
    if (!SESSION_ID.test(id)) throw invalidTurn('sessionId is invalid.');
    if (Object.keys(body).some((key) => !['turnId', 'text', 'model', 'effort', 'permissionMode', 'overBackgroundWork'].includes(key))) {
      throw invalidTurn('The request has unsupported fields.');
    }
    if (typeof body.turnId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(body.turnId)) throw invalidTurn('turnId is invalid.');
    if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > MAX_TEXT_CHARS) {
      throw invalidTurn(`text must be 1–${MAX_TEXT_CHARS} characters.`);
    }
    for (const name of ['model', 'effort', 'permissionMode'] as const) {
      const value = body[name];
      if (value !== undefined && value !== null && (typeof value !== 'string' || !value.trim() || value.length > 200 || /[\u0000-\u001f\u007f]/.test(value))) {
        throw invalidTurn(`${name} is invalid.`);
      }
    }
    if (body.overBackgroundWork !== undefined && typeof body.overBackgroundWork !== 'boolean') throw invalidTurn('overBackgroundWork is invalid.');
    const key = `turn:${body.turnId}`;
    const claim = codeyInboundMessagesDb.claim(key, 'session-turn');
    if (claim.state === 'done') {
      res.json(createApiSuccessResponse(claim.result));
      return;
    }
    if (claim.state !== 'new') {
      throw new AppError(claim.state === 'in_progress' ? 'This turn is being started.'
        : 'This machine stopped while starting this turn; it may or may not have run.', {
        code: claim.state === 'in_progress' ? 'SESSION_TURN_IN_PROGRESS' : 'SESSION_TURN_UNCONFIRMED', statusCode: 409,
      });
    }
    let result;
    try {
      result = await continueSession({
        sessionId: id, text: body.text,
        model: typeof body.model === 'string' ? body.model : null,
        effort: typeof body.effort === 'string' ? body.effort : null,
        permissionMode: typeof body.permissionMode === 'string' ? body.permissionMode : null,
        overBackgroundWork: body.overBackgroundWork === true,
      }, { userId, runtime });
    } catch (error) {
      codeyInboundMessagesDb.release(key);
      throw error;
    }
    codeyInboundMessagesDb.complete(key, result);
    res.json(createApiSuccessResponse(result));
  }));

  /** What the user said in the session, for a message it sends on their word; `found: false` when they did not. */
  router.post('/sessions/:sessionId/words', asyncHandler(async (req: Request, res: Response) => {
    if (!Number.isInteger(Number((req as AuthenticatedRequest).user?.id))) {
      throw new AppError('Reading sessions needs a Codey-managed node.', { code: 'SESSION_TURN_UNAVAILABLE', statusCode: 403 });
    }
    const id = String(req.params.sessionId ?? '');
    const { quote, ...rest } = (req.body ?? {}) as Record<string, unknown>;
    if (!SESSION_ID.test(id)) throw invalid('sessionId is invalid.');
    if (Object.keys(rest).length) throw invalid('The request has unsupported fields.');
    if (typeof quote !== 'string' || !quote.trim() || quote.length > MAX_QUOTE_CHARS) throw invalid(`quote must be 1–${MAX_QUOTE_CHARS} characters.`);
    res.json(createApiSuccessResponse(await findUserWords(id, quote)));
  }));

  /** How far the session's branches are from the ones they will be merged into, freshly fetched. */
  router.post('/sessions/:sessionId/branches', asyncHandler(async (req: Request, res: Response) => {
    if (!Number.isInteger(Number((req as AuthenticatedRequest).user?.id))) {
      throw new AppError('Reading sessions needs a Codey-managed node.', { code: 'SESSION_TURN_UNAVAILABLE', statusCode: 403 });
    }
    const id = String(req.params.sessionId ?? '');
    if (!SESSION_ID.test(id)) throw invalid('sessionId is invalid.');
    if (Object.keys((req.body ?? {}) as Record<string, unknown>).length) throw invalid('The request has unsupported fields.');
    res.json(createApiSuccessResponse(await sessionBranches(id)));
  }));

  /** Tells the user that something waits for them, wherever they get this machine's notifications; once per noticeId. */
  router.post('/notices', asyncHandler(async (req: Request, res: Response) => {
    const userId = Number((req as AuthenticatedRequest).user?.id);
    if (!Number.isInteger(userId)) throw new AppError('Notices need a Codey-managed node.', { code: 'NOTICE_UNAVAILABLE', statusCode: 403 });
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (Object.keys(body).some((key) => !['noticeId', 'title', 'text', 'url', 'sessionId'].includes(key))) throw invalid('The request has unsupported fields.');
    if (typeof body.noticeId !== 'string' || !MESSAGE_ID.test(body.noticeId)) throw invalid('noticeId is invalid.');
    for (const [name, max] of [['title', 200], ['text', 2000]] as const) {
      const value = body[name];
      if (typeof value !== 'string' || !value.trim() || value.length > max) throw invalid(`${name} must be 1–${max} characters.`);
    }
    if (body.url !== undefined && body.url !== null && (typeof body.url !== 'string' || body.url.length > 2048 || !/^https:\/\//.test(body.url))) throw invalid('url is invalid.');
    const sessionId = optionalText(body.sessionId, 'sessionId', SESSION_ID);
    const key = `notice:${body.noticeId}`;
    const claim = codeyInboundMessagesDb.claim(key, 'owner-notice');
    if (claim.state === 'done') {
      res.json(createApiSuccessResponse(claim.result));
      return;
    }
    // One under way, or cut short: a notice too few is better than one twice.
    if (claim.state !== 'new') {
      res.json(createApiSuccessResponse({ sent: true }));
      return;
    }
    const result = sendOwnerNotice({ userId, title: body.title as string, text: body.text as string, url: typeof body.url === 'string' ? body.url : null, sessionId });
    codeyInboundMessagesDb.complete(key, result);
    res.json(createApiSuccessResponse(result));
  }));

  /** Ends what the owner's session has going: its turn, and the background work earlier turns left. An idle one is left as it is. */
  router.post('/sessions/:sessionId/stop', asyncHandler(async (req: Request, res: Response) => {
    if (!Number.isInteger(Number((req as AuthenticatedRequest).user?.id))) {
      throw new AppError('Stopping sessions needs a Codey-managed node.', { code: 'SESSION_TURN_UNAVAILABLE', statusCode: 403 });
    }
    const id = String(req.params.sessionId ?? '');
    if (!SESSION_ID.test(id)) throw invalid('sessionId is invalid.');
    res.json(createApiSuccessResponse(await stopSessionWork(id, runtime)));
  }));

  /** A question to the owner's session on the side of its work, asked once per askId; the GET looks for its answer again. */
  const askedSession = (req: Request, askId: unknown): { sessionId: string; askId: string } => {
    if (!Number.isInteger(Number((req as AuthenticatedRequest).user?.id))) {
      throw new AppError('Asking sessions needs a Codey-managed node.', { code: 'SESSION_ASK_UNAVAILABLE', statusCode: 403 });
    }
    const sessionId = String(req.params.sessionId ?? '');
    if (!SESSION_ID.test(sessionId)) throw invalid('sessionId is invalid.');
    if (typeof askId !== 'string' || !MESSAGE_ID.test(askId)) throw invalid('askId is invalid.');
    return { sessionId, askId };
  };

  router.post('/sessions/:sessionId/ask', asyncHandler(async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const asked = askedSession(req, body.askId);
    if (Object.keys(body).some((key) => !['askId', 'question'].includes(key))) throw invalid('The request has unsupported fields.');
    if (typeof body.question !== 'string' || !body.question.trim() || body.question.length > MAX_QUESTION_CHARS) {
      throw invalid(`question must be 1–${MAX_QUESTION_CHARS} characters.`);
    }
    res.json(createApiSuccessResponse(await askSession({ ...asked, question: body.question }, runtime)));
  }));

  router.get('/sessions/:sessionId/ask/:askId', asyncHandler(async (req: Request, res: Response) => {
    const { sessionId, askId } = askedSession(req, req.params.askId);
    res.json(createApiSuccessResponse(await readSessionAnswer(sessionId, askId)));
  }));

  /**
   * A session shared with another user, as their page follows it
   * (codey/docs/codey-shared-sessions.md §4): the run and its events after
   * `afterSeq`, and stopping or answering the run that user's message started.
   */
  const invalidLive = (message: string) => new AppError(message, { code: 'SESSION_LIVE_INVALID', statusCode: 400 });
  const liveSession = (req: Request): string => {
    if (!Number.isInteger(Number((req as AuthenticatedRequest).user?.id))) {
      throw new AppError('Shared sessions need a Codey-managed node.', { code: 'SESSION_LIVE_UNAVAILABLE', statusCode: 403 });
    }
    const id = String(req.params.sessionId ?? '');
    if (!SESSION_ID.test(id)) throw invalidLive('sessionId is invalid.');
    return id;
  };
  const liveTurn = (body: Record<string, unknown>, fields: string[]) => {
    if (Object.keys(body).some((key) => !fields.includes(key))) throw invalidLive('The request has unsupported fields.');
    if (typeof body.runId !== 'string' || !RUN_ID.test(body.runId)) throw invalidLive('runId is invalid.');
    if (typeof body.messageId !== 'string' || !MESSAGE_ID.test(body.messageId)) throw invalidLive('messageId is invalid.');
    return { runId: body.runId, messageId: body.messageId };
  };

  router.get('/sessions/:sessionId/live', (req: Request, res: Response) => {
    const id = liveSession(req);
    const query = req.query as Record<string, unknown>;
    if (Object.keys(query).some((key) => key !== 'afterSeq' && key !== 'runId')) throw invalidLive('The request has unsupported parameters.');
    const { afterSeq, runId } = query;
    if (afterSeq !== undefined && (typeof afterSeq !== 'string' || !/^\d{1,15}$/.test(afterSeq))) {
      throw invalidLive('afterSeq must be a non-negative integer.');
    }
    if (runId !== undefined && (typeof runId !== 'string' || !RUN_ID.test(runId))) throw invalidLive('runId is invalid.');
    res.json(createApiSuccessResponse(readSessionLive(id, {
      afterSeq: afterSeq === undefined ? 0 : Number(afterSeq),
      runId: typeof runId === 'string' ? runId : null,
    }, runtime)));
  });

  router.post('/sessions/:sessionId/abort', asyncHandler(async (req: Request, res: Response) => {
    const id = liveSession(req);
    const turn = liveTurn((req.body ?? {}) as Record<string, unknown>, ['runId', 'messageId']);
    res.json(createApiSuccessResponse(await abortSessionRun(id, turn, runtime)));
  }));

  router.post('/sessions/:sessionId/permissions/:requestId', (req: Request, res: Response) => {
    const id = liveSession(req);
    const requestId = String(req.params.requestId ?? '');
    if (!REQUEST_ID.test(requestId)) throw invalidLive('requestId is invalid.');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const turn = liveTurn(body, ['runId', 'messageId', 'allow', 'updatedInput', 'message']);
    if (typeof body.allow !== 'boolean') throw invalidLive('allow must be true or false.');
    const { updatedInput, message } = body;
    if (updatedInput !== undefined && (!updatedInput || typeof updatedInput !== 'object' || Array.isArray(updatedInput))) {
      throw invalidLive('updatedInput must be an object.');
    }
    if (message !== undefined && (typeof message !== 'string' || message.length > MAX_PERMISSION_MESSAGE_CHARS)) {
      throw invalidLive(`message must be text of at most ${MAX_PERMISSION_MESSAGE_CHARS} characters.`);
    }
    res.json(createApiSuccessResponse(answerSessionPermission(id, requestId, {
      ...turn, allow: body.allow,
      ...(updatedInput !== undefined ? { updatedInput: updatedInput as Record<string, unknown> } : {}),
      ...(message !== undefined ? { message: message as string } : {}),
    }, runtime)));
  });

  /** A session by its CloudCLI or provider session ID, as the Portal records it for a grant, with what it runs with, for sessions started beside it. */
  router.get('/sessions/:sessionId', (req: Request, res: Response) => {
    const id = String(req.params.sessionId ?? '');
    if (!SESSION_ID.test(id)) throw invalid('sessionId is invalid.');
    const session = sessionsDb.getSessionById(id) ?? sessionsDb.getSessionByProviderSessionId(id);
    if (!session) throw new AppError('No such session on this machine.', { code: 'SESSION_MESSAGE_NO_SESSION', statusCode: 404 });
    res.json(createApiSuccessResponse({
      sessionId: session.session_id,
      providerSessionId: session.provider_session_id ?? null,
      provider: session.provider,
      title: session.custom_name?.trim() ? session.custom_name.trim().slice(0, 200) : null,
      model: session.model ?? null, effort: session.effort ?? null, permissionMode: session.permission_mode ?? null,
      // A throwaway side chat is in no list: what it does is about the session it was opened beside.
      ...(session.is_ephemeral && session.forked_from_session_id ? { sideChatOf: session.forked_from_session_id } : {}),
    }));
  });

  /** Delivers a message once per message ID; a repeated request gets the first result. */
  router.post(
    '/messages',
    asyncHandler(async (req: Request, res: Response) => {
      const userId = Number((req as AuthenticatedRequest).user?.id);
      const nodeId = environment.CODEY_PORTAL_NODE_ID ?? '';
      if (!Number.isInteger(userId) || !nodeId) {
        throw new AppError('Session messages need a Codey-managed node.', { code: 'SESSION_MESSAGE_UNAVAILABLE', statusCode: 403 });
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const from = (body.from ?? {}) as Record<string, unknown>;
      if (typeof body.messageId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(body.messageId)) throw invalid('messageId is invalid.');
      if (typeof body.sessionId !== 'string' || !SESSION_ID.test(body.sessionId)) throw invalid('sessionId is invalid.');
      if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > MAX_TEXT_CHARS) {
        throw invalid(`text must be 1–${MAX_TEXT_CHARS} characters.`);
      }
      if (!from || typeof from !== 'object' || Array.isArray(from)) throw invalid('from is invalid.');
      const relation = body.relation ?? 'owner';
      if (relation !== 'owner' && relation !== 'other_user') throw invalid('relation is invalid.');
      if (body.approved !== undefined && typeof body.approved !== 'boolean') throw invalid('approved is invalid.');
      if (body.reply !== undefined && typeof body.reply !== 'boolean') throw invalid('reply is invalid.');
      const said = readSaid(body.said);
      const provider = optionalText(from.provider, 'from.provider');
      if (provider && !PROVIDER_ID.test(provider)) throw invalid('from.provider is invalid.');
      const input = {
        sessionId: body.sessionId,
        message: body.text,
        messageId: body.messageId,
        from: {
          address: optionalText(from.address, 'from.address', ADDRESS),
          machine: optionalText(from.machine, 'from.machine'),
          provider,
          user: optionalText(from.user, 'from.user'),
        },
        relation,
        approved: body.approved === true,
        reply: body.reply === true,
        ...(said && relation === 'owner' ? { said } : {}),
      } as const;

      const claim = codeyInboundMessagesDb.claim(input.messageId, input.sessionId);
      if (claim.state === 'done') {
        res.json(createApiSuccessResponse(claim.result));
        return;
      }
      if (claim.state === 'in_progress') {
        throw new AppError('This message is being delivered.', { code: 'SESSION_MESSAGE_IN_PROGRESS', statusCode: 409 });
      }
      if (claim.state === 'unconfirmed') {
        throw new AppError('This machine stopped while delivering this message; it may or may not have reached the session.', {
          code: 'SESSION_MESSAGE_UNCONFIRMED', statusCode: 409,
        });
      }
      let result: SessionMessageResult;
      try {
        result = await deliverSessionMessage(input, { userId, runtime, nodeId });
      } catch (error) {
        codeyInboundMessagesDb.release(input.messageId);
        throw error;
      }
      const reported = { ...result, status: STATUS[result.status] };
      codeyInboundMessagesDb.complete(input.messageId, reported);
      res.json(createApiSuccessResponse(reported));
    }),
  );

  async function loadMachineUpdateModule(): Promise<{
    readRemoteUpdateStatus: () => Promise<Record<string, unknown>>;
    triggerRemoteUpdate: (input?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  }> {
    const modulePath = environment.CODEY_MACHINE_UPDATE_MODULE;
    if (!modulePath) {
      throw new AppError('Remote machine updates require a Codey-managed node.', { code: 'MACHINE_UPDATE_UNAVAILABLE', statusCode: 501 });
    }
    const mod = await import(pathToFileURL(modulePath).href) as {
      readRemoteUpdateStatus?: () => Promise<Record<string, unknown>>;
      triggerRemoteUpdate?: (input?: Record<string, unknown>) => Promise<Record<string, unknown>>;
    };
    if (typeof mod.readRemoteUpdateStatus !== 'function' || typeof mod.triggerRemoteUpdate !== 'function') {
      throw new AppError('Remote machine update module is incomplete.', { code: 'MACHINE_UPDATE_UNAVAILABLE', statusCode: 501 });
    }
    return {
      readRemoteUpdateStatus: mod.readRemoteUpdateStatus,
      triggerRemoteUpdate: mod.triggerRemoteUpdate,
    };
  }

  router.get(
    '/machine/update',
    asyncHandler(async (_req: Request, res: Response) => {
      const mod = await loadMachineUpdateModule();
      try {
        const status = await mod.readRemoteUpdateStatus();
        res.json(createApiSuccessResponse(status));
      } catch (error) {
        const statusCode = Number((error as { statusCode?: number })?.statusCode) || 500;
        const message = error instanceof Error ? error.message : 'Unable to read machine update status.';
        throw new AppError(message, { code: 'MACHINE_UPDATE_FAILED', statusCode });
      }
    }),
  );

  router.post(
    '/machine/update',
    asyncHandler(async (req: Request, res: Response) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (typeof body !== 'object' || Array.isArray(body)) {
        throw new AppError('Request body must be a JSON object.', { code: 'MACHINE_UPDATE_INVALID', statusCode: 400 });
      }
      const allowed = new Set(['expectedVersion', 'expectedSha256', 'registry']);
      const unknown = Object.keys(body).filter((key) => !allowed.has(key));
      if (unknown.length) {
        throw new AppError(`Unsupported fields: ${unknown.join(', ')}`, { code: 'MACHINE_UPDATE_INVALID', statusCode: 400 });
      }
      const mod = await loadMachineUpdateModule();
      try {
        const result = await mod.triggerRemoteUpdate(body);
        res.status(result.queued ? 202 : 200).json(createApiSuccessResponse(result));
      } catch (error) {
        const statusCode = Number((error as { statusCode?: number })?.statusCode) || 500;
        const message = error instanceof Error ? error.message : 'Unable to start machine update.';
        throw new AppError(message, { code: 'MACHINE_UPDATE_FAILED', statusCode });
      }
    }),
  );

  return router;
}

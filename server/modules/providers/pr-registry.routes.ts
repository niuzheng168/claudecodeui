import express from 'express';

import { isCodeyOwnerRequest } from '@/modules/auth/index.js';
import { AppError, asyncHandler } from '@/shared/index.js';

import {
  prRegistryService,
  readReportedSessions,
  REGISTRY_NODE_ID,
  REGISTRY_SESSION_ID,
} from './services/pr-registry.service.js';

const MAX_QUERY_SESSIONS = 10_000;
/**
 * A node has one owner, the only user the Portal SSO admits, so its registry
 * is not split by account (the SSO does not name the Portal account here).
 */
const NODE_OWNER = 'owner';

function invalid(message: string): AppError {
  return new AppError(message, { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
}

/**
 * `/api/codey/pull-requests` on the owner's main node: the Portal relays the
 * PR reports of the owner's machines here (`PUT /sessions`) and asks for a
 * project's sessions' PRs (`POST /query`). Only the owner, signed in through
 * the Portal, may use it.
 */
export function createPrRegistryRoutes(service = prRegistryService, isOwnerRequest = isCodeyOwnerRequest) {
  const router = express.Router();
  router.use((req, _res, next) => {
    if (!isOwnerRequest(req)) {
      next(new AppError('The PR registry requires owner SSO.', { code: 'FORBIDDEN', statusCode: 403 }));
      return;
    }
    next();
  });

  router.get('/info', (_req, res) => res.json({ contract: 1 }));

  router.put('/sessions', asyncHandler(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body.sourceNodeId !== 'string' || !REGISTRY_NODE_ID.test(body.sourceNodeId)) {
      throw invalid('sourceNodeId must be a node id.');
    }
    let sessions: ReturnType<typeof readReportedSessions>;
    try {
      sessions = readReportedSessions(body.sessions);
    } catch (error) {
      throw invalid(error instanceof Error ? error.message : String(error));
    }
    service.store(NODE_OWNER, body.sourceNodeId, sessions, {
      complete: body.complete === true,
      reset: body.reset === true,
    });
    res.json({ ok: true, stored: sessions.length });
  }));

  router.post('/query', asyncHandler(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (!Array.isArray(body.sessions) || body.sessions.length > MAX_QUERY_SESSIONS) {
      throw invalid(`sessions must list at most ${MAX_QUERY_SESSIONS} sessions.`);
    }
    const keys = body.sessions.flatMap((entry) => {
      const key = entry as { nodeId?: unknown; sessionId?: unknown } | null;
      return typeof key?.nodeId === 'string' && REGISTRY_NODE_ID.test(key.nodeId)
        && typeof key.sessionId === 'string' && REGISTRY_SESSION_ID.test(key.sessionId)
        ? [{ nodeId: key.nodeId, sessionId: key.sessionId }]
        : [];
    });
    const time = (value: unknown) => (typeof value === 'string' && Number.isFinite(Date.parse(value)) ? Date.parse(value) : undefined);
    res.json(await service.query(NODE_OWNER, keys, {
      includeStatus: body.includeStatus === true,
      forceRefresh: body.refresh === true,
      createdAfter: time(body.createdAfter),
      createdBefore: time(body.createdBefore),
    }));
  }));

  return router;
}

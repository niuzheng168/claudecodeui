import express from 'express';

import { AppError, asyncHandler, createApiSuccessResponse } from '@/shared/utils.js';

import { ProjectHomeService, projectHomeService, readHome, readRepos } from './services/project-home.service.js';

/** `{ home, repos }`, the main folder and repositories as the Codey Workbench keeps them for the project. */
function readInput(body: unknown) {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some((key) => !['home', 'repos'].includes(key))) {
    throw new AppError('Expected { home, repos }', { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
  }
  const input = body as Record<string, unknown>;
  return { home: readHome(input.home), repos: readRepos(input.repos ?? []) };
}

/**
 * A Codey project's main folder on this machine (codey/docs/codey-project-home.md):
 * `POST /status` reads it, `POST /prepare` creates it and clones what is missing
 * in the background; both answer `{ path, exists, repos: [...] }`.
 */
export function createProjectHomeRoutes(service: Pick<ProjectHomeService, 'status' | 'prepare'> = projectHomeService): express.Router {
  const router = express.Router();

  router.post(
    '/status',
    asyncHandler(async (req, res) => {
      const { home, repos } = readInput(req.body);
      res.json(createApiSuccessResponse(await service.status(home, repos)));
    }),
  );

  router.post(
    '/prepare',
    asyncHandler(async (req, res) => {
      const { home, repos } = readInput(req.body);
      res.json(createApiSuccessResponse(await service.prepare(home, repos)));
    }),
  );

  return router;
}

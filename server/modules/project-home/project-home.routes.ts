import express from 'express';

import { AppError, asyncHandler, createApiSuccessResponse } from '@/shared/utils.js';

import { ProjectHomeService, projectHomeService, readHome, readRepos } from './services/project-home.service.js';
import { ProjectTaskService, projectTaskService, readTaskInput } from './services/project-task.service.js';

function readBody(body: unknown, allowed: string[]): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((key) => !allowed.includes(key))) {
    throw new AppError(`Expected { ${allowed.join(', ')} }`, { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
  }
  return body as Record<string, unknown>;
}

/** `{ home, repos }`, the main folder and repositories as the Codey Workbench keeps them for the project. */
function readInput(body: unknown) {
  const input = readBody(body, ['home', 'repos']);
  return { home: readHome(input.home), repos: readRepos(input.repos ?? []) };
}

/**
 * A Codey project's main folder on this machine (codey/docs/codey-project-home.md):
 * `POST /status` reads it, `POST /prepare` creates it and clones what is missing
 * in the background; both answer `{ path, exists, repos: [...], tasks: true }`.
 * `POST /tasks` opens a task folder in it (§8), creating it the first time;
 * `POST /tasks/reusable` finds one started by hand that is still unused.
 */
export function createProjectHomeRoutes(
  service: Pick<ProjectHomeService, 'status' | 'prepare' | 'resolve'> = projectHomeService,
  tasks: Pick<ProjectTaskService, 'open' | 'reusable'> = projectTaskService,
): express.Router {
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

  router.post(
    '/tasks',
    asyncHandler(async (req, res) => {
      const { home, ...task } = readBody(req.body, ['home', 'name', 'branch', 'title', 'link', 'project']);
      const homePath = await service.resolve(readHome(home));
      res.json(createApiSuccessResponse(await tasks.open(homePath, readTaskInput(task))));
    }),
  );

  router.post(
    '/tasks/reusable',
    asyncHandler(async (req, res) => {
      const { home } = readBody(req.body, ['home']);
      res.json(createApiSuccessResponse({ task: await tasks.reusable(await service.resolve(readHome(home))) }));
    }),
  );

  return router;
}

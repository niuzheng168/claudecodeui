export { createProjectHomeRoutes } from './project-home.routes.js';
// Automations resolves a project's main folder path on this machine before running prechecks or task folders.
export { projectHomeService, readHome } from './services/project-home.service.js';
// Codey's background session start opens a work item's task folder before the session.
export { projectTaskService, readTaskInput } from './services/project-task.service.js';
export type { TaskInput } from './services/project-task.service.js';

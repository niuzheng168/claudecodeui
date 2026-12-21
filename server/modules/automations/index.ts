// Node-side Project Automations execution surface: shell precheck runner and idempotent session executor.
export { createAutomationsRoutes } from './automations.routes.js';
export type { AutomationsRoutesDependencies } from './automations.routes.js';
export {
  BoundedTailBuffer,
  DEFAULT_PRECHECK_TIMEOUT_SECONDS,
  MAX_PRECHECK_COMMAND_CHARS,
  MAX_PRECHECK_OUTPUT_BYTES,
  MAX_PRECHECK_TIMEOUT_SECONDS,
  MIN_PRECHECK_TIMEOUT_SECONDS,
  redactPrecheckSecrets,
  resolvePrecheckCwd,
  runAutomationPrecheck,
} from './services/precheck-runner.service.js';
export type {
  AutomationPrecheckRequest,
  AutomationPrecheckResponse,
  PrecheckRunnerDependencies,
  PrecheckTriggerSource,
} from './services/precheck-runner.service.js';
export {
  AUTOMATION_EXECUTION_MODES,
  executeAutomationRun,
} from './services/automation-executor.service.js';
export type {
  AutomationExecuteRequest,
  AutomationExecuteResponse,
  AutomationExecutionMode,
  AutomationExecutorDependencies,
} from './services/automation-executor.service.js';

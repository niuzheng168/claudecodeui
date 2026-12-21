export { mountWorkbenchShell } from '@/modules/workbench-shell/mountWorkbenchShell';
export { WorkbenchShellApp } from '@/modules/workbench-shell/WorkbenchShellApp';
export type { WorkbenchShellAppProps } from '@/modules/workbench-shell/WorkbenchShellApp';
export {
  buildActiveWorkspaceContext,
  collectAttentionSessionTargets,
  normalizeWorkbenchRuntime,
  resolveDefaultLaunchNodeId,
} from '@/modules/workbench-shell/runtimeConfig';
export type {
  ActiveWorkspaceContext,
  AttentionSessionTarget,
  NewSessionDirectoryChoice,
} from '@/modules/workbench-shell/runtimeConfig';
export {
  CreateProjectDialog,
  WorkbenchMessagesView,
} from '@/modules/workbench-shell/WorkbenchDialogs';
export type {
  CreateProjectDialogProps,
  WorkbenchMessagesViewProps,
} from '@/modules/workbench-shell/WorkbenchDialogs';
export {
  RetainedWorkspaceHost,
  SharedSessionInline,
} from '@/modules/workbench-shell/workspace';
export type {
  RetainedSlotLimits,
  RetainedWorkspaceHostProps,
  SharedSessionInlineProps,
} from '@/modules/workbench-shell/workspace';

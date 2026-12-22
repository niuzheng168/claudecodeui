export { RetainedWorkspaceHost } from '@/modules/workbench-shell/workspace/RetainedWorkspaceHost';
export type { RetainedWorkspaceHostProps } from '@/modules/workbench-shell/workspace/RetainedWorkspaceHost';
export { openNodeSettings } from '@/modules/workbench-shell/workspace/nodeSettings';
export {
  DEFAULT_DESKTOP_HARD_MAX,
  DEFAULT_DESKTOP_SOFT_MAX,
  DEFAULT_MOBILE_HARD_MAX,
  DEFAULT_MOBILE_SOFT_MAX,
  evictRetainedSlots,
  extractWorkspaceTarget,
  getDefaultSlotLimits,
} from '@/modules/workbench-shell/workspace/retainedSlots';
export type {
  ActiveWorkspaceTarget,
  EvictRetainedSlotsInput,
  RetainedSlotLimits,
  RetainedSlotRecord,
  WorkspaceRequest,
} from '@/modules/workbench-shell/workspace/retainedSlots';
export { SharedSessionInline } from '@/modules/workbench-shell/workspace/SharedSessionInline';
export type { SharedSessionInlineProps } from '@/modules/workbench-shell/workspace/SharedSessionInline';

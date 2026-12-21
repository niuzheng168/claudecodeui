export { SidebarMachineRow } from '@/modules/workbench-shell/sidebar/SidebarMachineRow';
export type { SidebarMachineRowProps } from '@/modules/workbench-shell/sidebar/SidebarMachineRow';
export { SidebarSessionRow } from '@/modules/workbench-shell/sidebar/SidebarSessionRow';
export type { SidebarSessionRowProps } from '@/modules/workbench-shell/sidebar/SidebarSessionRow';
export { WorkbenchSidebar } from '@/modules/workbench-shell/sidebar/WorkbenchSidebar';
export type {
  WorkbenchSidebarPrincipal,
  WorkbenchSidebarProps,
} from '@/modules/workbench-shell/sidebar/WorkbenchSidebar';
export {
  buildPinnedSessionForest,
  buildSidebarSessionForest,
  deriveSessionSidebarStatus,
  extractPinnedKeys,
  filterSharedGrants,
  getSessionDisplayTitle,
  getSessionTimeMs,
  isSessionRouteActive,
  isSidebarAttentionEqual,
  matchesSessionSearch,
  orderMachines,
  orderProjects,
  selectSidebarAttentionCounts,
  statusAriaLabel,
  toTimestampMs,
} from '@/modules/workbench-shell/sidebar/sidebarModel';
export type {
  SessionSidebarVisualState,
  SidebarAttentionCounts,
  SidebarBatchAction,
  SidebarSessionAction,
  SidebarTreeEntry,
  SidebarViewMode,
} from '@/modules/workbench-shell/sidebar/sidebarModel';

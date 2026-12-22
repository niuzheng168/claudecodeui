export { default as ProjectWorkspaceRoute } from '@/modules/project-workspace/ProjectWorkspaceRoute';
export { default as EmbeddedWorkspace } from '@/modules/project-workspace/EmbeddedWorkspace';
export type { EmbeddedWorkspaceProps, WorkspaceNavigation } from '@/modules/project-workspace/EmbeddedWorkspace';
// useOptionalProjectActions: used by the plugins module so plugin UIs can archive/delete projects through the host.
export { useOptionalProjectActions } from '@/modules/project-workspace/context/ProjectsStateContext';

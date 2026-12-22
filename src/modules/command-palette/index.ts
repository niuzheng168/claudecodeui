export { default as CommandPalette } from '@/modules/command-palette/CommandPalette';
export {
  PaletteOpsProvider,
  usePaletteOps,
  usePaletteOpsRegister,
} from '@/modules/command-palette/context/PaletteOpsContext';
// The unified shell's own palette searches the workspace on screen with these.
export { publishWorkspacePalette, useWorkspacePalette } from '@/modules/command-palette/workspacePalettes';
export type { WorkspacePalette } from '@/modules/command-palette/workspacePalettes';
export { WORKSPACE_TABS } from '@/modules/command-palette/workspaceTabs';
export { useBranchesSource } from '@/modules/command-palette/hooks/useBranchesSource';
export { useCommitsSource } from '@/modules/command-palette/hooks/useCommitsSource';
export { useFilesSource } from '@/modules/command-palette/hooks/useFilesSource';
export { useGitActions } from '@/modules/command-palette/hooks/useGitActions';
export { useSessionMessageSearch } from '@/modules/command-palette/hooks/useSessionMessageSearch';

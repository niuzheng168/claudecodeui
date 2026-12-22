import { useEffect } from 'react';

import { publishWorkspacePalette, usePaletteOps } from '@/modules/command-palette';
import { useProjectCommandState } from '@/modules/project-workspace/context/ProjectsStateContext';
import { useNodeTransport } from '@/shared/transport';

/** Rendered by ProjectWorkspaceShell instead of ProjectCommandPalette in the unified shell, whose one palette works in the workspace on screen. */
export default function ProjectPaletteSource() {
  const { selectedProject, openSettings, setActiveTab } = useProjectCommandState();
  const transport = useNodeTransport();
  const { openFile } = usePaletteOps();

  useEffect(() => publishWorkspacePalette({
    transport,
    project: selectedProject,
    showTab: setActiveTab,
    openFile,
    openSettings,
  }), [openFile, openSettings, selectedProject, setActiveTab, transport]);

  return null;
}

import { memo } from 'react';

import { useProjectSidebarState } from '@/modules/project-workspace/context/ProjectsStateContext';
import { WorkspaceSettingsDialog } from '@/modules/sidebar';

/** Rendered by ProjectWorkspaceShell where the sidebar, which otherwise hosts the settings dialog, is not shown. */
function ProjectSettingsRegion() {
  const { sidebarSharedProps } = useProjectSidebarState();
  const { projects, showSettings, settingsInitialTab, onCloseSettings } = sidebarSharedProps;

  if (!showSettings) return null;
  return (
    <WorkspaceSettingsDialog projects={projects} initialTab={settingsInitialTab} onClose={onCloseSettings} />
  );
}

export default memo(ProjectSettingsRegion);

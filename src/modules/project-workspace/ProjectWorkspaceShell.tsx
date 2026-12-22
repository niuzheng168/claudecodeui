import { memo } from 'react';

import ProjectEffects from '@/modules/project-workspace/controllers/ProjectEffects';
import type { ProjectWorkspaceShellProps } from '@/shared/types';
import ProjectCommandPalette from '@/modules/project-workspace/ProjectCommandPalette';
import ProjectMainRegion from '@/modules/project-workspace/ProjectMainRegion';
import ProjectPaletteSource from '@/modules/project-workspace/ProjectPaletteSource';
import ProjectQuickSettingsRegion from '@/modules/project-workspace/ProjectQuickSettingsRegion';
import ProjectSettingsRegion from '@/modules/project-workspace/ProjectSettingsRegion';
import ProjectSidebarRegion from '@/modules/project-workspace/ProjectSidebarRegion';

/** Rendered by ProjectWorkspaceRoute or EmbeddedWorkspace to lay out the workspace sidebar, main region and global overlays. */
function ProjectWorkspaceShell({
  isMobile,
  ws,
  sendMessage,
  navigate,
  embedded = false,
  showSidebar = !embedded,
  editorPersistenceScopeKey,
  onEditorDirtyStateChange,
  onEmbeddedMenuClick,
}: ProjectWorkspaceShellProps) {
  return (
    <div
      className={embedded ? 'relative flex h-full w-full bg-background' : 'fixed inset-0 flex bg-background'}
      style={embedded ? undefined : { bottom: 'var(--keyboard-height, 0px)' }}
    >
      <ProjectEffects navigate={navigate} />
      {showSidebar ? <ProjectSidebarRegion isMobile={isMobile} /> : <ProjectSettingsRegion />}

      <div className="flex min-w-0 flex-1 flex-col">
        <ProjectMainRegion
          isMobile={isMobile}
          ws={ws}
          sendMessage={sendMessage}
          navigate={navigate}
          embedded={embedded}
          editorPersistenceScopeKey={editorPersistenceScopeKey}
          onEditorDirtyStateChange={onEditorDirtyStateChange}
          onEmbeddedMenuClick={showSidebar ? undefined : onEmbeddedMenuClick}
        />
      </div>

      {embedded ? <ProjectPaletteSource /> : <ProjectCommandPalette />}
      {/* Last flex child on purpose: when pinned it docks to the right of the main region. */}
      <ProjectQuickSettingsRegion />
    </div>
  );
}

export default memo(ProjectWorkspaceShell);

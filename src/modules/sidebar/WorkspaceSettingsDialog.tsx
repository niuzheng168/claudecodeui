import { useMemo } from 'react';
import { createPortal } from 'react-dom';

import { Settings } from '@/modules/settings';
import { normalizeProjectForSettings } from '@/modules/sidebar/utils/sidebarProjectFormatting';
import { PageLayerProvider } from '@/shared/context/WorkspaceHostContext';
import type { Project, SettingsProject } from '@/shared/types';

type WorkspaceSettingsDialogProps = {
  projects: Project[];
  initialTab: string;
  onClose: () => void;
};

type TypedSettingsProps = {
  isOpen: boolean;
  onClose: () => void;
  projects: SettingsProject[];
  initialTab: string;
};

const SettingsComponent = Settings as (props: TypedSettingsProps) => JSX.Element;

/**
 * The machine's settings over the whole page. Rendered by SidebarModals, and by
 * project-workspace for a workspace the unified shell shows without its sidebar;
 * the shell also opens it from its other pages, while the workspace is hidden.
 */
export default function WorkspaceSettingsDialog({ projects, initialTab, onClose }: WorkspaceSettingsDialogProps) {
  // Settings expects project identity/path fields to be present for dropdown labels and local-scope MCP config.
  const settingsProjects = useMemo(
    () => projects.map(normalizeProjectForSettings),
    [projects],
  );

  return createPortal(
    <PageLayerProvider>
      <SettingsComponent isOpen onClose={onClose} projects={settingsProjects} initialTab={initialTab} />
    </PageLayerProvider>,
    document.body,
  );
}

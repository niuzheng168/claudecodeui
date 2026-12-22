import { useCallback, useEffect } from 'react';

import { usePaletteOpsRegister } from '@/modules/command-palette';
import { useWorkbenchOpenSession, useWorkbenchOpenSettings } from '@/shared/codeyWorkbench';
import { writeSelectedProvider } from '@/shared/selectedProvider';
import { useProjectEffectsState } from '@/modules/project-workspace/context/ProjectsStateContext';
import type { LLMProvider, ProjectWorkspaceShellProps } from '@/shared/types';
import { isUnifiedShell } from '@/shared/utils';

/** Headless controller rendered by ProjectWorkspaceShell to register palette operations and handle service-worker and Workbench navigation messages. */
export default function ProjectEffects({
  navigate,
}: Pick<ProjectWorkspaceShellProps, 'navigate'>) {
  const {
    openSettings,
    refreshProjectsSilently,
    setActiveTab,
    setSidebarOpen,
  } = useProjectEffectsState();

  usePaletteOpsRegister({
    openSettings,
    refreshProjects: refreshProjectsSilently,
  });

  useEffect(() => {
    // The unified shell opens a clicked notification itself: only it knows which machine sent it.
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator) || isUnifiedShell()) {
      return undefined;
    }

    const handleServiceWorkerMessage = (event: MessageEvent) => {
      const message = event.data;
      if (!message || message.type !== 'notification:navigate') {
        return;
      }

      if (typeof message.provider === 'string' && message.provider.trim()) {
        writeSelectedProvider(message.provider as LLMProvider);
      }

      setActiveTab('chat');
      setSidebarOpen(false);
      void refreshProjectsSilently();

      if (typeof message.sessionId === 'string' && message.sessionId) {
        navigate(`/session/${message.sessionId}`);
        return;
      }

      navigate('/');
    };

    navigator.serviceWorker.addEventListener('message', handleServiceWorkerMessage);

    return () => {
      navigator.serviceWorker.removeEventListener('message', handleServiceWorkerMessage);
    };
  }, [navigate, refreshProjectsSilently, setActiveTab, setSidebarOpen]);

  // The Codey Workbench lists the sessions itself and switches this workspace between them.
  const handleWorkbenchOpenSession = useCallback((sessionId: string, delivery?: boolean) => {
    // WorkspaceMain opens the delivery map once the session is the selected one.
    if (!delivery) setActiveTab('chat');
    navigate(`/session/${encodeURIComponent(sessionId)}`);
  }, [navigate, setActiveTab]);

  useWorkbenchOpenSession(handleWorkbenchOpenSession);
  useWorkbenchOpenSettings(openSettings);

  return null;
}

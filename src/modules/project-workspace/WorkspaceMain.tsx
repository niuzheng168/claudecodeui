import React, { useCallback, useEffect, useMemo, useRef, type Dispatch, type SetStateAction, useState } from 'react';

import { ChatInterface, SideChatPanel, useSideChat } from '@/modules/chat';
import { DeliveryMap, PlanRunNotice, useSessionPullRequests } from '@/modules/delivery-map';
import { ProjectFileTree } from '@/modules/file-tree';
import { StandaloneShell } from '@/modules/standalone-shell';
import { GitPanel } from '@/modules/git-panel';
import { PluginTabContent } from '@/modules/plugins';
import { BrowserUsePanel, useBrowserUseEnabled } from '@/modules/browser-use';
import { usePaletteOpsRegister } from '@/modules/command-palette';
import { TaskMasterPanel, useTaskMasterProjectSync, useTasksSettings } from '@/modules/task-master';
import type { AppTab, DirectoryRevealRequest, PermissionMode, Project, ProjectSession, SessionEstablishedContext, SessionNavigationOptions, SettingsMainTab } from '@/shared/types';
import { useUiPreferences } from '@/shared/context/UiPreferencesContext';
import { useSessionActivityState } from '@/shared/context/SessionProtectionContext';
import { useNodeTransport } from '@/shared/transport';
import { useFileOpenResolver } from '@/modules/project-workspace/hooks/useFileOpenResolver';
import { EditorSidebar, useEditorSidebar } from '@/modules/code-editor';
import type { EditorFileClient } from '@/modules/code-editor';
import WorkspaceHeader from '@/modules/project-workspace/WorkspaceHeader';
import WorkspaceStateView from '@/modules/project-workspace/WorkspaceStateView';
import WorkspaceErrorBoundary from '@/modules/project-workspace/WorkspaceErrorBoundary';
import { clearWorkbenchDeliveryRequest, useWorkbenchDeliveryRequest, useWorkbenchPageReady } from '@/shared/codeyWorkbench';

type WorkspaceMainProps = {
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  activeTab: AppTab;
  setActiveTab: Dispatch<SetStateAction<AppTab>>;
  ws: WebSocket | null;
  sendMessage: (message: unknown) => void;
  isMobile: boolean;
  onMenuClick: () => void;
  isLoading: boolean;
  onNavigateToSession: (targetSessionId: string, options?: SessionNavigationOptions) => void;
  onSessionEstablished: (sessionId: string, context: SessionEstablishedContext) => void;
  onShowSettings: (tab?: SettingsMainTab) => void;
  externalMessageUpdate: number;
  newSessionTrigger: number;
  /** Switches the app to another project — used by the git panel's Worktrees view. */
  onProjectSelect: (project: Project) => void;
  /** Silently re-syncs the sidebar project list after worktree projects change. */
  onProjectsRefresh: () => void;
  /** Persists a new title for a session; resolves false when the backend refuses it. Used by the header's inline rename. */
  onRenameSession: (sessionId: string, summary: string) => Promise<boolean>;
  /** Clears desktopOwned locally after detaching an Antigravity Desktop session in place. */
  onSessionDetachDesktop?: (sessionId: string) => void;
  /** Optional explicit persistence scope key forwarded from Unified React Shell. */
  editorPersistenceScopeKey?: string | null;
  /** Reports dirty editor tab transitions back to RetainedWorkspaceHost. */
  onEditorDirtyStateChange?: (hasDirtyTabs: boolean) => void;
};

/** Tells the Codey Workbench the workspace is drawn, past its loading screen, so a frame it kept out of sight can be shown. */
function WorkbenchReadyMark() {
  useWorkbenchPageReady();
  return null;
}

/** Rendered by ProjectMainRegion to show the selected project's active tab: chat, the session's delivery map, files, shell, git, tasks, browser or a plugin. */
function WorkspaceMain({
  selectedProject,
  selectedSession,
  activeTab,
  setActiveTab,
  ws,
  sendMessage,
  isMobile,
  onMenuClick,
  isLoading,
  onNavigateToSession,
  onSessionEstablished,
  onShowSettings,
  externalMessageUpdate,
  newSessionTrigger,
  onProjectSelect,
  onProjectsRefresh,
  onRenameSession,
  onSessionDetachDesktop,
  editorPersistenceScopeKey,
  onEditorDirtyStateChange,
}: WorkspaceMainProps) {
  const preferences = useUiPreferences();
  const { showRawParameters, showThinking, sendByCtrlEnter } = preferences;
  const transport = useNodeTransport();

  const { tasksEnabled, isTaskMasterInstalled } = useTasksSettings();
  const browserUseEnabled = useBrowserUseEnabled();
  const sessionState = useSessionActivityState(selectedSession?.id);
  // Loaded once for the delivery map, its tab and the background-work menu.
  const pullRequests = useSessionPullRequests(selectedSession?.id ?? null);

  useTaskMasterProjectSync(selectedProject);
  // The folder an in-chat `path/` reference asked to reveal. Held as an object
  // so that re-clicking the same folder is a new request the tree acts on.
  const [revealDirectory, setRevealDirectory] = useState<DirectoryRevealRequest | null>(null);

  const shouldShowTasksTab = Boolean(tasksEnabled && isTaskMasterInstalled);
  const shouldShowBrowserTab = browserUseEnabled;

  // Main chat's active permission mode and forking capability, tracked so Side Chat
  // inherits the exact current permission mode and header trigger stays accurate.
  const mainPermissionModeRef = useRef<PermissionMode>('default');
  const [supportsSideChat, setSupportsSideChat] = useState(false);

  const handleMainPermissionModeChange = useCallback((mode: PermissionMode) => {
    mainPermissionModeRef.current = mode;
  }, []);

  const {
    activeSideChat,
    isSideChatVisible,
    isOpening: isSideChatOpening,
    openError: sideChatOpenError,
    quotedSnippet: sideChatQuotedSnippet,
    focusRequest: sideChatFocusRequest,
    panelWidth: sideChatPanelWidth,
    resizeHandleRef: sideChatResizeHandleRef,
    openSideChat,
    closeSideChat,
    toggleSideChat,
    clearQuotedSnippet: clearSideChatQuotedSnippet,
    handleResizeStart: handleSideChatResizeStart,
  } = useSideChat({
    selectedSession,
    mainPermissionModeRef,
    isMobile,
    sendMessage,
  });

  const handleAskSelectionInSideChat = useCallback((selectedText: string) => {
    void openSideChat(selectedText);
  }, [openSideChat]);

  const handleRetryOpenSideChat = useCallback(() => {
    void openSideChat(sideChatQuotedSnippet ?? undefined);
  }, [openSideChat, sideChatQuotedSnippet]);

  const editorFileClient = useMemo<EditorFileClient | undefined>(() => {
    if (transport.nodeId === 'standalone') {
      return undefined;
    }
    return {
      readFile: (scope, filePath, signal) =>
        transport.api.readFile(scope.projectId, filePath, {
          apiBasePath: scope.fileApiBasePath,
          ...(signal ? { signal } : {}),
        }),
      saveFile: (scope, filePath, content) =>
        transport.api.saveFile(scope.projectId, filePath, content, {
          apiBasePath: scope.fileApiBasePath,
        }),
      readFileBlob: (scope, filePath, signal) =>
        transport.api.readFileBlob(scope.projectId, filePath, {
          apiBasePath: scope.fileApiBasePath,
          ...(signal ? { signal } : {}),
        }),
    };
  }, [transport]);

  const {
    tabsController,
    editorWidth,
    editorExpanded,
    hasManualWidth,
    resizeHandleRef,
    handleFileOpen,
    handleAllTabsClosed,
    handleToggleEditorExpand,
    handleResizeStart,
  } = useEditorSidebar({
    selectedProject,
    isMobile,
    persistenceScopeKey: editorPersistenceScopeKey,
    fileClient: editorFileClient,
    onDirtyStateChange: onEditorDirtyStateChange,
  });

  // Avoid docking EditorSidebar and SideChatPanel side-by-side simultaneously on desktop:
  // opening a file in the editor closes the editor-competing side chat only when needed,
  // and opening Side Chat closes an expanded editor so the drawer is always visible.
  const handleToggleSideChat = useCallback(() => {
    if (!isSideChatVisible && editorExpanded) {
      handleToggleEditorExpand();
    }
    toggleSideChat();
  }, [editorExpanded, handleToggleEditorExpand, isSideChatVisible, toggleSideChat]);

  // Resolves bare/partial file references (e.g. links inside chat messages) to
  // real project files before opening them in the in-app editor.
  const openResolvedChatFile = useCallback(
    (filePath: string, diffInfo?: any, line?: number | null, col?: number | null) => {
      handleFileOpen(filePath, diffInfo ?? null, line ?? null, undefined, {
        col: col ?? null,
        preview: true,
      });
    },
    [handleFileOpen],
  );
  const resolvedFileOpen = useFileOpenResolver(selectedProject, openResolvedChatFile);

  const openProjectFile = useCallback(
    (path: string, project: Project, options?: { preview?: boolean }) => {
      handleFileOpen(path, null, null, project, {
        preview: options?.preview ?? true,
      });
    },
    [handleFileOpen],
  );

  const handleProjectFileRenamed = useCallback(
    (oldPath: string, newPath: string, project: Project) => {
      tabsController.notifyFileRenamed(oldPath, newPath, {
        projectId: project.projectId,
        fileApiBasePath: project.fileApiBasePath,
      });
    },
    [tabsController],
  );

  const handleProjectFileDeleted = useCallback(
    (filePath: string, project: Project) => {
      tabsController.notifyFileDeleted(filePath, {
        projectId: project.projectId,
        fileApiBasePath: project.fileApiBasePath,
      });
    },
    [tabsController],
  );

  useEffect(() => {
    if (!shouldShowTasksTab && activeTab === 'tasks') {
      setActiveTab('chat');
    }
  }, [shouldShowTasksTab, activeTab, setActiveTab]);

  useEffect(() => {
    if (!shouldShowBrowserTab && activeTab === 'browser') {
      setActiveTab('chat');
    }
  }, [shouldShowBrowserTab, activeTab, setActiveTab]);

  // The step of a PR the Workbench's project page asked to see, for the session it is about.
  const requested = useWorkbenchDeliveryRequest();
  const deliveryRequest = requested && requested.sessionId === selectedSession?.id ? requested : null;

  // The delivery map is one session's: opening another shows its chat, not an empty map.
  const mappedSessionIdRef = useRef<string | null>(null);
  const selectedSessionId = selectedSession?.id ?? null;
  useEffect(() => {
    const previous = mappedSessionIdRef.current;
    mappedSessionIdRef.current = selectedSessionId;
    if (deliveryRequest) {
      setActiveTab('delivery');
      return;
    }
    if (activeTab === 'delivery' && !isLoading && (!selectedSessionId || (previous && previous !== selectedSessionId))) {
      setActiveTab('chat');
    }
  }, [activeTab, deliveryRequest, isLoading, selectedSessionId, setActiveTab]);

  // Stable so React.memo(ChatInterface) can bail out: an inline arrow here made
  // every WorkspaceMain render re-render the whole chat tree, including during
  // an editor-divider drag.
  const showAllTasks = useCallback(() => {
    setActiveTab('tasks');
  }, [setActiveTab]);

  const openFile = useCallback((filePath: string) => {
    if (handleFileOpen(filePath, null, null, undefined, { preview: false })) {
      setActiveTab('files');
    }
  }, [handleFileOpen, setActiveTab]);

  // Opens the editor side panel in place, keeping the current tab (e.g. chat).
  const openFileInEditor = useCallback(
    (filePath: string, line?: number | null, col?: number | null) => {
      resolvedFileOpen(filePath, undefined, line, col);
    },
    [resolvedFileOpen],
  );

  // Directories cannot be read as text: reveal them in the file tree instead.
  const openDirectory = useCallback((directoryPath: string) => {
    setActiveTab('files');
    setRevealDirectory({ path: directoryPath });
  }, [setActiveTab]);

  // Stable arguments keep usePaletteOpsRegister's effect from tearing down and
  // rewriting the whole palette registry on every render.
  usePaletteOpsRegister({ openFile, openFileInEditor, openDirectory });

  if (isLoading) {
    return <WorkspaceStateView mode="loading" isMobile={isMobile} onMenuClick={onMenuClick} />;
  }

  if (!selectedProject) {
    return (
      <>
        <WorkbenchReadyMark />
        <WorkspaceStateView mode="empty" isMobile={isMobile} onMenuClick={onMenuClick} />
      </>
    );
  }

  return (
    <div className="flex h-full flex-col">
      <WorkbenchReadyMark />
      <WorkspaceHeader
        activeTab={activeTab}
        setActiveTab={setActiveTab}
        selectedProject={selectedProject}
        selectedSession={selectedSession}
        sessionState={sessionState}
        shouldShowTasksTab={shouldShowTasksTab}
        shouldShowBrowserTab={shouldShowBrowserTab}
        isMobile={isMobile}
        onMenuClick={onMenuClick}
        onRenameSession={onRenameSession}
        canOpenSideChat={Boolean(selectedSession && supportsSideChat && activeTab === 'chat')}
        isSideChatOpen={isSideChatVisible}
        onToggleSideChat={handleToggleSideChat}
        pullRequests={pullRequests}
        onOpenSession={onNavigateToSession}
      />

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div className={`flex min-h-0 min-w-[200px] flex-col overflow-hidden ${editorExpanded ? 'hidden' : ''} flex-1`}>
          <div className={`h-full flex-col ${activeTab === 'chat' ? 'flex' : 'hidden'}`}>
            {activeTab === 'chat' && selectedSession && (
              <PlanRunNotice sessionId={selectedSession.id} state={pullRequests} onOpenMap={() => setActiveTab('delivery')} />
            )}
            <div className="min-h-0 flex-1">
              <WorkspaceErrorBoundary showDetails>
                <ChatInterface
                  isActive={activeTab === 'chat'}
                  selectedProject={selectedProject}
                  selectedSession={selectedSession}
                  ws={ws}
                  sendMessage={sendMessage}
                  onFileOpen={handleFileOpen}
                  onNavigateToSession={onNavigateToSession}
                  onSessionEstablished={onSessionEstablished}
                  onShowSettings={onShowSettings}
                  showRawParameters={showRawParameters}
                  showThinking={showThinking}
                  sendByCtrlEnter={sendByCtrlEnter}
                  externalMessageUpdate={externalMessageUpdate}
                  newSessionTrigger={newSessionTrigger}
                  onShowAllTasks={tasksEnabled ? showAllTasks : null}
                  excludedSessionId={activeSideChat?.session.id ?? null}
                  onPermissionModeChange={handleMainPermissionModeChange}
                  onSupportsSideChatChange={setSupportsSideChat}
                  onAskSelectionInSideChat={handleAskSelectionInSideChat}
                  onSessionDetachDesktop={onSessionDetachDesktop}
                />
              </WorkspaceErrorBoundary>
            </div>
          </div>

          {activeTab === 'delivery' && selectedSession && (
            <div className="h-full overflow-hidden">
              <DeliveryMap
                key={selectedSession.id}
                sessionId={selectedSession.id}
                state={pullRequests}
                onOpenSession={onNavigateToSession}
                request={deliveryRequest}
                onRequestShown={clearWorkbenchDeliveryRequest}
              />
            </div>
          )}

          {activeTab === 'files' && (
            <div className="h-full overflow-hidden">
              <ProjectFileTree
                selectedProject={selectedProject}
                sessionId={selectedSession?.id}
                onFileOpen={openProjectFile}
                onFileRenamed={handleProjectFileRenamed}
                onFileDeleted={handleProjectFileDeleted}
                revealDirectory={revealDirectory}
              />
            </div>
          )}

          {activeTab === 'shell' && (
            <div className="h-full w-full overflow-hidden">
              <StandaloneShell
                project={selectedProject}
                session={selectedSession}
                showHeader={false}
                isActive={activeTab === 'shell'}
              />
            </div>
          )}

          {activeTab === 'git' && (
            <div className="h-full overflow-hidden">
              <GitPanel
                selectedProject={selectedProject}
                isMobile={isMobile}
                onFileOpen={handleFileOpen}
                onProjectSelect={onProjectSelect}
                onProjectsRefresh={onProjectsRefresh}
              />
            </div>
          )}

          {shouldShowTasksTab && <TaskMasterPanel isVisible={activeTab === 'tasks'} />}

          {shouldShowBrowserTab && activeTab === 'browser' && (
            <div className="h-full overflow-hidden">
              <BrowserUsePanel isVisible={activeTab === 'browser'} onShowSettings={onShowSettings} />
            </div>
          )}

          {activeTab.startsWith('plugin:') && (
            <div className="h-full overflow-hidden">
              <PluginTabContent
                pluginName={activeTab.replace('plugin:', '')}
                selectedProject={selectedProject}
                selectedSession={selectedSession}
              />
            </div>
          )}
        </div>

        <EditorSidebar
          controller={tabsController}
          isMobile={isMobile}
          editorExpanded={editorExpanded}
          editorWidth={editorWidth}
          hasManualWidth={hasManualWidth}
          resizeHandleRef={resizeHandleRef}
          onResizeStart={handleResizeStart}
          onToggleEditorExpand={handleToggleEditorExpand}
          onAllTabsClosed={handleAllTabsClosed}
          projectPath={selectedProject.path}
          fillSpace={activeTab === 'files'}
        />

        {activeTab === 'chat' && !editorExpanded && (
          <SideChatPanel
            activeSideChat={activeSideChat}
            isVisible={isSideChatVisible}
            isOpening={isSideChatOpening}
            openError={sideChatOpenError}
            selectedProject={selectedProject}
            ws={ws}
            sendMessage={sendMessage}
            isMobile={isMobile}
            panelWidth={sideChatPanelWidth}
            resizeHandleRef={sideChatResizeHandleRef}
            onResizeStart={handleSideChatResizeStart}
            onClose={closeSideChat}
            onRetry={handleRetryOpenSideChat}
            onFileOpen={handleFileOpen}
            onShowSettings={onShowSettings}
            showRawParameters={showRawParameters}
            showThinking={showThinking}
            sendByCtrlEnter={sendByCtrlEnter}
            quotedSnippet={sideChatQuotedSnippet}
            onClearQuotedSnippet={clearSideChatQuotedSnippet}
            focusRequest={sideChatFocusRequest}
          />
        )}
      </div>
    </div>
  );
}

export default React.memo(WorkspaceMain);

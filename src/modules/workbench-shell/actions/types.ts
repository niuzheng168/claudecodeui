import type { SharedGrantPayload, GrantPreviews } from '@/modules/workbench-shell/api/portalApi';
import type {
  NotifyFn,
  WorkbenchDialog,
  WorkbenchOverviewTab,
  WorkbenchProject,
  WorkbenchProjectTab,
  WorkbenchRoute,
  WorkbenchSharedGrant,
} from '@/modules/workbench-shell/store';

export type NavigateActionOptions = { replace?: boolean };

/** A step of a pull request on the session's 全面贯彻 page. */
export type DeliveryStepTarget = { prUrl: string; step: string };

export type ProjectDirectoryRef = { nodeId: string; path: string; worktrees?: string[] };

export type NewSessionTarget =
  /** In one of the project's directories or a new task folder; its page offers the others. */
  | { projectId: string }
  /** In a repository's main checkout; its page offers the worktrees. */
  | { repositoryKey: string }
  /** In exactly this directory. */
  | { nodeId: string; path: string; projectId?: string };

export type SessionIdLookup = { id: string } | { error: string };

/**
 * Everything the Workbench does, for its panels, menus and dialogs. Sessions
 * are named by their key (`nodeId/sessionId`). An action says what it did or
 * why it could not in a notice, with an undo where there is one, and shows the
 * change at once; only the ones a dialog waits for throw, for the dialog to say so.
 */
export type WorkbenchActions = {
  notify: NotifyFn;

  // -- going somewhere
  navigate: (route: WorkbenchRoute, options?: NavigateActionOptions) => void;
  /** Opens a session's chat or, with `step`, its 全面贯彻 page at a step of a pull request. */
  openSession: (nodeId: string, sessionId: string, options?: { step?: DeliveryStepTarget; replace?: boolean }) => void;
  /** A machine's whole workspace with its own sidebar; pressed again while it is on screen, back to the overview. */
  openMachine: (nodeId: string) => void;
  /** A project's page, `null` for the sessions in no project. */
  openProject: (projectId: string | null, tab?: WorkbenchProjectTab) => void;
  openOverview: (tab?: WorkbenchOverviewTab) => void;
  /** The page of a session shared to read and chat in, else the dialog that messages it. */
  openShared: (grant: WorkbenchSharedGrant) => void;
  startNewSession: (target: NewSessionTarget) => Promise<void>;
  openDialog: (dialog: WorkbenchDialog) => void;
  closeDialog: () => void;
  /** Reloads the page where it stands. */
  reloadPage: () => void;
  logout: () => Promise<void>;

  // -- lists
  /** Asks one machine, or every machine, to rescan its transcripts. */
  rescan: (nodeId?: string) => Promise<void>;
  /** Brings the next page of these directories, those that have one. */
  loadMore: (sources: ReadonlyArray<{ nodeId: string; nodeProjectId: string }>) => Promise<void>;
  toggleCollapsed: (key: string, collapsed?: boolean) => void;
  /** Keeps a list in the order it was dragged into; `ids` null when nothing moved. */
  saveOrder: (list: string, ids: readonly string[] | null) => Promise<void>;

  // -- sessions
  /** Throws. */
  renameSession: (key: string, title: string) => Promise<void>;
  /** The provider's own id, what `claude --resume` or `codex resume` takes. */
  readProviderSessionId: (key: string) => Promise<SessionIdLookup>;
  forkSession: (key: string) => Promise<void>;
  /** Out from under its parent session. */
  detachSession: (key: string) => Promise<void>;
  /** From the provider's desktop app. */
  detachDesktopSession: (key: string) => Promise<void>;
  /** With the sessions under them and their copies on other machines; resolves to the keys that were not archived. */
  archiveSessions: (keys: readonly string[], options?: { withoutMemory?: boolean }) => Promise<readonly string[]>;
  /** The keys among these a machine is still answering in. */
  runningSessions: (keys: readonly string[]) => Promise<ReadonlySet<string>>;
  /** For good; ask first. Resolves to the keys that were not deleted. Throws when a single one fails. */
  deleteSessions: (keys: readonly string[]) => Promise<readonly string[]>;
  markRead: (keys: readonly string[]) => void;
  /** Pins sessions first, each with those under it. */
  pinSessions: (keys: readonly string[]) => Promise<void>;
  /** Unpins sessions with the trees they show in. */
  unpinSessions: (keys: readonly string[]) => Promise<void>;
  /** A session dropped among the pinned ones. */
  dropPin: (key: string, anchor: { before?: string; after?: string }) => Promise<void>;
  /** The pin that holds a session in 置顶: itself or the one it is under; null when it is not there. */
  pinnedBy: (key: string) => string | null;
  unwatchSession: (key: string) => Promise<void>;
  rewatchSession: (key: string) => Promise<void>;
  /** The unwatched sessions that keep one out of the user's watch: itself, or the ones it is under. */
  unwatchedAbove: (key: string) => readonly string[];
  /** Into a project, or (`null`) out of every project; resolves to false when it failed. */
  moveSessions: (keys: readonly string[], projectId: string | null) => Promise<boolean>;
  /** Loaded sessions under one, on its machine. */
  descendantsOf: (key: string) => readonly string[];
  /** Reads a session no listing has, so its menu can open; null with a notice when it is archived or gone. */
  loadSession: (key: string) => Promise<boolean>;

  // -- projects
  reloadProjects: () => Promise<void>;
  /** Creates (`projectId` null) or changes a project; throws. */
  saveProject: (projectId: string | null, changes: Record<string, unknown>) => Promise<WorkbenchProject | null>;
  /** Throws. */
  deleteProject: (projectId: string) => Promise<void>;
  /** With the repository's worktrees found on its machine; `warning` says when they could not be. Throws. */
  discoverDirectory: (directory: ProjectDirectoryRef) => Promise<{ directories: ProjectDirectoryRef[]; warning: string }>;
  /** Throws; `isCurrent` false once the dialog that asked is closed. */
  addProjectDirectory: (
    projectId: string,
    directory: ProjectDirectoryRef,
    options?: { name?: string; discover?: boolean; isCurrent?: () => boolean },
  ) => Promise<void>;
  removeProjectDirectory: (projectId: string, directory: ProjectDirectoryRef) => Promise<void>;

  // -- other users
  reloadInbox: () => Promise<void>;
  /** Passes a message on or declines it; resolves to why it did not reach the agent, empty when it did. */
  respondToMessage: (messageId: string, accept: boolean) => Promise<string>;
  reloadShared: () => Promise<void>;
  /** Throws. */
  readSessionGrants: (address: string) => Promise<WorkbenchSharedGrant[]>;
  /** Throws. */
  shareSession: (payload: SharedGrantPayload) => Promise<void>;
  /** Throws. */
  setGrantPreviews: (grantId: string, previews: GrantPreviews | null) => Promise<void>;
  /** Throws. */
  revokeGrant: (grantId: string) => Promise<void>;
};

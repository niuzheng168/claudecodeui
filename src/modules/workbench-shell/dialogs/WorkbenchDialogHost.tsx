import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import { AddDirectoryDialog } from '@/modules/workbench-shell/dialogs/AddDirectoryDialog';
import { DeleteSessionsDialog } from '@/modules/workbench-shell/dialogs/DeleteSessionsDialog';
import { InboxDialog } from '@/modules/workbench-shell/dialogs/InboxDialog';
import { MoveSessionsDialog } from '@/modules/workbench-shell/dialogs/MoveSessionsDialog';
import { ProjectDialog } from '@/modules/workbench-shell/dialogs/ProjectDialog';
import { RenameSessionDialog } from '@/modules/workbench-shell/dialogs/RenameSessionDialog';
import { SessionSummariesDialog } from '@/modules/workbench-shell/dialogs/SessionSummariesDialog';
import { SharedMessageDialog } from '@/modules/workbench-shell/dialogs/SharedMessageDialog';
import { ShareSessionDialog } from '@/modules/workbench-shell/dialogs/ShareSessionDialog';
import { useWorkbenchKey } from '@/modules/workbench-shell/store';

/**
 * The dialog `actions.openDialog` asked for. Each starts afresh when another
 * takes its place. Used by the app root, inside the providers of the store,
 * the actions and the machines' transports.
 */
export function WorkbenchDialogHost({ portalApi }: { portalApi: PortalApiClient }) {
  const dialog = useWorkbenchKey('dialog');
  switch (dialog?.kind) {
    case 'rename':
      return <RenameSessionDialog key={dialog.key} sessionKey={dialog.key} />;
    case 'move':
      return <MoveSessionsDialog key={dialog.keys.join()} sessionKeys={dialog.keys} onMoved={dialog.onMoved} />;
    case 'delete':
      return <DeleteSessionsDialog key={dialog.keys.join()} sessionKeys={dialog.keys} onDone={dialog.onDone} />;
    case 'share':
      return (
        <ShareSessionDialog
          key={`${dialog.nodeId}/${dialog.sessionId}`}
          nodeId={dialog.nodeId}
          sessionId={dialog.sessionId}
          title={dialog.title}
        />
      );
    case 'project':
      return <ProjectDialog key={dialog.projectId} projectId={dialog.projectId} />;
    case 'add-directory':
      return <AddDirectoryDialog key={dialog.repositoryKey} repositoryKey={dialog.repositoryKey} />;
    case 'inbox':
      return <InboxDialog />;
    case 'shared-message':
      return <SharedMessageDialog key={dialog.grantId} grantId={dialog.grantId} portalApi={portalApi} />;
    case 'summaries':
      return (
        <SessionSummariesDialog
          key={`${dialog.nodeId}/${dialog.sessionId}`}
          nodeId={dialog.nodeId}
          sessionId={dialog.sessionId}
          portalApi={portalApi}
        />
      );
    default:
      return null;
  }
}

import { useState } from 'react';

import { useWorkbenchActions } from '@/modules/workbench-shell/actions';
import { DialogFrame, DialogHint } from '@/modules/workbench-shell/dialogs/DialogFrame';
import { SessionNames } from '@/modules/workbench-shell/dialogs/SessionNames';
import { useSessionInfos } from '@/modules/workbench-shell/dialogs/sessionInfo';
import { useWorkbenchKey } from '@/modules/workbench-shell/store';
import { Button } from '@/shared/ui';

const NO_PROJECT = '';

type MoveSessionsDialogProps = {
  sessionKeys: readonly string[];
  onMoved?: () => void;
};

/** 移到…: moving sessions where dragging is not possible or not convenient, or several at once. */
export function MoveSessionsDialog({ sessionKeys, onMoved }: MoveSessionsDialogProps) {
  const { closeDialog, moveSessions } = useWorkbenchActions();
  const projectIds = useWorkbenchKey('projectIds');
  const projectsById = useWorkbenchKey('projectsById');
  const sessions = useSessionInfos(sessionKeys);
  const owners = new Set(sessions.map((session) => session.projectId ?? NO_PROJECT));
  // Sessions from different projects start with nothing chosen, so 移动 cannot quietly mean "no project".
  const current = owners.size === 1 ? [...owners][0] : null;
  // The project picked, NO_PROJECT for none.
  const [target, setTarget] = useState<string | null>(current);
  const single = sessions.length === 1 ? sessions[0] : null;

  const move = async () => {
    if (target === null) return;
    closeDialog();
    if (await moveSessions(sessionKeys, target || null)) onMoved?.();
  };

  const choices: ReadonlyArray<readonly [string, string]> = [
    ...projectIds.map((id) => [id, projectsById[id]?.name ?? id] as const),
    [NO_PROJECT, '不属于任何项目'],
  ];
  return (
    <DialogFrame
      title={single ? `把「${single.title}」移到` : `把 ${sessions.length} 个会话移到`}
      onClose={closeDialog}
      onSubmit={() => void move()}
      footer={(
        <>
          <Button type="button" variant="outline" size="sm" onClick={closeDialog}>取消</Button>
          <Button type="submit" size="sm" disabled={target === null}>移动</Button>
        </>
      )}
    >
      {single ? <DialogHint>{single.place}</DialogHint> : <SessionNames sessions={sessions} />}
      <div className="max-h-80 space-y-1.5 overflow-y-auto" role="radiogroup" aria-label="项目">
        {choices.map(([id, name]) => (
          <label key={id} className="flex items-center gap-2">
            <input type="radio" name="target" value={id} checked={id === target} onChange={() => setTarget(id)} />
            <span className="min-w-0 break-words">{id === current ? `${name}（现在）` : name}</span>
          </label>
        ))}
      </div>
    </DialogFrame>
  );
}

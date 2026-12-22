import { useEffect, useState } from 'react';

import { useWorkbenchActions } from '@/modules/workbench-shell/actions';
import { DialogFrame, DialogHint } from '@/modules/workbench-shell/dialogs/DialogFrame';
import { SessionNames } from '@/modules/workbench-shell/dialogs/SessionNames';
import { useSessionInfos } from '@/modules/workbench-shell/dialogs/sessionInfo';
import { useDialogTask } from '@/modules/workbench-shell/dialogs/useDialogTask';
import { Button } from '@/shared/ui';

const NONE_RUNNING: ReadonlySet<string> = new Set();

type DeleteSessionsDialogProps = {
  sessionKeys: readonly string[];
  /** Gets the sessions that are still there: running, or failed. */
  onDone?: (left: readonly string[]) => void;
};

/** 永久删除 one session or the ticked ones, after asking; sessions still running are left alone. */
export function DeleteSessionsDialog({ sessionKeys, onDone }: DeleteSessionsDialogProps) {
  const { closeDialog, deleteSessions, runningSessions } = useWorkbenchActions();
  const sessions = useSessionInfos(sessionKeys);
  const task = useDialogTask();
  // The sessions a machine still answers in; null until the machines said so, and nothing is deleted before.
  const [running, setRunning] = useState<ReadonlySet<string> | null>(null);

  useEffect(() => {
    let isCurrent = true;
    // A machine that does not answer is not known to be busy.
    void runningSessions(sessionKeys).catch(() => NONE_RUNNING).then((busy) => {
      if (isCurrent) setRunning(busy);
    });
    return () => {
      isCurrent = false;
    };
  }, [runningSessions, sessionKeys]);

  const single = sessions.length === 1 ? sessions[0] : null;
  const idle = sessionKeys.filter((key) => !running?.has(key));
  const skipped = sessionKeys.length - idle.length;

  const remove = async () => {
    let left: readonly string[] = [];
    const isDone = await task.run(async () => {
      left = await deleteSessions(sessionKeys);
    });
    if (!isDone) return;
    closeDialog();
    onDone?.(left);
  };

  const runningText = () => {
    if (!skipped) return '';
    if (single) return '这个会话正在运行。等它停下来再删除。';
    return idle.length ? `其中 ${skipped} 个正在运行，不会删除。` : '这些会话都在运行。等它们停下来再删除。';
  };
  const removeLabel = () => {
    if (single) return '永久删除';
    if (task.isBusy) return '正在删除…';
    return skipped ? `永久删除 ${idle.length} 个` : '永久删除';
  };

  return (
    <DialogFrame
      title={single ? `永久删除「${single.title}」？` : `永久删除 ${sessions.length} 个会话？`}
      onClose={closeDialog}
      error={task.error}
      footer={(
        <>
          <Button type="button" variant="outline" size="sm" onClick={closeDialog}>取消</Button>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            disabled={!running || !idle.length || task.isBusy}
            onClick={() => void remove()}
          >
            {removeLabel()}
          </Button>
        </>
      )}
    >
      {single ? <DialogHint>{single.place}</DialogHint> : <SessionNames sessions={sessions} />}
      <p>
        {single
          ? '会同时删掉会话的记录文件，无法撤销。只想移出列表的话，用“归档”。'
          : '会同时删掉这些会话的记录文件，无法撤销。只想移出列表的话，用“归档”。'}
      </p>
      {runningText() && <DialogHint>{runningText()}</DialogHint>}
    </DialogFrame>
  );
}

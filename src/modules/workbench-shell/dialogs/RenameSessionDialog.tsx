import { useState } from 'react';

import { useWorkbenchActions } from '@/modules/workbench-shell/actions';
import { DialogField, DialogFrame, DialogHint } from '@/modules/workbench-shell/dialogs/DialogFrame';
import { useSessionInfos } from '@/modules/workbench-shell/dialogs/sessionInfo';
import { useDialogTask } from '@/modules/workbench-shell/dialogs/useDialogTask';
import { Button, Input } from '@/shared/ui';

/** 重命名会话, from a session's menu. */
export function RenameSessionDialog({ sessionKey }: { sessionKey: string }) {
  const { closeDialog, renameSession } = useWorkbenchActions();
  const [session] = useSessionInfos([sessionKey]);
  const task = useDialogTask();
  // The name being typed.
  const [title, setTitle] = useState(session.title);

  const save = async () => {
    const name = title.trim();
    if (!name) {
      task.setError('请填写名称');
    } else if (name === session.title || await task.run(() => renameSession(sessionKey, name))) {
      closeDialog();
    }
  };

  return (
    <DialogFrame
      title="重命名会话"
      onClose={closeDialog}
      onSubmit={() => void save()}
      error={task.error}
      footer={(
        <>
          <Button type="button" variant="outline" size="sm" onClick={closeDialog}>取消</Button>
          <Button type="submit" size="sm" disabled={task.isBusy}>保存</Button>
        </>
      )}
    >
      <DialogHint>{session.place}</DialogHint>
      <DialogField label="名称">
        <Input
          type="text"
          maxLength={500}
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          onFocus={(event) => event.target.select()}
        />
      </DialogField>
    </DialogFrame>
  );
}

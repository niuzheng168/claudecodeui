import { useState } from 'react';

import { useWorkbenchActions } from '@/modules/workbench-shell/actions';
import { DialogFrame, DialogHint } from '@/modules/workbench-shell/dialogs/DialogFrame';
import { projectsWithDirectory } from '@/modules/workbench-shell/dialogs/projectDirectories';
import { useDialogTask } from '@/modules/workbench-shell/dialogs/useDialogTask';
import { projectDirectoryBody } from '@/modules/workbench-shell/model/directoryRules';
import { useWorkbenchKey, useWorkbenchStore } from '@/modules/workbench-shell/store';
import type { WorkbenchRepository } from '@/modules/workbench-shell/store';
import { Button, Input } from '@/shared/ui';

const NEW_PROJECT = '';

/** Adds a repository's directory to an existing or new project; it stays in any other project too. */
function AddDirectoryForm({ repository }: { repository: WorkbenchRepository }) {
  const actions = useWorkbenchActions();
  const nodesById = useWorkbenchKey('nodesById');
  const projectIds = useWorkbenchKey('projectIds');
  const projectsById = useWorkbenchKey('projectsById');
  const task = useDialogTask();
  const { nodeId, path } = repository;
  const holders = new Set(projectsWithDirectory(projectsById, repository).map((project) => project.id));
  // The project picked, NEW_PROJECT for a new one; at first one that does not have the directory yet.
  const [target, setTarget] = useState(() => projectIds.find((id) => !holders.has(id)) ?? NEW_PROJECT);
  const [newName, setNewName] = useState(repository.name);
  const worktrees = repository.entries.filter((entry) => entry.worktree).length;

  const add = async () => {
    const isAdded = await task.run(async () => {
      if (target !== NEW_PROJECT) {
        await actions.addProjectDirectory(target, { nodeId, path }, { name: repository.name, isCurrent: task.isOpen });
        return;
      }
      const name = newName.trim();
      if (!name) throw new Error('请填写项目名称');
      const addition = await actions.discoverDirectory({ nodeId, path });
      // Closed while the machine was looking: nothing is created.
      if (!task.isOpen()) return;
      await actions.saveProject(null, { name, directories: projectDirectoryBody(addition.directories) });
      if (addition.warning) actions.notify(addition.warning);
    });
    if (isAdded) actions.closeDialog();
  };

  return (
    <DialogFrame
      title={`把目录「${repository.name}」加入项目`}
      onClose={actions.closeDialog}
      onSubmit={() => void add()}
      error={task.error}
      footer={(
        <>
          <Button type="button" variant="outline" size="sm" onClick={actions.closeDialog}>取消</Button>
          <Button type="submit" size="sm" disabled={task.isBusy}>加入</Button>
        </>
      )}
    >
      <DialogHint>{`${nodesById[nodeId]?.name || nodeId} · ${path}${worktrees ? `（含 ${worktrees} 个 worktree）` : ''}`}</DialogHint>
      <p>
        同一仓库的其他 worktree 会在后台关联，不会在项目目录中逐项显示。还不属于任何项目的会话会归入所选项目，已经属于别的项目的会话不动。
      </p>
      <div className="space-y-1.5" role="radiogroup" aria-label="项目">
        <div className="max-h-72 space-y-1.5 overflow-y-auto">
          {projectIds.map((id) => (
            <label key={id} className="flex items-center gap-2">
              <input
                type="radio"
                name="target"
                value={id}
                disabled={holders.has(id)}
                checked={target === id}
                onChange={() => setTarget(id)}
              />
              <span className="min-w-0 break-words">
                {`${projectsById[id]?.name ?? id}${holders.has(id) ? '（已有这个目录）' : ''}`}
              </span>
            </label>
          ))}
        </div>
        <div className="flex items-center gap-2">
          <label className="flex shrink-0 items-center gap-2">
            <input
              type="radio"
              name="target"
              value={NEW_PROJECT}
              checked={target === NEW_PROJECT}
              onChange={() => setTarget(NEW_PROJECT)}
            />
            <span>新建项目：</span>
          </label>
          <Input
            type="text"
            maxLength={80}
            aria-label="新项目名称"
            placeholder="新项目名称"
            value={newName}
            onFocus={() => setTarget(NEW_PROJECT)}
            onChange={(event) => setNewName(event.target.value)}
          />
        </div>
      </div>
    </DialogFrame>
  );
}

/** 把目录加入项目, from a repository's menu. */
export function AddDirectoryDialog({ repositoryKey }: { repositoryKey: string }) {
  const { closeDialog } = useWorkbenchActions();
  const store = useWorkbenchStore();
  // The repository as it was when the dialog opened; its machine may stop listing it meanwhile.
  const [repository] = useState(() => store.getState().repositories.find((item) => item.key === repositoryKey));
  if (repository) return <AddDirectoryForm repository={repository} />;
  return (
    <DialogFrame
      title="把目录加入项目"
      onClose={closeDialog}
      footer={<Button type="button" variant="outline" size="sm" onClick={closeDialog}>关闭</Button>}
    >
      <DialogHint>机器上已经没有这个目录</DialogHint>
    </DialogFrame>
  );
}

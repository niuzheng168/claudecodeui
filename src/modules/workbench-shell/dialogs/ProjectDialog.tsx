import { useState } from 'react';

import { useWorkbenchActions } from '@/modules/workbench-shell/actions';
import {
  DialogField,
  DialogFrame,
  DialogGroup,
  DialogHint,
} from '@/modules/workbench-shell/dialogs/DialogFrame';
import { DirectoryPicker } from '@/modules/workbench-shell/dialogs/DirectoryPicker';
import { ProjectHomeFields } from '@/modules/workbench-shell/dialogs/ProjectHomeFields';
import type { ProjectHomeInput } from '@/modules/workbench-shell/dialogs/ProjectHomeFields';
import { prepareProjectHome } from '@/modules/workbench-shell/dialogs/prepareProjectHome';
import { useDialogTask } from '@/modules/workbench-shell/dialogs/useDialogTask';
import { mergeProjectDirectories, projectDirectoryBody } from '@/modules/workbench-shell/model/directoryRules';
import type { ProjectDirectoryInput } from '@/modules/workbench-shell/model/directoryRules';
import {
  isHomeDirectory,
  parseRepoLines,
  readProjectHome,
  readProjectRepos,
} from '@/modules/workbench-shell/model/projectHomeModel';
import { useWorkbenchKey, useWorkbenchStore } from '@/modules/workbench-shell/store';
import { useNodeTransportRegistry } from '@/shared/transport';
import { Badge, Button, Input } from '@/shared/ui';

const DELETE_EFFECT = '项目的 Work Item/Query 关联、记忆及历史任务数据会一起删除；不会删除 ADO 工单和查询。会话回到“未归入项目”，目录和会话本身不受影响。';

/** 新建项目 (`projectId` null) and 编辑项目: its name and directories, and for a new one its main folder and repositories. */
export function ProjectDialog({ projectId }: { projectId: string | null }) {
  const actions = useWorkbenchActions();
  const store = useWorkbenchStore();
  const transports = useNodeTransportRegistry();
  const nodesById = useWorkbenchKey('nodesById');
  // The project as it was when the dialog opened: a refresh must not replace what is being typed.
  const [project] = useState(() => (projectId ? store.getState().projectsById[projectId] ?? null : null));
  const [name, setName] = useState(project?.name ?? '');
  // The directories as they will be saved, each with its worktrees.
  const [directories, setDirectories] = useState<readonly ProjectDirectoryInput[]>(
    () => projectDirectoryBody(project?.directories ?? []),
  );
  // Only a new project gets its main folder here; an existing one changes it in its settings.
  const [homeInput, setHomeInput] = useState<ProjectHomeInput>({ home: '', repos: '', machines: [] });
  // What came of the last directory added.
  const [directoryStatus, setDirectoryStatus] = useState('');
  // A machine is looking for the directory's worktrees; nothing else may change meanwhile.
  const [isDiscovering, setIsDiscovering] = useState(false);
  const task = useDialogTask();
  const isDisabled = isDiscovering || task.isBusy;

  const addDirectory = async (directory: { nodeId: string; path: string }) => {
    setIsDiscovering(true);
    setDirectoryStatus('正在查找同一仓库的 worktree…');
    const isFound = await task.run(async () => {
      const addition = await actions.discoverDirectory(directory);
      const merged = mergeProjectDirectories(directories, addition.directories);
      const count = merged.length - directories.length;
      setDirectories(merged);
      setDirectoryStatus(addition.warning
        || (count ? `已加入 ${count} 个目录，worktree 在后台关联。` : '已更新目录的后台 worktree 关联。'));
    });
    if (!isFound) setDirectoryStatus('');
    setIsDiscovering(false);
  };

  const save = async () => {
    if (isDisabled) return;
    const title = name.trim();
    if (!title) {
      task.setError('请填写项目名称');
      return;
    }
    await task.run(async () => {
      const home = project ? null : readProjectHome(homeInput.home);
      const repos = home ? readProjectRepos(parseRepoLines(homeInput.repos)) : [];
      const saved = await actions.saveProject(projectId, {
        name: title,
        directories: projectDirectoryBody(directories),
        ...(home ? { home, repos } : {}),
      });
      if (task.isOpen()) actions.closeDialog();
      if (!home || !saved) return;
      // Straight to where its machines are prepared.
      actions.openProject(saved.id, 'settings');
      if (homeInput.machines.length) {
        void prepareProjectHome({ project: saved, nodeIds: homeInput.machines, store, actions, transports });
      }
    });
  };

  const remove = async () => {
    if (!project || !window.confirm(`删除项目「${project.name}」？${DELETE_EFFECT}`)) return;
    if (!await task.run(() => actions.deleteProject(project.id))) return;
    actions.closeDialog();
    const { activeRoute } = store.getState();
    if (activeRoute.kind === 'project' && activeRoute.projectId === project.id) actions.openOverview();
  };

  return (
    <DialogFrame
      title={project ? '编辑项目' : '新建项目'}
      onClose={actions.closeDialog}
      onSubmit={() => void save()}
      error={task.error}
      footer={(
        <>
          {project && (
            <Button
              type="button"
              variant="destructive"
              size="sm"
              className="mr-auto"
              disabled={isDisabled}
              onClick={() => void remove()}
            >
              删除项目
            </Button>
          )}
          <Button type="button" variant="outline" size="sm" onClick={actions.closeDialog}>取消</Button>
          <Button type="submit" size="sm" disabled={isDisabled}>{project ? '保存' : '创建'}</Button>
        </>
      )}
    >
      <DialogField label="名称">
        <Input
          type="text"
          maxLength={80}
          placeholder="例如 codey"
          disabled={isDiscovering}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      </DialogField>
      {!project && <ProjectHomeFields value={homeInput} isDisabled={isDiscovering} onChange={setHomeInput} />}
      <DialogGroup label="目录">
        {directories.length ? (
          <ul className="divide-y divide-border rounded-md border border-border">
            {directories.map((directory) => (
              <li key={`${directory.nodeId}\n${directory.path}`} className="flex items-center gap-2 px-3 py-1.5">
                <span className="min-w-0 flex-1 break-all" title={directory.path}>
                  {`${nodesById[directory.nodeId]?.name || directory.nodeId} · ${directory.path}`}
                </span>
                {isHomeDirectory(project?.home, directory.path) && <Badge variant="outline">主目录</Badge>}
                <Button
                  type="button"
                  variant="link"
                  size="sm"
                  className="h-7 px-0 text-xs"
                  disabled={isDisabled}
                  onClick={() => setDirectories((current) => current.filter((item) => item !== directory))}
                >
                  移除
                </Button>
              </li>
            ))}
          </ul>
        ) : <DialogHint>还没有目录</DialogHint>}
      </DialogGroup>
      <DirectoryPicker
        directories={directories}
        projectId={projectId}
        isDisabled={isDisabled}
        onAdd={(directory) => void addDirectory(directory)}
        onError={task.setError}
      />
      <p className="break-words text-xs leading-relaxed text-muted-foreground empty:hidden" role="status">{directoryStatus}</p>
      <DialogHint>
        同一仓库的 worktree 在后台关联，不会单独显示或占用项目目录名额；这里只列出你主动添加的目录。移除目录时，其后台关联也会一并移除。目录里还不属于任何项目的会话会归入这个项目，已经属于别的项目的会话不动，手动放进来的会话不受影响。
      </DialogHint>
    </DialogFrame>
  );
}

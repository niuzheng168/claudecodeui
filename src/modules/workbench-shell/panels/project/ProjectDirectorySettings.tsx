import { useState } from 'react';
import { FolderOpen } from 'lucide-react';

import { useWorkbenchActions } from '@/modules/workbench-shell/actions';
import type { ProjectDirectoryRef } from '@/modules/workbench-shell/actions';
import { DirectoryPicker } from '@/modules/workbench-shell/dialogs/DirectoryPicker';
import { isHomeDirectory } from '@/modules/workbench-shell/model';
import {
  errorMessage,
  machineNameOf,
  machineOnlineOf,
} from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import type { WorkbenchMachineSummary, WorkbenchProject } from '@/modules/workbench-shell/store';
import { Badge, Button } from '@/shared/ui';
import { cn } from '@/shared/utils';

export type ProjectDirectorySettingsProps = {
  project: WorkbenchProject;
  machines: readonly WorkbenchMachineSummary[];
};

/**
 * The project's directories. Each change is saved at once and can be undone
 * from its notice; adding one also links the worktrees of its repository, so
 * sessions in them join the project.
 */
export function ProjectDirectorySettings({ project, machines }: ProjectDirectorySettingsProps) {
  const actions = useWorkbenchActions();
  // What is being done, while it is.
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');

  const change = async (label: string, task: () => Promise<void>) => {
    if (busy) return;
    setBusy(label);
    setError('');
    try {
      await task();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy('');
    }
  };
  const add = (directory: ProjectDirectoryRef) =>
    void change('正在查找同一仓库的 worktree…', () => actions.addProjectDirectory(project.id, directory));
  const remove = ({ nodeId, path }: ProjectDirectoryRef) =>
    void change('正在移除…', () => actions.removeProjectDirectory(project.id, { nodeId, path }));

  return (
    <section className="space-y-3 rounded-lg border border-border bg-card p-4" data-testid="project-directories-settings">
      <div className="flex items-center gap-2">
        <FolderOpen className="size-4 text-muted-foreground" />
        <h3 className="text-sm font-semibold text-foreground">目录（{project.directories.length}）</h3>
      </div>

      {project.directories.length === 0 ? (
        <p className="text-xs text-muted-foreground">项目还没有目录</p>
      ) : (
        <ul className="space-y-1.5">
          {project.directories.map((directory) => {
            const machine = machines.find((entry) => entry.id === directory.nodeId);
            const online = machineOnlineOf(machine);
            return (
              <li
                key={`${directory.nodeId}:${directory.path}`}
                className="flex items-center justify-between gap-2 rounded-md border border-border/70 bg-muted/20 px-3 py-2 text-xs"
              >
                <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                  <span
                    className={cn(
                      'size-2 shrink-0 rounded-full',
                      !machine ? 'bg-destructive' : online ? 'bg-emerald-500' : 'bg-muted-foreground/40',
                    )}
                    aria-hidden="true"
                  />
                  <span className="font-medium text-foreground">{machineNameOf(machines, directory.nodeId)}</span>
                  <span className="min-w-0 break-all font-mono text-muted-foreground">{directory.path}</span>
                  {isHomeDirectory(project.home, directory.path) && (
                    <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
                      主目录
                    </Badge>
                  )}
                  {!machine ? (
                    <span className="text-[11px] text-destructive">已不在机器列表</span>
                  ) : (
                    !online && <span className="text-[11px] text-muted-foreground">离线</span>
                  )}
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 shrink-0 px-2 text-xs text-muted-foreground hover:text-destructive"
                  disabled={Boolean(busy)}
                  aria-label={`移除目录 ${directory.path}`}
                  onClick={() => remove(directory)}
                >
                  移除
                </Button>
              </li>
            );
          })}
        </ul>
      )}

      <details className="text-sm">
        <summary className="cursor-pointer text-xs font-medium text-foreground">添加目录…</summary>
        <div className="mt-2 space-y-2">
          <DirectoryPicker
            directories={project.directories}
            projectId={project.id}
            isDisabled={Boolean(busy)}
            onAdd={add}
            onError={setError}
          />
        </div>
      </details>

      {busy && (
        <p role="status" className="text-xs text-muted-foreground">
          {busy}
        </p>
      )}
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}

      <p className="text-[11px] leading-relaxed text-muted-foreground">
        同一仓库的 worktree 在后台关联，不会单独显示或占用项目目录名额；移除目录时一并移除。目录里还不属于任何项目的会话会归入这个项目，之后在目录里新开的会话也会归入；已经属于别的项目的会话不动，手动放进来的会话不受影响。
      </p>
    </section>
  );
}

import { useState } from 'react';

import { DialogField, DialogGroup, DialogHint, selectClass } from '@/modules/workbench-shell/dialogs/DialogFrame';
import { isSameDirectory, projectsWithDirectory } from '@/modules/workbench-shell/dialogs/projectDirectories';
import { useWorkbenchKey } from '@/modules/workbench-shell/store';
import { Button, Input } from '@/shared/ui';

const MAX_CANDIDATES = 40;
const ABSOLUTE_PATH = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/;

type Directory = { nodeId: string; path: string };

type DirectoryPickerProps = {
  /** The directories already in the project's list. */
  directories: readonly Directory[];
  /** The project being changed, which does not count among those that have a directory. */
  projectId: string | null;
  isDisabled: boolean;
  onAdd: (directory: Directory) => void;
  onError: (message: string) => void;
};

/** Finds a directory for a project: one the machines list, or a path typed in. Used by the project dialog. */
export function DirectoryPicker({ directories, projectId, isDisabled, onAdd, onError }: DirectoryPickerProps) {
  const repositories = useWorkbenchKey('repositories');
  const nodeIds = useWorkbenchKey('nodeIds');
  const nodesById = useWorkbenchKey('nodesById');
  const projectsById = useWorkbenchKey('projectsById');
  // Narrows the known directories.
  const [query, setQuery] = useState('');
  // The path typed in, and its machine; empty for the first one.
  const [manualNodeId, setManualNodeId] = useState('');
  const [manualPath, setManualPath] = useState('');
  const nodeName = (nodeId: string) => nodesById[nodeId]?.name || nodeId;

  const wanted = query.trim().toLowerCase();
  const candidates = repositories
    .filter((repository) => !directories.some((directory) => isSameDirectory(directory, repository)))
    .filter((repository) => !wanted
      || `${nodeName(repository.nodeId)} ${repository.path} ${repository.name}`.toLowerCase().includes(wanted))
    .slice(0, MAX_CANDIDATES);

  const addManual = () => {
    const path = manualPath.trim();
    const nodeId = manualNodeId || nodeIds[0];
    if (!nodeId || !ABSOLUTE_PATH.test(path)) {
      onError('请输入机器上的绝对路径');
      return;
    }
    setManualPath('');
    onAdd({ nodeId, path });
  };

  return (
    <>
      <DialogGroup label="添加目录">
        <Input
          type="search"
          autoComplete="off"
          aria-label="搜索已知目录或机器"
          placeholder="搜索已知目录或机器"
          disabled={isDisabled}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            // Enter would create the project the dialog's form is for.
            if (event.key === 'Enter') event.preventDefault();
          }}
        />
        <ul className="max-h-56 divide-y divide-border overflow-y-auto rounded-md border border-border">
          {candidates.map((repository) => {
            const worktrees = repository.entries.filter((entry) => entry.worktree).length;
            const others = projectsWithDirectory(projectsById, repository, projectId).map((project) => `「${project.name}」`);
            return (
              <li key={repository.key}>
                <button
                  type="button"
                  className="block w-full px-3 py-2 text-left hover:bg-accent disabled:opacity-50"
                  title={repository.path}
                  disabled={isDisabled}
                  onClick={() => onAdd({ nodeId: repository.nodeId, path: repository.path })}
                >
                  <span className="block truncate">{repository.name}</span>
                  <span className="block break-all text-xs text-muted-foreground">
                    {[
                      nodeName(repository.nodeId),
                      repository.path,
                      worktrees ? `⑂${worktrees}` : '',
                      others.length ? `也在${others.join('')}中` : '',
                    ].filter(Boolean).join(' · ')}
                  </span>
                </button>
              </li>
            );
          })}
          {!candidates.length && <li className="px-3 py-2"><DialogHint>没有可添加的目录</DialogHint></li>}
        </ul>
      </DialogGroup>
      <details className="space-y-2">
        <summary className="cursor-pointer text-xs text-muted-foreground">手动输入路径</summary>
        <div className="flex flex-wrap items-end gap-2 pt-1">
          <div className="min-w-36 flex-1">
            <DialogField label="机器">
              <select
                className={selectClass}
                disabled={isDisabled}
                value={manualNodeId || nodeIds[0] || ''}
                onChange={(event) => setManualNodeId(event.target.value)}
              >
                {nodeIds.map((nodeId) => <option key={nodeId} value={nodeId}>{nodeName(nodeId)}</option>)}
              </select>
            </DialogField>
          </div>
          <div className="min-w-52 flex-[2]">
            <DialogField label="路径">
              <Input
                type="text"
                spellCheck={false}
                placeholder="/home/me/repo 或 C:\work\repo"
                disabled={isDisabled}
                value={manualPath}
                onChange={(event) => setManualPath(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
                  event.preventDefault();
                  addManual();
                }}
              />
            </DialogField>
          </div>
          <Button type="button" variant="outline" size="sm" disabled={isDisabled} onClick={addManual}>添加</Button>
        </div>
      </details>
    </>
  );
}

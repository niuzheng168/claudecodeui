import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  FolderOpen,
  GitPullRequest,
  Loader2,
  Plus,
  Save,
  Trash2,
} from 'lucide-react';

import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import {
  AUTO_DRIVE_HINT,
  compactTime,
  isHomeDirectory,
  mergeProjectDirectories,
  pathKey,
  projectDirectoryBody,
} from '@/modules/workbench-shell/model';
import { ProjectHomeSettings } from '@/modules/workbench-shell/panels/project/ProjectHomeSettings';
import {
  errorMessage,
  machineNameOf,
  machineOnlineOf,
  toEpochMs,
  useNowMs,
} from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import type { NotifyFn } from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import type {
  WorkbenchMachineSummary,
  WorkbenchProject,
  WorkbenchProjectTab,
} from '@/modules/workbench-shell/store';
import type { NodeTransportRegistry } from '@/shared/transport';
import { Badge, Button, Dialog, DialogContent, DialogTitle, Input } from '@/shared/ui';
import { cn } from '@/shared/utils';

export type ProjectSettingsTabProps = {
  project: WorkbenchProject;
  machines: readonly WorkbenchMachineSummary[];
  portalApi: PortalApiClient;
  transportRegistry?: NodeTransportRegistry | null;
  onProjectUpdated?: (updated?: WorkbenchProject) => Promise<void> | void;
  onProjectDeleted?: (projectId: string) => void;
  onSelectTab?: (tab: WorkbenchProjectTab) => void;
  onNotify?: NotifyFn;
};

type AutoDriveState = {
  loadedKey: string;
  enabled: boolean;
  since: string | null;
  error: string;
};

type IdentityFormProps = {
  project: WorkbenchProject;
  portalApi: PortalApiClient;
  onProjectUpdated?: (updated?: WorkbenchProject) => Promise<void> | void;
  onNotify?: NotifyFn;
};

function ProjectIdentityForm({
  project,
  portalApi,
  onProjectUpdated,
  onNotify,
}: IdentityFormProps) {
  const [name, setName] = useState(project.name);
  const [description, setDescription] = useState(project.description ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const trimmedName = name.trim();
  const isDirty = trimmedName !== project.name || description.trim() !== (project.description ?? '');

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    if (!trimmedName) {
      setError('项目名称不能为空');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const res = await portalApi.projects.update(project.id, {
        name: trimmedName,
        description: description.trim(),
      });
      const updated =
        res && typeof res === 'object' && res.project && typeof res.project === 'object'
          ? (res.project as WorkbenchProject)
          : {
              ...project,
              name: trimmedName,
              description: description.trim(),
            };
      onNotify?.('项目名称与说明已保存', 'success');
      await onProjectUpdated?.(updated);
    } catch (err) {
      const msg = errorMessage(err, '保存项目设置失败');
      setError(msg);
      onNotify?.(msg, 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <section
      className="space-y-3 rounded-lg border border-border bg-card p-4"
      data-testid="project-identity-settings"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-foreground">名称和说明</h3>
        {Boolean(project.archived) && (
          <Badge variant="outline" className="text-[11px] text-muted-foreground">
            已归档
          </Badge>
        )}
      </div>

      <form onSubmit={(event) => void handleSubmit(event)} className="space-y-3">
        <div className="space-y-1.5">
          <label className="block text-xs font-medium text-foreground" htmlFor="project-settings-name">
            项目名称
          </label>
          <Input
            id="project-settings-name"
            value={name}
            maxLength={120}
            required
            onChange={(event) => {
              setName(event.target.value);
              setError('');
            }}
            placeholder="例如：Voice Agent"
            className="text-sm"
          />
        </div>

        <div className="space-y-1.5">
          <label
            className="block text-xs font-medium text-foreground"
            htmlFor="project-settings-description"
          >
            说明
          </label>
          <textarea
            id="project-settings-description"
            rows={2}
            maxLength={1000}
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            placeholder="简述这个项目的目标、职责或上下文（可选）"
            className="w-full rounded-md border border-input bg-background px-3 py-2 text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
          />
        </div>

        {error && (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}

        <div className="flex justify-end">
          <Button
            type="submit"
            size="sm"
            className="h-8 gap-1.5 text-xs"
            data-testid="project-settings-save-btn"
            disabled={saving || !isDirty}
          >
            {saving ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
            保存设置
          </Button>
        </div>
      </form>
    </section>
  );
}

export function ProjectSettingsTab({
  project,
  machines,
  portalApi,
  transportRegistry,
  onProjectUpdated,
  onProjectDeleted,
  onNotify,
}: ProjectSettingsTabProps) {
  const now = useNowMs(60_000);
  const [newDirNodeId, setNewDirNodeId] = useState(() => machines[0]?.id ?? '');
  const [newDirPath, setNewDirPath] = useState('');
  const [dirBusy, setDirBusy] = useState(false);
  const [dirError, setDirError] = useState('');

  const [autoDriveBusy, setAutoDriveBusy] = useState(false);
  const [autoDrive, setAutoDrive] = useState<AutoDriveState>({
    loadedKey: '',
    enabled: Boolean(project.autoDrive),
    since: typeof project.autoDriveSince === 'string' ? project.autoDriveSince : null,
    error: '',
  });

  const [archiveBusy, setArchiveBusy] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const machinesById = useMemo(() => {
    const map = new Map<string, WorkbenchMachineSummary>();
    for (const machine of machines) map.set(machine.id, machine);
    return map;
  }, [machines]);

  const effectiveNewDirNodeId = useMemo(() => {
    if (newDirNodeId && machinesById.has(newDirNodeId)) return newDirNodeId;
    return machines[0]?.id ?? '';
  }, [machines, machinesById, newDirNodeId]);

  const autoDriveKey = project.id;
  const autoDriveLoading = autoDrive.loadedKey !== autoDriveKey;

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;

    async function fetchAutoDrive() {
      try {
        const res = await portalApi.projects.autoDrive.get(project.id, controller.signal);
        if (cancelled) return;
        const enabled =
          typeof res.enabled === 'boolean'
            ? res.enabled
            : typeof res.autoDrive === 'boolean'
              ? res.autoDrive
              : Boolean(project.autoDrive);
        const since =
          typeof res.since === 'string'
            ? res.since
            : typeof res.autoDriveSince === 'string'
              ? res.autoDriveSince
              : typeof project.autoDriveSince === 'string'
                ? project.autoDriveSince
                : null;
        setAutoDrive({
          loadedKey: autoDriveKey,
          enabled,
          since,
          error: '',
        });
      } catch (err) {
        if (cancelled || controller.signal.aborted) return;
        setAutoDrive({
          loadedKey: autoDriveKey,
          enabled: Boolean(project.autoDrive),
          since: typeof project.autoDriveSince === 'string' ? project.autoDriveSince : null,
          error: errorMessage(err, '读取自动推进状态失败'),
        });
      }
    }

    void fetchAutoDrive();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [autoDriveKey, portalApi.projects.autoDrive, project.autoDrive, project.autoDriveSince, project.id]);

  const handleAddDirectory = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      if (dirBusy) return;
      const trimmedPath = newDirPath.trim();
      if (!effectiveNewDirNodeId) {
        setDirError('请先选择机器');
        return;
      }
      if (!trimmedPath) {
        setDirError('请输入目录路径');
        return;
      }
      setDirBusy(true);
      setDirError('');
      try {
        const merged = mergeProjectDirectories(project.directories, [
          { nodeId: effectiveNewDirNodeId, path: trimmedPath },
        ]);
        const payload = { directories: projectDirectoryBody(merged) };
        const res = await portalApi.projects.update(project.id, payload);
        const updated =
          res && typeof res === 'object' && res.project && typeof res.project === 'object'
            ? (res.project as WorkbenchProject)
            : { ...project, directories: merged };
        setNewDirPath('');
        onNotify?.('目录已添加到项目', 'success');
        await onProjectUpdated?.(updated);
      } catch (err) {
        setDirError(errorMessage(err, '添加目录失败'));
      } finally {
        setDirBusy(false);
      }
    },
    [dirBusy, effectiveNewDirNodeId, newDirPath, onNotify, onProjectUpdated, portalApi.projects, project],
  );

  const handleRemoveDirectory = useCallback(
    async (nodeId: string, path: string) => {
      if (dirBusy) return;
      setDirBusy(true);
      setDirError('');
      try {
        const targetKey = pathKey(path);
        const nextDirs = project.directories.filter(
          (dir) => !(dir.nodeId === nodeId && pathKey(dir.path) === targetKey),
        );
        const res = await portalApi.projects.update(project.id, {
          directories: projectDirectoryBody(nextDirs),
        });
        const updated =
          res && typeof res === 'object' && res.project && typeof res.project === 'object'
            ? (res.project as WorkbenchProject)
            : { ...project, directories: nextDirs };
        onNotify?.('已从项目中移除目录', 'success');
        await onProjectUpdated?.(updated);
      } catch (err) {
        setDirError(errorMessage(err, '移除目录失败'));
      } finally {
        setDirBusy(false);
      }
    },
    [dirBusy, onNotify, onProjectUpdated, portalApi.projects, project],
  );

  const handleToggleAutoDrive = useCallback(async () => {
    if (autoDriveBusy) return;
    const nextEnabled = !autoDrive.enabled;
    setAutoDriveBusy(true);
    try {
      const res = await portalApi.projects.autoDrive.update(project.id, { enabled: nextEnabled });
      const enabled =
        typeof res.enabled === 'boolean'
          ? res.enabled
          : typeof res.autoDrive === 'boolean'
            ? res.autoDrive
            : nextEnabled;
      const since =
        typeof res.since === 'string'
          ? res.since
          : typeof res.autoDriveSince === 'string'
            ? res.autoDriveSince
            : enabled
              ? new Date().toISOString()
              : null;
      setAutoDrive({
        loadedKey: autoDriveKey,
        enabled,
        since,
        error: '',
      });
      onNotify?.(enabled ? '已开启 PR 自动推进' : '已关闭 PR 自动推进', 'success');
      await onProjectUpdated?.();
    } catch (err) {
      onNotify?.(`更新 PR 自动推进失败：${errorMessage(err)}`, 'error');
    } finally {
      setAutoDriveBusy(false);
    }
  }, [autoDrive.enabled, autoDriveBusy, autoDriveKey, onNotify, onProjectUpdated, portalApi.projects.autoDrive, project.id]);

  const isArchived = Boolean(project.archived);

  const handleToggleArchive = useCallback(async () => {
    if (archiveBusy) return;
    setArchiveBusy(true);
    try {
      const nextArchived = !isArchived;
      const res = await portalApi.projects.update(project.id, { archived: nextArchived });
      const updated =
        res && typeof res === 'object' && res.project && typeof res.project === 'object'
          ? (res.project as WorkbenchProject)
          : { ...project, archived: nextArchived };
      onNotify?.(nextArchived ? '项目已归档' : '项目已取消归档', 'success');
      await onProjectUpdated?.(updated);
    } catch (err) {
      onNotify?.(`操作失败：${errorMessage(err)}`, 'error');
    } finally {
      setArchiveBusy(false);
    }
  }, [archiveBusy, isArchived, onNotify, onProjectUpdated, portalApi.projects, project]);

  const handleConfirmDelete = useCallback(async () => {
    if (deleting) return;
    setDeleting(true);
    try {
      await portalApi.projects.delete(project.id);
      setDeleteDialogOpen(false);
      onNotify?.(`已删除项目「${project.name}」`, 'success');
      onProjectDeleted?.(project.id);
    } catch (err) {
      onNotify?.(`删除项目失败：${errorMessage(err)}`, 'error');
    } finally {
      setDeleting(false);
    }
  }, [deleting, onNotify, onProjectDeleted, portalApi.projects, project.id, project.name]);

  const autoDriveSinceMs = toEpochMs(autoDrive.since);

  return (
    <div className="space-y-4" data-testid="project-settings-tab">
      {/* 1. Project name & description */}
      <ProjectIdentityForm
        key={`${project.id}:${project.name}:${project.description ?? ''}`}
        project={project}
        portalApi={portalApi}
        onProjectUpdated={onProjectUpdated}
        onNotify={onNotify}
      />

      {/* 2. Codey 0.4.27 Project Home & Task Folders */}
      <ProjectHomeSettings
        project={project}
        machines={machines}
        portalApi={portalApi}
        transportRegistry={transportRegistry}
        onProjectUpdated={onProjectUpdated}
        onNotify={onNotify}
      />

      {/* 3. Node / Directory Mapping */}
      <section
        className="space-y-3 rounded-lg border border-border bg-card p-4"
        data-testid="project-directories-settings"
      >
        <div className="flex items-center gap-2">
          <FolderOpen className="size-4 text-muted-foreground" />
          <h3 className="text-sm font-semibold text-foreground">
            目录与机器映射（{project.directories.length}）
          </h3>
        </div>

        {project.directories.length === 0 ? (
          <p className="text-xs text-muted-foreground">项目还没有绑定目录。</p>
        ) : (
          <ul className="space-y-1.5">
            {project.directories.map((dir) => {
              const machine = machinesById.get(dir.nodeId);
              const online = machine ? machineOnlineOf(machine) : false;
              const isHome = isHomeDirectory(project.home, dir.path);
              return (
                <li
                  key={`${dir.nodeId}:${dir.path}`}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/70 bg-muted/20 px-3 py-2 text-xs"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <span
                      className={cn(
                        'size-2 shrink-0 rounded-full',
                        !machine ? 'bg-destructive' : online ? 'bg-emerald-500' : 'bg-muted-foreground/40',
                      )}
                      aria-hidden="true"
                    />
                    <span className="shrink-0 font-medium text-foreground">
                      {machineNameOf(machines, dir.nodeId)}
                    </span>
                    <span className="truncate font-mono text-muted-foreground" title={dir.path}>
                      {dir.path}
                    </span>
                    {isHome && (
                      <Badge variant="outline" className="shrink-0 px-1.5 py-0 text-[10px]">
                        主目录
                      </Badge>
                    )}
                    {!machine ? (
                      <span className="shrink-0 text-[11px] text-destructive">已不在机器列表</span>
                    ) : !online ? (
                      <span className="shrink-0 text-[11px] text-muted-foreground">离线</span>
                    ) : null}
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-6 px-2 text-xs text-muted-foreground hover:text-destructive"
                    disabled={dirBusy}
                    aria-label={`移除目录 ${dir.path}`}
                    onClick={() => void handleRemoveDirectory(dir.nodeId, dir.path)}
                  >
                    移除
                  </Button>
                </li>
              );
            })}
          </ul>
        )}

        {/* Inline add directory form */}
        <form onSubmit={(event) => void handleAddDirectory(event)} className="flex flex-wrap gap-2 pt-1">
          <select
            aria-label="选择目录所属机器"
            value={effectiveNewDirNodeId}
            onChange={(event) => setNewDirNodeId(event.target.value)}
            disabled={dirBusy || machines.length === 0}
            className="h-8 rounded-md border border-input bg-background px-2.5 text-xs text-foreground"
          >
            {machines.length === 0 ? (
              <option value="">暂无机器</option>
            ) : (
              machines.map((machine) => (
                <option key={machine.id} value={machine.id}>
                  {machine.name || machine.id}
                </option>
              ))
            )}
          </select>
          <Input
            value={newDirPath}
            onChange={(event) => {
              setNewDirPath(event.target.value);
              setDirError('');
            }}
            placeholder="/home/user/repo 或 C:\repo"
            aria-label="新增目录路径"
            disabled={dirBusy || machines.length === 0}
            className="h-8 min-w-[200px] flex-1 font-mono text-xs"
          />
          <Button
            type="submit"
            variant="outline"
            size="sm"
            className="h-8 gap-1 text-xs"
            disabled={dirBusy || machines.length === 0}
          >
            {dirBusy ? <Loader2 className="size-3 animate-spin" /> : <Plus className="size-3.5" />}
            添加目录
          </Button>
        </form>

        {dirError && (
          <p role="alert" className="text-xs text-destructive">
            {dirError}
          </p>
        )}

        <p className="text-[11px] text-muted-foreground">
          目录里还不属于任何项目的会话会归入这个项目，之后在目录里新开的会话也会归入。
        </p>
      </section>

      {/* 4. PR Auto-Drive */}
      <section
        className="space-y-3 rounded-lg border border-border bg-card p-4"
        data-testid="project-autodrive-settings"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <GitPullRequest className="size-4 text-muted-foreground" />
            <h3 className="text-sm font-semibold text-foreground">PR 自动推进</h3>
            <Badge
              variant={autoDrive.enabled ? 'default' : 'outline'}
              className="px-1.5 py-0 text-[10px]"
            >
              {autoDriveLoading ? '读取中…' : autoDrive.enabled ? '已开启' : '已关闭'}
            </Badge>
          </div>
          <Button
            type="button"
            variant={autoDrive.enabled ? 'outline' : 'default'}
            size="sm"
            className="h-8 text-xs"
            disabled={autoDriveBusy || autoDriveLoading}
            onClick={() => void handleToggleAutoDrive()}
          >
            {autoDriveBusy && <Loader2 className="mr-1.5 size-3.5 animate-spin" />}
            {autoDrive.enabled ? '关闭自动推进' : '开启自动推进'}
          </Button>
        </div>

        <p className="text-xs text-foreground">
          {autoDrive.enabled
            ? `开：项目会话新建的 PR 自动统筹推进${autoDriveSinceMs > 0 ? `（${compactTime(autoDriveSinceMs, now)} 打开）` : ''}`
            : '关：在会话的 PR 菜单里手动点「统筹推进」'}
        </p>
        {autoDrive.error && <p className="text-xs text-destructive">{autoDrive.error}</p>}
        <p className="text-[11px] leading-relaxed text-muted-foreground">{AUTO_DRIVE_HINT}</p>
      </section>

      {/* 5. Danger zone: archive & delete */}
      <section
        className="space-y-3 rounded-lg border border-destructive/30 bg-card p-4"
        data-testid="project-danger-settings"
      >
        <div className="flex items-center gap-2">
          <AlertTriangle className="size-4 text-destructive" />
          <h3 className="text-sm font-semibold text-foreground">归档与删除项目</h3>
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground">
          删除项目会移除 Work Item / Query 关联、项目记忆与项目配置；不会删除 ADO 工单，也不会影响机器上的本地目录或历史会话（会话将回到“未归入项目”）。
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8 gap-1.5 text-xs"
            disabled={archiveBusy}
            onClick={() => void handleToggleArchive()}
          >
            {archiveBusy ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : isArchived ? (
              <ArchiveRestore className="size-3.5" />
            ) : (
              <Archive className="size-3.5" />
            )}
            {isArchived ? '取消归档' : '归档项目'}
          </Button>

          <Button
            type="button"
            variant="destructive"
            size="sm"
            className="h-8 gap-1.5 text-xs"
            data-testid="project-delete-btn"
            onClick={() => setDeleteDialogOpen(true)}
          >
            <Trash2 className="size-3.5" />
            删除项目
          </Button>
        </div>
      </section>

      {/* Confirm delete dialog */}
      <Dialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
        <DialogContent className="max-w-md p-5">
          <div className="space-y-4">
            <DialogTitle className="not-sr-only text-base font-semibold text-destructive">
              确认删除项目「{project.name}」？
            </DialogTitle>
            <p className="text-xs leading-relaxed text-muted-foreground">
              删除后，项目的 Work Item / Query 关联、项目记忆与自动化配置将被清除。机器上的代码目录与会话记录不会被删除。
            </p>
            <div className="flex justify-end gap-2 pt-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={deleting}
                onClick={() => setDeleteDialogOpen(false)}
              >
                取消
              </Button>
              <Button
                type="button"
                variant="destructive"
                size="sm"
                disabled={deleting}
                data-testid="project-confirm-delete-btn"
                onClick={() => void handleConfirmDelete()}
              >
                {deleting && <Loader2 className="mr-1.5 size-3.5 animate-spin" />}
                确认删除项目
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

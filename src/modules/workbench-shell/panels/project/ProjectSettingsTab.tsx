import { useState } from 'react';
import type { FormEvent } from 'react';
import { AlertTriangle, GitPullRequest, Loader2, Save, Trash2 } from 'lucide-react';

import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import { AUTO_DRIVE_HINT } from '@/modules/workbench-shell/model';
import { AdoDiagnosisSettings } from '@/modules/workbench-shell/panels/project/ado/AdoDiagnosisSettings';
import { FormDialog } from '@/modules/workbench-shell/panels/project/FormDialog';
import { ProjectDirectorySettings } from '@/modules/workbench-shell/panels/project/ProjectDirectorySettings';
import { ProjectHomeSettings } from '@/modules/workbench-shell/panels/project/ProjectHomeSettings';
import { errorMessage, useNowMs } from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import type { NotifyFn } from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import { relativeTime } from '@/modules/workbench-shell/panels/project/projectTabHelpers';
import type {
  WorkbenchMachineSummary,
  WorkbenchProject,
  WorkbenchProjectTab,
} from '@/modules/workbench-shell/store';
import type { NodeTransportRegistry } from '@/shared/transport';
import { Badge, Button, Dialog, DialogContent, DialogTitle, Input } from '@/shared/ui';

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

const DELETE_EFFECT =
  '项目的 Work Item/Query 关联、记忆及历史任务数据会一起删除；不会删除 ADO 工单和查询。会话回到“未归入项目”，目录和会话本身不受影响。';

type ProjectFormProps = {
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
}: ProjectFormProps) {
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
      const updated = (res?.project as WorkbenchProject | undefined) ?? undefined;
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
      <h3 className="text-sm font-semibold text-foreground">名称和说明</h3>

      <form onSubmit={(event) => void handleSubmit(event)} className="space-y-3">
        <div className="space-y-1.5">
          <label className="block text-xs font-medium text-foreground" htmlFor="project-settings-name">
            项目名称
          </label>
          <Input
            id="project-settings-name"
            value={name}
            maxLength={80}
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
            maxLength={2000}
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

const AUTO_DRIVE_CHOICES = [
  { value: 'on', label: '打开：项目会话新建的 PR 自动持续攻坚' },
  { value: 'off', label: '关闭：在会话的「全面贯彻」里手动点「持续攻坚」' },
];

/** Whether the project's new PRs get 持续攻坚 by themselves. */
function AutoDriveDialog({ project, portalApi, onProjectUpdated, onNotify, onClose }: ProjectFormProps & { onClose: () => void }) {
  const [choice, setChoice] = useState(project.autoDrive ? 'on' : 'off');
  return (
    <FormDialog
      title="自动推进"
      submitLabel="保存"
      onClose={onClose}
      onSubmit={async () => {
        const answer = await portalApi.projects.update(project.id, { autoDrive: choice === 'on' });
        onNotify?.(choice === 'on' ? '自动推进已打开' : '自动推进已关闭', 'success');
        await onProjectUpdated?.((answer?.project as WorkbenchProject | undefined) ?? undefined);
      }}
    >
      <p className="text-xs leading-relaxed text-muted-foreground">{AUTO_DRIVE_HINT}</p>
      <div role="radiogroup" aria-label="自动推进" className="space-y-2">
        {AUTO_DRIVE_CHOICES.map(({ value, label }) => (
          <label key={value} className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
            <input type="radio" name="auto-drive" value={value} checked={choice === value} onChange={() => setChoice(value)} />
            {label}
          </label>
        ))}
      </div>
    </FormDialog>
  );
}

/**
 * The project page's 设置 tab: name and description, main folder and
 * repositories, directories, 自动推进, how work items are diagnosed, and
 * deleting the project.
 */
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
  const [editingAutoDrive, setEditingAutoDrive] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const handleConfirmDelete = async () => {
    if (deleting) return;
    setDeleting(true);
    try {
      await portalApi.projects.delete(project.id);
      setDeleteDialogOpen(false);
      onNotify?.(`已删除项目「${project.name}」`, 'success');
      onProjectDeleted?.(project.id);
    } catch (err) {
      onNotify?.(`没有删除项目：${errorMessage(err)}`, 'error');
    } finally {
      setDeleting(false);
    }
  };

  // Both are absent while it is off.
  const autoDrive = Boolean(project.autoDrive);
  const autoDriveSince = autoDrive ? relativeTime(project.autoDriveSince, now) : '';

  return (
    <div className="space-y-4" data-testid="project-settings-tab">
      <ProjectIdentityForm
        key={`${project.id}:${project.name}:${project.description ?? ''}`}
        project={project}
        portalApi={portalApi}
        onProjectUpdated={onProjectUpdated}
        onNotify={onNotify}
      />

      <ProjectHomeSettings
        project={project}
        machines={machines}
        portalApi={portalApi}
        transportRegistry={transportRegistry}
        onProjectUpdated={onProjectUpdated}
        onNotify={onNotify}
      />

      <ProjectDirectorySettings project={project} machines={machines} />

      <section className="space-y-3 rounded-lg border border-border bg-card p-4" data-testid="project-autodrive-settings">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <GitPullRequest className="size-4 text-muted-foreground" />
            <h3 className="text-sm font-semibold text-foreground">自动推进</h3>
            <Badge variant={autoDrive ? 'default' : 'outline'} className="px-1.5 py-0 text-[10px]">
              {autoDrive ? '已打开' : '已关闭'}
            </Badge>
          </div>
          <Button type="button" variant="outline" size="sm" className="h-8 text-xs" onClick={() => setEditingAutoDrive(true)}>
            修改…
          </Button>
        </div>
        <p className="text-xs text-foreground">
          {autoDrive
            ? `开：项目会话新建的 PR 自动持续攻坚${autoDriveSince ? `（${autoDriveSince}打开）` : ''}`
            : '关：在会话的「全面贯彻」里手动点「持续攻坚」'}
        </p>
        <p className="text-[11px] leading-relaxed text-muted-foreground">{AUTO_DRIVE_HINT}</p>
      </section>

      <AdoDiagnosisSettings project={project} portalApi={portalApi} onNotify={onNotify} />

      <section className="space-y-3 rounded-lg border border-destructive/30 bg-card p-4" data-testid="project-danger-settings">
        <div className="flex items-center gap-2">
          <AlertTriangle className="size-4 text-destructive" />
          <h3 className="text-sm font-semibold text-foreground">删除项目</h3>
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground">{DELETE_EFFECT}</p>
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
      </section>

      {editingAutoDrive && (
        <AutoDriveDialog
          project={project}
          portalApi={portalApi}
          onProjectUpdated={onProjectUpdated}
          onNotify={onNotify}
          onClose={() => setEditingAutoDrive(false)}
        />
      )}

      <Dialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
        <DialogContent className="w-[calc(100%-2rem)] max-w-md p-5">
          <div className="space-y-4">
            <DialogTitle className="not-sr-only text-base font-semibold text-destructive">
              删除项目「{project.name}」？
            </DialogTitle>
            <p className="text-xs leading-relaxed text-muted-foreground">{DELETE_EFFECT}</p>
            <div className="flex justify-end gap-2 pt-1">
              <Button type="button" variant="outline" size="sm" disabled={deleting} onClick={() => setDeleteDialogOpen(false)}>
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

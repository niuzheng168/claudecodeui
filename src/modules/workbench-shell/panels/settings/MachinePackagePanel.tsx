import { useState } from 'react';
import { ChevronDown, ChevronRight, Copy, Download, Package } from 'lucide-react';

import { errorMessage } from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import {
  downloadMachineArtifact,
  machineArtifactFilename,
} from '@/modules/workbench-shell/panels/settings/machineDownloads';
import type { MachineSetupSummary } from '@/modules/workbench-shell/panels/settings/settingsUtils';
import type { NotifyFn } from '@/modules/workbench-shell/store';
import { Badge, Button } from '@/shared/ui';
import { cn } from '@/shared/utils';

type MachinePackagePanelProps = { setup: MachineSetupSummary; onNotify: NotifyFn };

function updateCommands({ runtimePackage }: MachineSetupSummary): string {
  if (!runtimePackage) return '完整运行包暂不可用，请稍后刷新。';
  const { filename, sha256 } = runtimePackage;
  return [
    '# 推荐：直接从门户拉取并更新到最新包（支持全平台）',
    'codey update --latest',
    '',
    '# 或手动下载离线包后更新：',
    `codey update ${filename} --sha256 ${sha256} --check`,
    `codey update ${filename} --sha256 ${sha256}`,
  ].join('\n');
}

/** Used by MachinesSection: the published Codey package and how to update a machine from its own terminal. */
export function MachinePackagePanel({ setup, onNotify }: MachinePackagePanelProps) {
  // Folded away until asked for: updates usually go through the machines' own buttons.
  const [open, setOpen] = useState(false);
  // How the last download went, shown below the commands that use the file.
  const [download, setDownload] = useState({ running: false, text: '', isError: false });
  const filename = machineArtifactFilename('package', setup);
  const commands = updateCommands(setup);

  const downloadPackage = async () => {
    if (!filename || download.running) return;
    setDownload({ running: true, text: `正在下载 ${filename}。文件不含节点凭据，${setup.runtimePlatforms} 共用。`, isError: false });
    try {
      await downloadMachineArtifact('package', filename);
      setDownload({ running: false, text: `已准备好 ${filename}。请在目标机器按上方命令检查并更新，Portal 不会启动更新任务。`, isError: false });
    } catch (error) {
      setDownload({ running: false, text: `下载失败：${errorMessage(error)}。请重试。`, isError: true });
    }
  };

  const copyCommands = async () => {
    try {
      await navigator.clipboard.writeText(commands);
      onNotify('更新命令已复制', 'success');
    } catch {
      onNotify('复制失败，请手动复制命令', 'error');
    }
  };

  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <div className="mt-4 rounded-lg border border-border/80 bg-muted/20">
      <button
        type="button"
        className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-sm font-medium text-foreground hover:bg-muted/40"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        data-testid="machines-package-toggle"
      >
        <span className="flex items-center gap-2">
          <Chevron className="size-4 text-muted-foreground" aria-hidden="true" />
          <Package className="size-4 text-muted-foreground" aria-hidden="true" />
          安装包与本机更新
        </span>
        <Badge variant="secondary" className="font-mono text-xs">
          {setup.enabled && setup.version ? `已发布 Codey ${setup.version}` : '暂无可用发行包'}
        </Badge>
      </button>

      {open && (
        <div className="space-y-3 border-t border-border/70 px-3.5 py-3 text-xs">
          {setup.runtimePlatforms && <p className="text-muted-foreground">{setup.runtimePlatforms}</p>}
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!filename || download.running}
            onClick={() => void downloadPackage()}
            data-testid="machines-package-download"
          >
            <Download className="mr-1.5 size-3.5" aria-hidden="true" />
            {download.running ? '正在下载…' : '下载运行 / 更新包'}
          </Button>
          <p className="text-muted-foreground">
            可以直接点机器上的按钮远程一键更新，也可以在目标机器终端运行以下命令更新：
          </p>
          <div className="relative">
            <pre className="overflow-x-auto rounded-md border border-border bg-background p-3 font-mono text-xs text-foreground">
              <code>{commands}</code>
            </pre>
            {setup.runtimePackage && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="absolute right-1.5 top-1.5 h-7 px-2 text-xs"
                onClick={() => void copyCommands()}
              >
                <Copy className="mr-1 size-3.5" aria-hidden="true" />
                复制
              </Button>
            )}
          </div>
          {download.text && (
            <p className={cn(download.isError ? 'text-destructive' : 'text-muted-foreground')} role="status">{download.text}</p>
          )}
          <p className="text-muted-foreground">
            状态与诊断：<code className="rounded bg-muted px-1 py-0.5 font-mono">codey status</code> ·{' '}
            <code className="rounded bg-muted px-1 py-0.5 font-mono">codey doctor</code>
            。发行包版本不代表节点已更新，当前版本见下方节点卡片。
          </p>
        </div>
      )}
    </div>
  );
}

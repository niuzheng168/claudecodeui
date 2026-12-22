import { useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Download } from 'lucide-react';

import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import { errorMessage } from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import {
  SettingsDialog,
  SettingsField,
  SettingsFormDialog,
} from '@/modules/workbench-shell/panels/settings/SettingsDialog';
import {
  downloadMachineArtifact,
  machineArtifactFilename,
} from '@/modules/workbench-shell/panels/settings/machineDownloads';
import type {
  MachineSetupSummary,
  SettingsNodeRecord,
} from '@/modules/workbench-shell/panels/settings/settingsUtils';
import { Button, Input } from '@/shared/ui';
import { cn } from '@/shared/utils';

const HEX_COLOR = /^#[0-9a-f]{6}$/i;
const DEFAULT_ACCENT = '#60a5fa';

type EditMachineDialogProps = {
  portalApi: PortalApiClient;
  node: SettingsNodeRecord;
  onSaved: (changes: Pick<SettingsNodeRecord, 'name' | 'region' | 'accent'>) => void;
  onClose: () => void;
};

/** Used by MachinesSection for a machine's name, region and color. */
export function EditMachineDialog({ portalApi, node, onSaved, onClose }: EditMachineDialogProps) {
  // What is typed, saved together when the dialog is submitted.
  const [name, setName] = useState(node.name ?? '');
  const [region, setRegion] = useState(node.region ?? '');
  const [accent, setAccent] = useState(HEX_COLOR.test(node.accent ?? '') ? node.accent! : DEFAULT_ACCENT);

  const save = async () => {
    const answer = await portalApi.settings.updateNode(node.id, { name: name.trim(), region: region.trim(), accent });
    const saved = answer.node as SettingsNodeRecord | undefined;
    onSaved({ name: saved?.name ?? name.trim(), region: saved?.region ?? region.trim(), accent: saved?.accent ?? accent });
  };

  return (
    <SettingsFormDialog title={`「${node.name || node.id}」`} submitLabel="保存" onSubmit={save} onClose={onClose}>
      <SettingsField label="名称">
        <Input value={name} onChange={(event) => setName(event.target.value)} maxLength={80} required data-testid="machine-name-input" />
      </SettingsField>
      <SettingsField label="区域">
        <Input
          value={region}
          onChange={(event) => setRegion(event.target.value)}
          maxLength={80}
          placeholder="例如 东京"
          data-testid="machine-region-input"
        />
      </SettingsField>
      <SettingsField label="颜色">
        <input
          type="color"
          value={accent}
          onChange={(event) => setAccent(event.target.value)}
          className="h-9 w-16 rounded-md border border-input bg-transparent p-1"
          data-testid="machine-accent-input"
        />
      </SettingsField>
    </SettingsFormDialog>
  );
}

type RemoveMachineDialogProps = {
  portalApi: PortalApiClient;
  node: SettingsNodeRecord;
  onRemoved: () => void;
  onClose: () => void;
};

/** Used by MachinesSection before a machine leaves the account. */
export function RemoveMachineDialog({ portalApi, node, onRemoved, onClose }: RemoveMachineDialogProps) {
  const name = node.name || node.id;
  return (
    <SettingsFormDialog
      title={`移除「${name}」`}
      submitLabel="移除"
      isDanger
      onClose={onClose}
      onSubmit={async () => {
        await portalApi.settings.removeNode(node.id);
        onRemoved();
      }}
    >
      <p className="text-sm text-muted-foreground">
        从你的账号移除「{name}」？不会删除机器上的文件或停止服务，但这台机器的门户访问会被撤销。
      </p>
    </SettingsFormDialog>
  );
}

const REGISTRATION_LIMIT_BYTES = 32 * 1024;
/** The Portal waits up to a minute for the machine's tunnel before it checks the machine. */
const ACTIVATE_TIMEOUT_MS = 90_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** The registration file's content and how the machine connects, or why it is not one. */
async function readRegistration(file: File | undefined): Promise<{ registration: Record<string, unknown>; mode: unknown }> {
  if (!file || file.size > REGISTRATION_LIMIT_BYTES) throw new Error('请选择已配置机器的注册 JSON（不超过 32 KB）');
  let registration: unknown;
  try {
    registration = JSON.parse(await file.text());
  } catch {
    throw new Error('注册文件不是有效 JSON');
  }
  const complete =
    isRecord(registration)
    && registration.schema === 2
    && isRecord(registration.package)
    && isRecord(registration.machine)
    && isRecord(registration.credentials);
  if (complete && isRecord(registration)) {
    const mode = (registration.machine as Record<string, unknown>).networkMode;
    const token = registration.devTunnelConnectToken;
    // Only a Dev Tunnel machine brings a token; the Portal issues the others their tunnel.
    if (mode === 'frp' || mode === 'cloudflare' || (typeof token === 'string' && token.trim())) {
      return { registration, mode };
    }
  }
  throw new Error('请选择结构完整的 schema 2 机器注册文件');
}

function activationText(mode: unknown): string {
  if (mode === 'frp') return '正在等待本机 frpc 连接 frp 网关并验证机器（最长约 1 分钟）。请勿关闭此页面…';
  if (mode === 'cloudflare') {
    return '正在创建 Cloudflare 隧道并等待本机 cloudflared 连接、验证机器（最长约 1 分钟）。请勿关闭此页面…';
  }
  return '正在通过 HTTPS Portal 验证并添加机器。请勿关闭此页面…';
}

type AddMachineDialogProps = {
  portalApi: PortalApiClient;
  setup: MachineSetupSummary;
  onAdded: (notice: string) => void;
  onClose: () => void;
};

/** Used by MachinesSection: the install Skill to download, then the registration file the machine wrote. */
export function AddMachineDialog({ portalApi, setup, onAdded, onClose }: AddMachineDialogProps) {
  const fileRef = useRef<HTMLInputElement | null>(null);
  // How the download and the registration stand, each below its own step.
  const [download, setDownload] = useState({ running: false, text: '', isError: false });
  const [activation, setActivation] = useState({ running: false, text: '', isError: false });
  const filename = machineArtifactFilename('skill', setup);

  const downloadSkill = async () => {
    if (!filename || download.running) return;
    setDownload({ running: true, text: `正在下载 ${filename}。文件不含节点凭据，${setup.runtimePlatforms} 共用。`, isError: false });
    try {
      await downloadMachineArtifact('skill', filename);
      setDownload({
        running: false,
        text: `已准备好 ${filename}。${setup.runtimePlatforms} 使用同一份 npm 包；在目标机器按 SKILL.md 安装。`,
        isError: false,
      });
    } catch (error) {
      setDownload({ running: false, text: `下载失败：${errorMessage(error)}。请重试。`, isError: true });
    }
  };

  const activate = async (event: FormEvent) => {
    event.preventDefault();
    if (activation.running) return;
    setActivation({ running: true, text: '', isError: false });
    try {
      const { registration, mode } = await readRegistration(fileRef.current?.files?.[0]);
      setActivation({ running: true, text: activationText(mode), isError: false });
      const { node, verification } = await portalApi.request<{
        node: { name?: string; id: string };
        verification?: { usage?: boolean };
      }>('/api/settings/machines/activate', { method: 'POST', body: registration, timeoutMs: ACTIVATE_TIMEOUT_MS });
      const checked = verification?.usage === false
        ? 'Copilot 配额暂不可用；本地 Token 统计、History、Workspace SSO 已验通。'
        : '用量、History、Workspace SSO 已验通。';
      onAdded(`机器已验通并添加：${node.name || node.id}。${checked}请立即删除 codey-machine-registration.json。`);
      onClose();
    } catch (error) {
      setActivation({ running: false, text: errorMessage(error, '验证失败'), isError: true });
    }
  };

  const status = ({ text, isError }: { text: string; isError: boolean }) =>
    text && <p className={cn('text-xs', isError ? 'text-destructive' : 'text-muted-foreground')} role="status">{text}</p>;

  return (
    <SettingsDialog title="添加机器" onClose={onClose} className="max-w-lg">
      <form className="space-y-4" onSubmit={(event) => void activate(event)} data-testid="add-machine-dialog">
        <div className="space-y-2">
          <h3 className="text-sm font-medium text-foreground">1. 下载共用安装 Skill</h3>
          <p className="text-xs text-muted-foreground">
            {filename
              ? `Codey ${setup.version}（统一 npm 包） · ${setup.runtimePlatforms}${setup.skillMb ? ` · Skill 约 ${setup.skillMb} MB` : ''}`
              : `Codey 共用安装 Skill 暂不可用。${setup.reason || '请先发布完整跨平台安装包。'}`}
          </p>
          {setup.enabled && setup.managedPlatforms && (
            <p className="text-xs text-muted-foreground">完整节点安装：{setup.managedPlatforms}</p>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!filename || download.running}
            onClick={() => void downloadSkill()}
            data-testid="add-machine-download"
          >
            <Download className="mr-1.5 size-3.5" aria-hidden="true" />
            下载 Codey 安装 Skill（.zip）
          </Button>
          {status(download)}
        </div>

        <div className="space-y-2">
          <h3 className="text-sm font-medium text-foreground">2. 上传机器注册 JSON</h3>
          <p className="text-xs text-muted-foreground">
            在目标机器按 Skill 完成安装并生成 schema 2 注册文件（codey-machine-registration.json）后，在此上传并验证。
          </p>
          <SettingsField label="注册文件（不超过 32 KB）">
            <input
              ref={fileRef}
              type="file"
              accept=".json,application/json"
              required
              className="text-sm text-foreground"
              data-testid="add-machine-file"
            />
          </SettingsField>
          {status(activation)}
        </div>

        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" size="sm" onClick={onClose}>关闭</Button>
          <Button type="submit" size="sm" disabled={activation.running} data-testid="add-machine-submit">
            验证并添加机器
          </Button>
        </div>
      </form>
    </SettingsDialog>
  );
}

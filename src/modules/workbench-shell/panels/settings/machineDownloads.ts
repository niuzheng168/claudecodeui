import type { MachineSetupSummary } from '@/modules/workbench-shell/panels/settings/settingsUtils';
import { returnToCodeyLogin } from '@/shared/utils';

/** `skill`: the zip that installs a new machine. `package`: the npm package a machine updates to. */
export type MachineArtifact = 'skill' | 'package';

const ARTIFACTS: Readonly<Record<MachineArtifact, { url: string; contentType: string; name: string }>> = Object.freeze({
  skill: { url: '/api/settings/machines/shared-skill', contentType: 'application/zip', name: 'Codey 安装 Skill' },
  package: { url: '/api/settings/machines/npm', contentType: 'application/gzip', name: 'Codey 运行包' },
});

export function machineArtifactFilename(artifact: MachineArtifact, setup: MachineSetupSummary): string | null {
  if (artifact === 'package') return setup.runtimePackage?.filename ?? null;
  return setup.skillAvailable ? setup.skillFilename : null;
}

function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** Downloads the published file, and only that one: a release that changed meanwhile, or half a file, is refused. */
export async function downloadMachineArtifact(artifact: MachineArtifact, filename: string): Promise<void> {
  const { url, contentType, name } = ARTIFACTS[artifact];
  const response = await fetch(url, {
    method: 'POST',
    mode: 'same-origin',
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    referrerPolicy: 'same-origin',
    headers: { accept: contentType },
  });
  if (response.status === 401) {
    returnToCodeyLogin();
    throw new Error('请重新登录后下载');
  }
  if (!response.ok) {
    const answer = (await response.json().catch(() => null)) as { error?: unknown } | null;
    throw new Error(typeof answer?.error === 'string' && answer.error ? answer.error : `HTTP ${response.status}`);
  }
  const served = /^attachment;\s*filename="([^"]+)"$/i.exec(response.headers.get('content-disposition') ?? '')?.[1];
  if (response.headers.get('content-type')?.split(';')[0].trim() !== contentType || !served) {
    throw new Error(`服务器未返回 ${name}，请刷新页面后重试`);
  }
  if (served !== filename) throw new Error('发行包已变化或文件名不匹配，请刷新后重试');
  const blob = await response.blob();
  const length = response.headers.get('content-length');
  if (!blob.size || (length !== null && Number(length) !== blob.size)) {
    throw new Error('配置包下载不完整，请重新下载');
  }
  saveBlob(blob, filename);
}

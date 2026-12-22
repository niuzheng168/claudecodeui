export const NETWORK_LABELS: Readonly<Record<string, string>> = Object.freeze({
  devtunnel: 'DevTunnel',
  frp: 'frp',
  cloudflare: 'Cloudflare',
});

export const PLATFORM_LABELS: Readonly<Record<string, string>> = Object.freeze({
  'linux-x64': 'Linux x64',
  'windows-x64': 'Windows x64',
  'macos-arm64': 'macOS Apple Silicon',
  'macos-x64': 'macOS Intel',
});

export type MachineSetupSummary = {
  enabled: boolean;
  version: string | null;
  runtimePlatforms: string;
  managedPlatforms: string;
  skillFilename: string | null;
  skillAvailable: boolean;
  skillMb: number | null;
  reason: string;
  runtimePackage: { filename: string; sha256: string } | null;
};

/** Parse published machine setup metadata from `/api/settings` or `/api/settings/node-status`. */
export function describeMachineSetup(
  setup: Record<string, unknown> | null | undefined,
): MachineSetupSummary {
  const rawVersion = typeof setup?.codey === 'string' ? setup.codey : '';
  const version = /^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/i.test(rawVersion) ? rawVersion : null;

  const rawRuntimePlatforms = Array.isArray(setup?.runtimePlatforms) ? setup.runtimePlatforms : [];
  const runtimePlatformIds = rawRuntimePlatforms.filter(
    (platform): platform is string =>
      typeof platform === 'string' && Object.prototype.hasOwnProperty.call(PLATFORM_LABELS, platform),
  );
  const runtimePlatforms = runtimePlatformIds.map((platform) => PLATFORM_LABELS[platform]).join(' / ');

  const rawManagedPlatforms = Array.isArray(setup?.managedInstallPlatforms)
    ? setup.managedInstallPlatforms
    : ['linux-x64'];
  const managedPlatforms = rawManagedPlatforms
    .filter(
      (platform): platform is string =>
        typeof platform === 'string' && Object.prototype.hasOwnProperty.call(PLATFORM_LABELS, platform),
    )
    .map((platform) => PLATFORM_LABELS[platform])
    .join(' / ');

  const skillFilename = version ? `codey-${version}.zip` : null;
  const skillAvailable = Boolean(
    skillFilename &&
      setup?.enabled &&
      setup.sharedSkillAvailable &&
      ['linux-x64', 'windows-x64'].every((platform) => runtimePlatformIds.includes(platform)),
  );

  const npmFile = typeof setup?.npmFile === 'string' ? setup.npmFile : '';
  const npmSha256 = typeof setup?.npmSha256 === 'string' ? setup.npmSha256 : '';
  const runtimePackage =
    setup?.enabled &&
    setup.npmAvailable &&
    /^codey-\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?\.tgz$/i.test(npmFile) &&
    npmFile === `codey-${version}.tgz` &&
    /^[a-f0-9]{64}$/.test(npmSha256)
      ? { filename: npmFile, sha256: npmSha256 }
      : null;

  const rawSkillBytes =
    typeof setup?.sharedSkillBytes === 'number' ? setup.sharedSkillBytes : Number.NaN;

  return {
    enabled: Boolean(setup?.enabled),
    version,
    runtimePlatforms,
    managedPlatforms,
    skillFilename,
    skillAvailable,
    skillMb: Number.isFinite(rawSkillBytes) ? Math.ceil(rawSkillBytes / 1024 / 1024) : null,
    reason: typeof setup?.reason === 'string' ? setup.reason : '',
    runtimePackage,
  };
}

export type CodeyComponentInfo = {
  source?: string;
  version?: string;
  commit?: string;
  releaseId?: string;
  nodeMajor?: number | string;
};

export type SettingsNodeHealth = {
  reachable?: boolean;
  version?: string | null;
  checkedAt?: number;
  codey?: CodeyComponentInfo;
};

/** A machine of the account, from `/api/settings`. */
export type SettingsNodeRecord = {
  id: string;
  name?: string;
  accent?: string;
  networkMode?: string;
  platform?: string;
  region?: string;
  workspaceAvailable?: boolean;
  workspaceHealth?: SettingsNodeHealth | null;
  components?: {
    codey?: CodeyComponentInfo | null;
  } | null;
  [key: string]: unknown;
};

/** The machines in a `/api/settings` or `/api/settings/node-status` answer. */
export function readSettingsNodes(payload: unknown): SettingsNodeRecord[] {
  const nodes = payload && typeof payload === 'object' ? (payload as { nodes?: unknown }).nodes : null;
  return (Array.isArray(nodes) ? nodes : []).filter(
    (node): node is SettingsNodeRecord =>
      Boolean(node && typeof node === 'object' && typeof (node as SettingsNodeRecord).id === 'string' && (node as SettingsNodeRecord).id),
  );
}

/** `/api/settings/node-status` answers only each machine's health; the rest of what is known about it stays. */
export function mergeNodeStatus(
  nodes: readonly SettingsNodeRecord[],
  status: readonly SettingsNodeRecord[],
): SettingsNodeRecord[] {
  const byId = new Map(status.map((node) => [node.id, node]));
  return nodes.map((node) => (byId.has(node.id) ? { ...node, ...byId.get(node.id) } : node));
}

/**
 * The Codey a machine's health check saw running. A health check that names no
 * Codey may still carry CloudCLI's own version, which says nothing about Codey.
 */
export function verifiedCodey(node: Pick<SettingsNodeRecord, 'workspaceHealth' | 'components'>): CodeyComponentInfo | null {
  const health = node.workspaceHealth;
  const component = node.components?.codey;
  if (health?.reachable && component?.source === 'workspace_health' && component.version === health.version) {
    return component;
  }
  return health?.codey?.version ? health.codey : null;
}

/** When something last happened, in words. */
export function relativeTime(time: number | null | undefined, now: number): string {
  if (!time) return '';
  const minutes = Math.round((now - time) / 60_000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days} 天前`;
  return new Date(time).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
}

/** A date and time as the settings pages write it. */
export function formatFullTime(value: string | number | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('zh-CN', { hour12: false });
}

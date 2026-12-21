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

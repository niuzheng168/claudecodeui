import { useState } from 'react';
import { ArrowUpRight, BarChart3, RotateCcw, Server, Settings as SettingsIcon, Shield, Users } from 'lucide-react';

import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import { AdminPanel } from '@/modules/workbench-shell/panels/admin';
import { AndroidSection } from '@/modules/workbench-shell/panels/settings/AndroidSection';
import { MachinesSection } from '@/modules/workbench-shell/panels/settings/MachinesSection';
import { SecuritySection } from '@/modules/workbench-shell/panels/settings/SecuritySection';
import type { SecurityPrincipalSummary } from '@/modules/workbench-shell/panels/settings/SecuritySection';
import { UsagePanel } from '@/modules/workbench-shell/panels/usage/UsagePanel';
import type { UsagePanelProps } from '@/modules/workbench-shell/panels/usage/UsagePanel';
import type {
  NotifyFn,
  WorkbenchMachineSummary,
  WorkbenchProject,
  WorkbenchSessionSummary,
} from '@/modules/workbench-shell/store';
import { Badge } from '@/shared/ui';
import { cn } from '@/shared/utils';

export type SettingsSectionFilter = 'all' | 'machines' | 'security' | 'usage' | 'admin';

export type SettingsPanelProps = {
  /** Unified Portal API client. */
  portalApi: PortalApiClient;
  /** Optional account machines; falls back to `WorkbenchStoreContext`. */
  machines?: readonly WorkbenchMachineSummary[];
  /** Optional account projects forwarded to the embedded Usage tab. */
  projects?: readonly WorkbenchProject[];
  /** Optional known sessions forwarded to the embedded Usage tab. */
  sessions?: readonly WorkbenchSessionSummary[];
  /** Forwarded to the embedded Usage tab. */
  unlistedProject?: UsagePanelProps['unlistedProject'];
  /** The signed-in account; `role: 'admin'` brings the 管理 section. */
  principal?: SecurityPrincipalSummary | null;
  /** Explicit URL for the Legacy Workbench escape hatch. Defaults to `'/workbench?legacy=1'`. */
  legacyFallbackUrl?: string;
  /** Optional UI release identifier shown in the header. */
  uiRelease?: string;
  /** Initial visible section when uncontrolled (`'all' | 'machines' | 'security' | 'usage' | 'admin'`). Defaults to `'all'`. */
  initialSection?: SettingsSectionFilter;
  /** Optional controlled active section filter. */
  section?: SettingsSectionFilter;
  /** Invoked when the user switches section filter pills. */
  onSectionChange?: (section: SettingsSectionFilter) => void;
  /** Invoked after primary node designation changes. */
  onMainNodeChange?: (nodeId: string | null) => void;
  /** Invoked when the user triggers a machine status refresh. */
  onRefreshMachines?: () => Promise<void> | void;
  /** Optional handler to jump into a session from the embedded Usage breakdown. */
  onOpenSession?: (nodeId: string, sessionId: string) => void;
  /** Optional global toast notifier. */
  onNotify?: NotifyFn;
  className?: string;
};

const SECTION_PILLS: ReadonlyArray<{
  id: SettingsSectionFilter;
  label: string;
}> = [
  { id: 'all', label: '通用' },
  { id: 'machines', label: '机器与主节点' },
  { id: 'security', label: '账号与安全' },
  { id: 'usage', label: '用量' },
  { id: 'admin', label: '管理' },
];

const NOOP_NOTIFY: NotifyFn = () => {};

function persistLegacyShellPreference(): void {
  if (typeof document !== 'undefined') {
    document.cookie = 'codey_workbench_shell=legacy; Path=/; Max-Age=31536000; SameSite=Lax';
  }
}

/**
 * Used by WorkbenchShellApp for 设置: the main node and machines, login
 * security, usage and, for administrators, 管理 — with a way back to the
 * classic Workbench (`/workbench?legacy=1`).
 */
export function SettingsPanel({
  portalApi,
  machines,
  projects,
  sessions,
  unlistedProject,
  principal,
  legacyFallbackUrl = '/workbench?legacy=1',
  uiRelease,
  initialSection = 'all',
  section: controlledSection,
  onSectionChange,
  onMainNodeChange,
  onRefreshMachines,
  onOpenSession,
  onNotify = NOOP_NOTIFY,
  className,
}: SettingsPanelProps) {
  const [uncontrolledSection, setUncontrolledSection] =
    useState<SettingsSectionFilter>(initialSection);
  const isAdmin = principal?.role === 'admin';
  const requestedSection = controlledSection ?? uncontrolledSection;
  const activeSection = requestedSection === 'admin' && !isAdmin ? 'all' : requestedSection;

  const handleSectionSelect = (next: SettingsSectionFilter) => {
    if (controlledSection === undefined) {
      setUncontrolledSection(next);
    }
    onSectionChange?.(next);
  };

  const showUsage = activeSection === 'usage';
  const showAdmin = activeSection === 'admin';
  const showMachines = activeSection === 'all' || activeSection === 'machines';
  const showSecurity = activeSection === 'all' || activeSection === 'security';

  return (
    <div
      className={cn(
        'mx-auto flex w-full flex-col gap-6 px-4 py-6 sm:px-6',
        showUsage || showAdmin ? 'max-w-6xl' : 'max-w-5xl',
        className,
      )}
      data-testid="settings-panel"
    >
      {/* ── Panel Header ── */}
      <header className="flex flex-wrap items-start justify-between gap-4 border-b border-border pb-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <SettingsIcon className="size-5 text-muted-foreground" aria-hidden="true" />
            <h1 className="text-xl font-semibold tracking-tight text-foreground">设置</h1>
            {uiRelease && (
              <Badge variant="outline" className="font-mono text-xs">
                {uiRelease}
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            管理主节点、机器与远程更新，查看多机 Token 用量与配额，以及账号登录安全与 API 访问令牌。
          </p>
        </div>

        <a
          href={legacyFallbackUrl}
          onClick={persistLegacyShellPreference}
          className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
          data-testid="legacy-workbench-link-header"
        >
          <RotateCcw className="size-3.5 text-muted-foreground" aria-hidden="true" />
          切换到旧版工作台
          <ArrowUpRight className="size-3.5 text-muted-foreground" aria-hidden="true" />
        </a>
      </header>

      {/* ── Section Filter Pills ── */}
      <div
        className="flex flex-wrap items-center gap-1.5"
        role="tablist"
        aria-label="设置分区"
      >
        {SECTION_PILLS.filter((pill) => pill.id !== 'admin' || isAdmin).map((pill) => {
          const selected = activeSection === pill.id;
          return (
            <button
              key={pill.id}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => handleSectionSelect(pill.id)}
              className={cn(
                'inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors',
                selected
                  ? 'border-primary bg-primary text-primary-foreground'
                  : 'border-border bg-background text-muted-foreground hover:bg-accent hover:text-accent-foreground',
              )}
              data-testid={`settings-section-pill-${pill.id}`}
            >
              {pill.id === 'machines' && <Server className="size-3.5" aria-hidden="true" />}
              {pill.id === 'security' && <Shield className="size-3.5" aria-hidden="true" />}
              {pill.id === 'usage' && <BarChart3 className="size-3.5" aria-hidden="true" />}
              {pill.id === 'admin' && <Users className="size-3.5" aria-hidden="true" />}
              {pill.label}
            </button>
          );
        })}
      </div>

      {/* ── Embedded Multi-Machine Usage Tab ── */}
      {showUsage && (
        <UsagePanel
          portalApi={portalApi}
          machines={machines}
          projects={projects}
          sessions={sessions}
          unlistedProject={unlistedProject}
          onOpenSession={onOpenSession}
        />
      )}

      {/* ── Administration ── */}
      {showAdmin && <AdminPanel portalApi={portalApi} principal={principal} onNotify={onNotify} />}

      {showSecurity && <AndroidSection portalApi={portalApi} onNotify={onNotify} />}

      {/* ── Machines & Primary Node Section ── */}
      {showMachines && (
        <MachinesSection
          portalApi={portalApi}
          machines={machines}
          onMainNodeChange={onMainNodeChange}
          onRefreshMachines={onRefreshMachines}
          onNotify={onNotify}
        />
      )}

      {/* ── Security & Account Section ── */}
      {showSecurity && (
        <SecuritySection
          portalApi={portalApi}
          principal={principal}
          onNotify={onNotify}
        />
      )}

      {/* ── Explicit Legacy Workbench Escape Hatch Card ── */}
      <section
        className="rounded-xl border border-dashed border-border bg-muted/20 p-5"
        aria-labelledby="settings-legacy-escape-heading"
        data-testid="legacy-workbench-escape-card"
      >
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="space-y-1">
            <h2
              id="settings-legacy-escape-heading"
              className="text-sm font-semibold text-foreground"
            >
              旧版工作台回退入口
            </h2>
            <p className="text-xs text-muted-foreground">
              如果遇到新版界面的问题，可以随时切回旧版工作台，不会丢失任何会话或项目数据。
            </p>
          </div>
          <a
            href={legacyFallbackUrl}
            onClick={persistLegacyShellPreference}
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-border bg-card px-3.5 text-xs font-medium text-foreground shadow-sm transition-colors hover:bg-accent hover:text-accent-foreground"
            data-testid="legacy-workbench-link-footer"
          >
            切换到旧版工作台（Legacy Workbench）
            <ArrowUpRight className="size-3.5 text-muted-foreground" aria-hidden="true" />
          </a>
        </div>
      </section>
    </div>
  );
}

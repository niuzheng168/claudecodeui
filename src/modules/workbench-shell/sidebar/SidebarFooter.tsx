import { useState } from 'react';
import type { MouseEvent } from 'react';
import { Moon, RotateCw, Server, Settings, Sun } from 'lucide-react';

import { useWorkbenchActions } from '@/modules/workbench-shell/actions';
import { countMachines, isSameView } from '@/modules/workbench-shell/sidebar/sidebarModel';
import { setSidebarView, useSidebarUi, useSidebarUiStore } from '@/modules/workbench-shell/sidebar/sidebarUi';
import { useWorkbenchFields, useWorkbenchKey } from '@/modules/workbench-shell/store';
import { cn } from '@/shared/utils';

export type SidebarPrincipal = { username?: string; role?: string };

type SidebarFooterProps = {
  principal?: SidebarPrincipal | null;
  isDarkMode?: boolean;
  onToggleTheme?: () => void;
  legacyUrl?: () => string;
};

/** A link, so the classic page can be opened beside this one as well. */
function LegacySwitch({ legacyUrl }: { legacyUrl: () => string }) {
  const switchToClassic = (event: MouseEvent<HTMLAnchorElement>) => {
    // The Portal keeps to the page picked last.
    document.cookie = 'codey_workbench_shell=legacy; Path=/; Max-Age=31536000; SameSite=Lax';
    // Another page may be on screen since this link was rendered.
    event.currentTarget.href = legacyUrl();
  };
  return (
    <div className="wb-sidebar-mode">
      <a
        id="wb-new-ui-toggle"
        className="wb-new-ui-toggle"
        href={legacyUrl()}
        role="switch"
        aria-checked="true"
        aria-label="切换新版界面 (New UI)"
        title="当前为新版界面，点击切回旧版工作台"
        onClick={switchToClassic}
      >
        <span className="wb-new-ui-toggle-meta">
          <span className="wb-new-ui-toggle-label">新版界面</span>
        </span>
        <span className="wb-new-ui-toggle-track" aria-hidden="true"><span className="wb-new-ui-toggle-thumb" /></span>
      </a>
    </div>
  );
}

/** Used by `WorkbenchSidebar` as its foot: machines, settings, the page itself and the account. */
export function SidebarFooter({ principal, isDarkMode, onToggleTheme, legacyUrl }: SidebarFooterProps) {
  const actions = useWorkbenchActions();
  const ui = useSidebarUiStore();
  const view = useSidebarUi('view', (state) => state.view);
  const machines = useWorkbenchFields(['nodeIds', 'nodesById', 'nodesLoaded'], countMachines, isSameView);
  const hasProjects = useWorkbenchKey('projectsSupported') !== false;
  const hasSettings = useWorkbenchKey('activitySupported') !== false;
  const isSettingsOpen = useWorkbenchFields(['activeRoute'], ({ activeRoute }) =>
    activeRoute.kind === 'overview' && ['settings', 'security', 'usage', 'admin'].includes(activeRoute.tab));
  // Says on the button that signing out failed, until it is tried again.
  const [logoutFailed, setLogoutFailed] = useState(false);
  // Keeps the button off while the Portal signs the account out.
  const [isLeaving, setIsLeaving] = useState(false);

  const logout = async () => {
    setIsLeaving(true);
    setLogoutFailed(false);
    try {
      await actions.logout();
    } catch {
      setLogoutFailed(true);
      setIsLeaving(false);
    }
  };

  const username = principal?.username ?? '';
  const isMachinesView = view === 'machines' || !hasProjects;
  return (
    <div className="wb-sidebar-footer">
      <nav className="wb-sidebar-utils" aria-label="快捷入口">
        <button
          type="button"
          className={cn('wb-util-item', isMachinesView && 'is-active')}
          title={isMachinesView ? '按项目浏览' : '按机器浏览'}
          aria-pressed={isMachinesView}
          disabled={!hasProjects}
          onClick={() => setSidebarView(ui, view === 'machines' ? 'projects' : 'machines')}
        >
          <span className="wb-util-left">
            <Server className="wb-util-icon" aria-hidden />
            <span>机器</span>
          </span>
          {machines.total > 0 && <span className="wb-util-count">{machines.ready}/{machines.total}</span>}
        </button>
        {hasSettings && (
          <button
            type="button"
            className={cn('wb-util-item', isSettingsOpen && 'is-active')}
            aria-current={isSettingsOpen ? 'page' : undefined}
            onClick={() => actions.openOverview('settings')}
          >
            <span className="wb-util-left">
              <Settings className="wb-util-icon" aria-hidden />
              <span>设置</span>
            </span>
          </button>
        )}
      </nav>
      {legacyUrl && <LegacySwitch legacyUrl={legacyUrl} />}
      <footer className="wb-footer">
        <span className="wb-account" data-initial={username.slice(0, 1).toUpperCase() || undefined} title={username || undefined}>
          <span className="wb-sb-account-name">{username}</span>
        </span>
        <span className="wb-sb-footer-actions">
          <button
            type="button"
            className="wb-sb-footer-button wb-sb-reload"
            aria-label="刷新页面"
            title="重新加载当前页面（保留当前会话）"
            onClick={() => actions.reloadPage()}
          >
            <RotateCw className="h-4 w-4" aria-hidden />
            <span className="wb-sb-reload-label">刷新页面</span>
          </button>
          {onToggleTheme && (
            <button
              type="button"
              className="wb-sb-footer-button"
              aria-label={isDarkMode ? '切换到浅色主题' : '切换到深色主题'}
              title={isDarkMode ? '切换到浅色主题' : '切换到深色主题'}
              onClick={onToggleTheme}
            >
              {isDarkMode ? <Sun className="h-4 w-4" aria-hidden /> : <Moon className="h-4 w-4" aria-hidden />}
            </button>
          )}
          <button
            type="button"
            className={cn('wb-sb-footer-button', logoutFailed && 'is-error')}
            disabled={isLeaving}
            onClick={() => void logout()}
          >
            {logoutFailed ? '退出失败，请重试' : '退出'}
          </button>
        </span>
      </footer>
    </div>
  );
}

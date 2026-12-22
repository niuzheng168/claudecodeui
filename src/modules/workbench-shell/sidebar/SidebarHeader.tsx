import { useId } from 'react';
import { Inbox, PanelLeftClose, RefreshCw, Search, X } from 'lucide-react';

import { useWorkbenchActions } from '@/modules/workbench-shell/actions';
import { countMachines, isSameView, readAttention } from '@/modules/workbench-shell/sidebar/sidebarModel';
import { useWorkbenchFields, useWorkbenchKey, useWorkbenchStore } from '@/modules/workbench-shell/store';
import { cn } from '@/shared/utils';

const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

type SidebarHeaderProps = {
  onOpenCommandPalette?: () => void;
  onCollapse?: () => void;
};

/** Used by `WorkbenchSidebar` as its top: the brand, how the machines are, and what waits for the user from others. */
export function SidebarHeader({ onOpenCommandPalette, onCollapse }: SidebarHeaderProps) {
  const actions = useWorkbenchActions();
  const machines = useWorkbenchFields(['nodeIds', 'nodesById', 'nodesLoaded'], countMachines, isSameView);
  const messages = useWorkbenchFields(['inbox'], (state) => state.inbox.length);
  const status = machines.total ? [
    `${machines.ready}/${machines.total} 台机器在线`,
    machines.failed ? `${machines.failed} 台不可用` : '',
    machines.syncing ? '正在扫描新会话…' : '',
  ].filter(Boolean).join(' · ') : '';
  return (
    <>
      <div className="wb-brand">
        <button type="button" className="wb-logo" onClick={() => actions.openOverview()} aria-label="返回 Codey 总览">
          <span className="wb-logo-mark" aria-hidden="true">
            <svg className="wb-logo-svg" viewBox="0 0 32 32">
              <path d="M16 3.5 26.8 9.8v12.4L16 28.5 5.2 22.2V9.8L16 3.5Z" />
              <path d="m10.4 13.1 5.6-3.2 5.6 3.2v6.2L16 22.5l-5.6-3.2v-6.2Z" />
            </svg>
          </span>
          <span className="wb-logo-text">Codey</span>
        </button>
        <div className="wb-brand-actions">
          <button
            type="button"
            className="wb-icon-button"
            aria-label="重新扫描全部机器"
            title={machines.busy ? '正在扫描机器…' : '重新扫描全部机器'}
            aria-busy={machines.busy}
            disabled={machines.busy || !machines.total}
            onClick={() => void actions.rescan()}
          >
            <RefreshCw className={cn('h-4 w-4', machines.busy && 'animate-spin')} aria-hidden />
          </button>
          {onCollapse && (
            <button
              type="button"
              className="wb-icon-button wb-collapse-btn"
              aria-label="收起侧栏"
              title="收起侧栏 (Ctrl/Cmd+B)"
              onClick={onCollapse}
            >
              <PanelLeftClose className="h-4 w-4" aria-hidden />
            </button>
          )}
        </div>
      </div>
      <p className="wb-sb-status" role="status">{status}</p>
      <SidebarSearch onOpenCommandPalette={onOpenCommandPalette} />
      {messages > 0 && (
        <div className="wb-sb-inbox">
          <span>{messages} 条其他用户的消息等待你确认</span>
          <button type="button" onClick={() => actions.openDialog({ kind: 'inbox' })}>查看</button>
        </div>
      )}
    </>
  );
}

function SidebarSearch({ onOpenCommandPalette }: Pick<SidebarHeaderProps, 'onOpenCommandPalette'>) {
  const store = useWorkbenchStore();
  const text = useWorkbenchKey('sidebarSearch');
  const inputId = useId();
  const search = (sidebarSearch: string) => store.setState({ sidebarSearch });
  return (
    <div className="wb-search" role="search">
      <Search className="wb-search-icon" aria-hidden />
      <input
        id={inputId}
        type="text"
        inputMode="search"
        autoComplete="off"
        spellCheck={false}
        className="wb-search-input"
        data-sidebar-search=""
        placeholder="搜索项目、会话、目录或机器"
        aria-label="搜索项目、会话、目录或机器"
        value={text}
        onChange={(event) => search(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || !text || event.nativeEvent.isComposing) return;
          // The phone's drawer closes on Escape too; first the search is cleared.
          event.preventDefault();
          event.stopPropagation();
          search('');
        }}
      />
      {text ? (
        <button
          type="button"
          className="wb-search-clear"
          aria-label="清除搜索"
          title="清除搜索"
          onClick={() => {
            search('');
            document.getElementById(inputId)?.focus();
          }}
        >
          <X className="h-3.5 w-3.5" aria-hidden />
        </button>
      ) : onOpenCommandPalette && (
        <button
          type="button"
          className="wb-search-kbd"
          aria-label="打开命令面板"
          title="打开命令面板"
          onClick={onOpenCommandPalette}
        >
          {IS_MAC ? '⌘ K' : 'Ctrl K'}
        </button>
      )}
    </div>
  );
}

/** Used by `WorkbenchSidebar` above the tree: what needs the user, over all projects. */
export function OverviewRow() {
  const actions = useWorkbenchActions();
  const isSupported = useWorkbenchKey('activitySupported') !== false;
  const { waiting, unread } = useWorkbenchFields(['overview', 'viewingKey'], readAttention, isSameView);
  const messages = useWorkbenchFields(['inbox'], (state) => state.inbox.length);
  const isActive = useWorkbenchFields(['activeRoute'], ({ activeRoute }) =>
    activeRoute.kind === 'overview' && activeRoute.tab === 'activity');
  if (!isSupported) return null;
  const urgent = waiting + messages;
  return (
    <div className="wb-sidebar-primary-nav">
      <button
        type="button"
        className={cn('wb-overview-row', isActive && 'is-active')}
        aria-current={isActive ? 'page' : undefined}
        onClick={() => actions.openOverview()}
      >
        <span className="wb-overview-row-left">
          <Inbox className="h-4 w-4 shrink-0" aria-hidden />
          <span className="wb-overview-row-title">待处理</span>
        </span>
        {urgent > 0
          ? <span className="wb-sb-count is-urgent" title={`${urgent} 项等你处理`}>{urgent}</span>
          : unread > 0 && <span className="wb-sb-count" title={`${unread} 个待看会话`}>{unread}</span>}
      </button>
    </div>
  );
}

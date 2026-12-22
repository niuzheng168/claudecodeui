import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import {
  BarChart3,
  Bot,
  FolderKanban,
  History,
  Inbox,
  MessageSquarePlus,
  PanelLeft,
  Search,
  Server,
  Settings,
  Share2,
  Shield,
  SunMoon,
  X,
} from 'lucide-react';

import { useWorkspacePalette } from '@/modules/command-palette';
import type { WorkspacePalette } from '@/modules/command-palette';
import { useWorkbenchActions } from '@/modules/workbench-shell/actions';
import type { NewSessionTarget } from '@/modules/workbench-shell/actions';
import { sessionKey } from '@/modules/workbench-shell/model';
import { sharedMeta, sharedTitle } from '@/modules/workbench-shell/model/sharedModel';
import { paletteSections, searchTokens } from '@/modules/workbench-shell/palette/paletteItems';
import type { PaletteItem } from '@/modules/workbench-shell/palette/paletteItems';
import { useWorkspaceItems } from '@/modules/workbench-shell/palette/useWorkspaceItems';
import {
  deriveSessionSidebarStatus,
  getSessionDisplayTitle,
  getSessionTimeMs,
  orderMachines,
  orderProjects,
  statusAriaLabel,
} from '@/modules/workbench-shell/sidebar/sidebarModel';
import { useWorkbenchKey } from '@/modules/workbench-shell/store';
import { openNodeSettings } from '@/modules/workbench-shell/workspace/nodeSettings';
import { NodeTransportProvider } from '@/shared/transport';
import { LLMProviderLogo } from '@/shared/ui';
import { cn } from '@/shared/utils';

export type UnifiedCommandPaletteProps = {
  /** Controlled open state. Omit to let the palette manage its own open state via Cmd/Ctrl+K. */
  open?: boolean;
  /** Called whenever open state changes (Cmd/Ctrl+K, Escape, backdrop click, item selection). */
  onOpenChange?: (open: boolean) => void;
  /** The classic Workbench at the page on screen. */
  legacyUrl?: () => string;
  /** Whether the signed-in user has admin role (controls Admin view entry). */
  isAdmin?: boolean;
  /** Whether Automations are offered. Defaults to true. */
  automationsEnabled?: boolean;
  /** Optional theme toggle callback (adds theme toggle action when provided). */
  onToggleTheme?: () => void;
  /** Optional sidebar collapse toggle callback (adds sidebar toggle action when provided). */
  onToggleSidebar?: () => void;
};

type PaletteDialogBodyProps = Omit<UnifiedCommandPaletteProps, 'open' | 'onOpenChange'> & {
  /** The workspace of the machine on screen, when the page is one. */
  workspace: WorkspacePalette | null;
  onClose: () => void;
};

const defaultLegacyUrl = () => '/workbench?legacy=1';

function UnifiedCommandPaletteDialog({
  workspace,
  onClose,
  legacyUrl = defaultLegacyUrl,
  isAdmin = false,
  automationsEnabled = true,
  onToggleTheme,
  onToggleSidebar,
}: PaletteDialogBodyProps) {
  const actions = useWorkbenchActions();
  const nodeIds = useWorkbenchKey('nodeIds');
  const nodesById = useWorkbenchKey('nodesById');
  const projectIds = useWorkbenchKey('projectIds');
  const projectsById = useWorkbenchKey('projectsById');
  const repositories = useWorkbenchKey('repositories');
  const sessionsByKey = useWorkbenchKey('sessionsByKey');
  const activityByKey = useWorkbenchKey('activityByKey');
  const sharedWithMe = useWorkbenchKey('sharedWithMe');
  const mainNodeId = useWorkbenchKey('mainNodeId');
  const activeRoute = useWorkbenchKey('activeRoute');
  const viewingKey = useWorkbenchKey('viewingKey');

  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const itemRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const listboxId = useId();
  const titleId = useId();

  // Focus search input on open and restore previous focus on unmount.
  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    inputRef.current?.focus();
    return () => {
      previousFocus?.focus();
    };
  }, []);

  // Close on Escape even if focus moved outside the input.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('keydown', handleKeyDown, true);
    return () => document.removeEventListener('keydown', handleKeyDown, true);
  }, [onClose]);

  const orderedMachines = useMemo(() => orderMachines(nodeIds, nodesById), [nodeIds, nodesById]);
  const orderedProjects = useMemo(() => orderProjects(projectIds, projectsById), [projectIds, projectsById]);

  const tokens = useMemo(() => searchTokens(query), [query]);
  const isSearching = tokens.length > 0;
  const workspaceMachine = workspace ? nodesById[workspace.transport.nodeId]?.name ?? workspace.transport.nodeId : '';
  const workspaceItems = useWorkspaceItems(workspace, workspaceMachine, query);

  const shellItems = useMemo<PaletteItem[]>(() => {
    const items: PaletteItem[] = [];

    // 1. Actions
    const openSessionRow = activeRoute.kind === 'session'
      ? sessionsByKey[sessionKey(activeRoute.nodeId, activeRoute.sessionId)]
      : undefined;
    const pageProjectId = activeRoute.kind === 'project' ? activeRoute.projectId
      : activeRoute.kind === 'new-session' ? activeRoute.workbenchProjectId
        : openSessionRow?.projectId;
    const pageProject = pageProjectId ? projectsById[pageProjectId] : undefined;
    const newSession = (id: string, label: string, subtitle: string, target: NewSessionTarget, keywords: string[]) => {
      items.push({
        id,
        group: 'actions',
        groupLabel: '快捷操作',
        label,
        subtitle,
        keywords: ['new session', 'new chat', 'create session', '新建会话', '开始对话', ...keywords],
        icon: <MessageSquarePlus className="h-4 w-4" aria-hidden />,
        onSelect: () => void actions.startNewSession(target),
      });
    };
    // Where the session on screen runs, else the project on screen, else the first one.
    const directory = openSessionRow?.directory ?? openSessionRow?.path;
    const defaultProject = pageProject ?? (openSessionRow ? undefined : orderedProjects[0]);
    if (defaultProject) {
      newSession('action:new-session', '新建会话', `在项目「${defaultProject.name}」中`, { projectId: defaultProject.id }, [defaultProject.name]);
    } else if (openSessionRow && directory) {
      newSession('action:new-session', '新建会话', directory, { nodeId: openSessionRow.nodeId, path: directory }, []);
    }
    if (isSearching) {
      for (const project of orderedProjects) {
        if (project.id === defaultProject?.id) continue;
        newSession(`action:new-session:${project.id}`, `在「${project.name}」新建会话`, '项目', { projectId: project.id }, [project.id]);
      }
      for (const repository of repositories) {
        if (repository.covered) continue;
        newSession(
          `action:new-session:${repository.key}`,
          `在「${repository.name}」新建会话`,
          [nodesById[repository.nodeId]?.name ?? repository.nodeId, repository.path].join(' · '),
          { repositoryKey: repository.key },
          [],
        );
      }
    }

    if (automationsEnabled) {
      const automations = (project: (typeof orderedProjects)[number], label: string) => {
        items.push({
          id: `action:automations:${project.id}`,
          group: 'actions',
          groupLabel: '快捷操作',
          label,
          subtitle: `${project.name} · 自动化任务`,
          keywords: ['open project automations', 'automations', 'schedule', 'cron', 'webhook', '自动化', '定时任务', project.id],
          icon: <Bot className="h-4 w-4" aria-hidden />,
          onSelect: () => actions.openProject(project.id, 'automations'),
        });
      };
      const pageAutomations = pageProject ?? orderedProjects[0];
      if (pageAutomations) automations(pageAutomations, '打开项目自动化');
      if (isSearching) {
        for (const project of orderedProjects) {
          if (project.id !== pageAutomations?.id) automations(project, `打开「${project.name}」自动化`);
        }
      }
    }

    items.push({
      id: 'action:legacy-workbench',
      group: 'actions',
      groupLabel: '快捷操作',
      label: '切换经典工作台',
      subtitle: '用旧版界面打开当前页面',
      keywords: ['switch to legacy workbench', 'legacy', 'classic', 'fallback', 'workbench', '经典页面', '旧版'],
      icon: <History className="h-4 w-4" aria-hidden />,
      onSelect: () => {
        // The Portal keeps to the page picked last.
        document.cookie = 'codey_workbench_shell=legacy; Path=/; Max-Age=31536000; SameSite=Lax';
        window.location.assign(legacyUrl());
      },
    });

    if (onToggleTheme) {
      items.push({
        id: 'action:toggle-theme',
        group: 'actions',
        groupLabel: '快捷操作',
        label: '切换浅色 / 深色主题',
        subtitle: '同步工作台与编辑器主题',
        keywords: ['theme', 'dark', 'light', 'toggle theme', '切换主题', '深色', '浅色'],
        icon: <SunMoon className="h-4 w-4" aria-hidden />,
        onSelect: onToggleTheme,
      });
    }

    if (onToggleSidebar) {
      items.push({
        id: 'action:toggle-sidebar',
        group: 'actions',
        groupLabel: '快捷操作',
        label: '收起 / 展开侧栏',
        subtitle: 'Ctrl/Cmd+B',
        keywords: ['sidebar', 'collapse', 'toggle sidebar', '侧栏', '收起', '展开'],
        icon: <PanelLeft className="h-4 w-4" aria-hidden />,
        onSelect: onToggleSidebar,
      });
    }

    // 2. The shell's own pages
    items.push(
      {
        id: 'view:overview',
        group: 'views',
        groupLabel: '视图',
        label: '总览',
        subtitle: '待处理、运行中会话与机器概览',
        keywords: ['overview', 'focus', 'activity', 'home', '总览', '待处理', '首页'],
        icon: <Inbox className="h-4 w-4" aria-hidden />,
        onSelect: () => actions.openOverview(),
      },
      {
        id: 'view:usage',
        group: 'views',
        groupLabel: '视图',
        label: '用量',
        subtitle: 'Token、费用与配额统计',
        keywords: ['usage', 'tokens', 'cost', 'quota', '用量', '费用', '统计'],
        icon: <BarChart3 className="h-4 w-4" aria-hidden />,
        onSelect: () => actions.openOverview('usage'),
      },
      {
        id: 'view:settings',
        group: 'views',
        groupLabel: '视图',
        label: '设置',
        subtitle: '机器管理、主节点与账号安全',
        keywords: ['settings', 'preferences', 'security', 'machines', '设置', '安全', '机器管理'],
        icon: <Settings className="h-4 w-4" aria-hidden />,
        onSelect: () => actions.openOverview('settings'),
      },
    );

    if (isAdmin) {
      items.push({
        id: 'view:admin',
        group: 'views',
        groupLabel: '视图',
        label: '管理',
        subtitle: '管理员节点与账号面板',
        keywords: ['admin', 'users', 'nodes', '管理', '管理员'],
        icon: <Shield className="h-4 w-4" aria-hidden />,
        onSelect: () => actions.openOverview('admin'),
      });
    }

    // 3. Projects
    for (const project of orderedProjects) {
      items.push({
        id: `project:${project.id}`,
        group: 'projects',
        groupLabel: '项目',
        label: project.name,
        subtitle:
          project.description
          || project.home
          || (project.directories.length > 0 ? `${project.directories.length} 个目录` : '项目页'),
        keywords: ['project', '项目', project.id, ...project.directories.map((dir) => dir.path)],
        icon: <FolderKanban className="h-4 w-4" aria-hidden />,
        onSelect: () => actions.openProject(project.id),
      });
    }

    // 4. Sessions, newest first
    const sortedSessions = Object.values(sessionsByKey)
      .sort((left, right) => getSessionTimeMs(right, activityByKey[right.key]) - getSessionTimeMs(left, activityByKey[left.key]));
    for (const session of sortedSessions) {
      const nodeName = nodesById[session.nodeId]?.name ?? session.nodeId;
      const projectName = session.projectId ? projectsById[session.projectId]?.name ?? '' : '';
      const status = deriveSessionSidebarStatus(activityByKey[session.key], session.key === viewingKey);
      items.push({
        id: `session:${session.key}`,
        group: 'sessions',
        groupLabel: '会话',
        label: getSessionDisplayTitle(session),
        subtitle: [projectName, nodeName].filter(Boolean).join(' · '),
        badge: statusAriaLabel(status) || undefined,
        badgeTone: status === 'waiting' || status === 'failed' ? 'waiting'
          : status === 'running' || status === 'background' ? 'running' : 'default',
        keywords: [
          'session',
          '会话',
          session.sessionId,
          session.summary ?? '',
          session.path ?? '',
          session.directory ?? '',
          session.provider ?? '',
        ],
        icon: <LLMProviderLogo provider={session.provider ?? 'claude'} className="h-4 w-4" />,
        onSelect: () => actions.openSession(session.nodeId, session.sessionId),
      });
    }

    // 5. Machines
    for (const machine of orderedMachines) {
      const isMain = machine.id === mainNodeId;
      const isOffline = machine.reachable === false;
      const keywords = [
        'machine',
        'node',
        'server',
        '机器',
        '节点',
        machine.id,
        isMain ? 'main 主节点' : '',
      ];
      items.push({
        id: `machine:${machine.id}`,
        group: 'machines',
        groupLabel: '机器',
        label: machine.name,
        subtitle: isOffline ? '机器离线 · 打开设置检查状态' : `${isMain ? '主节点 · ' : ''}打开它的完整 Workspace`,
        badge: machine.online ? '在线' : isOffline ? '离线' : undefined,
        badgeTone: machine.online ? 'online' : 'offline',
        keywords: [...keywords, machine.online ? 'online' : isOffline ? 'offline' : ''],
        icon: <Server className="h-4 w-4" aria-hidden />,
        onSelect: () => {
          if (isOffline) actions.openOverview('settings');
          else actions.navigate({ kind: 'machine', nodeId: machine.id });
        },
      });
      if (isSearching && !isOffline) {
        items.push({
          id: `machine-dialog:${machine.id}`,
          group: 'machines',
          groupLabel: '机器',
          label: `${machine.name} 的设置`,
          subtitle: '智能体、权限、插件与通知',
          keywords: [...keywords, 'settings'],
          icon: <Settings className="h-4 w-4" aria-hidden />,
          onSelect: () => openNodeSettings(machine.id),
        });
      }
    }

    // 6. Sessions other users share
    for (const grant of sharedWithMe) {
      items.push({
        id: `shared:${grant.id}`,
        group: 'shared',
        groupLabel: '他人共享',
        label: sharedTitle(grant),
        subtitle: sharedMeta(grant),
        keywords: ['shared', '共享', grant.id, grant.owner ?? ''],
        icon: <Share2 className="h-4 w-4" aria-hidden />,
        onSelect: () => actions.openShared(grant),
      });
    }

    return items;
  }, [
    actions,
    activeRoute,
    activityByKey,
    automationsEnabled,
    isAdmin,
    isSearching,
    legacyUrl,
    mainNodeId,
    nodesById,
    onToggleSidebar,
    onToggleTheme,
    orderedMachines,
    orderedProjects,
    projectsById,
    repositories,
    sessionsByKey,
    sharedWithMe,
    viewingKey,
  ]);

  const { sections, flatItems } = useMemo(() => {
    const found = paletteSections([...workspaceItems, ...shellItems], tokens);
    return { sections: found, flatItems: found.flatMap((section) => section.items) };
  }, [shellItems, tokens, workspaceItems]);

  const clampedActiveIndex =
    flatItems.length === 0 ? -1 : Math.min(Math.max(activeIndex, 0), flatItems.length - 1);
  const activeItem = clampedActiveIndex >= 0 ? flatItems[clampedActiveIndex] : undefined;

  useEffect(() => {
    if (!activeItem) return;
    const node = itemRefs.current.get(activeItem.id);
    if (node && typeof node.scrollIntoView === 'function') {
      node.scrollIntoView({ block: 'nearest' });
    }
  }, [activeItem]);

  const executeItem = useCallback(
    (item: PaletteItem) => {
      onClose();
      item.onSelect();
    },
    [onClose],
  );

  const handleInputKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>) => {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        if (flatItems.length === 0) return;
        setActiveIndex((prev) => (prev + 1) % flatItems.length);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        if (flatItems.length === 0) return;
        setActiveIndex((prev) => (prev - 1 + flatItems.length) % flatItems.length);
        return;
      }
      if (event.key === 'Home') {
        event.preventDefault();
        if (flatItems.length > 0) setActiveIndex(0);
        return;
      }
      if (event.key === 'End') {
        event.preventDefault();
        if (flatItems.length > 0) setActiveIndex(flatItems.length - 1);
        return;
      }
      if (event.key === 'Enter') {
        if (!activeItem) return;
        event.preventDefault();
        executeItem(activeItem);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    },
    [activeItem, executeItem, flatItems.length, onClose],
  );

  // Build index lookup for stable active highlight rendering.
  const indexById = new Map<string, number>();
  for (let i = 0; i < flatItems.length; i += 1) {
    indexById.set(flatItems[i].id, i);
  }

  return (
    <div className="wb-palette-layer" data-testid="unified-command-palette">
      <div
        className="wb-palette-backdrop"
        data-testid="palette-backdrop"
        aria-hidden="true"
        onClick={onClose}
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="wb-palette-dialog"
      >
        <h2 id={titleId} className="sr-only">
          统一命令面板
        </h2>

        <div className="wb-palette-header">
          <Search className="wb-palette-search-icon" aria-hidden />
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls={listboxId}
            aria-activedescendant={activeItem ? `${listboxId}-${clampedActiveIndex}` : undefined}
            aria-autocomplete="list"
            aria-label="搜索机器、项目、会话或操作"
            placeholder="搜索机器、项目、会话、文件或操作…"
            className="wb-palette-input"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={handleInputKeyDown}
          />
          {query && (
            <button
              type="button"
              className="wb-icon-button wb-palette-clear"
              aria-label="清除搜索"
              onClick={() => {
                setQuery('');
                setActiveIndex(0);
                inputRef.current?.focus();
              }}
            >
              <X className="h-3.5 w-3.5" aria-hidden />
            </button>
          )}
          <kbd className="wb-palette-kbd">Esc</kbd>
        </div>

        <div
          id={listboxId}
          role="listbox"
          aria-label="命令面板结果"
          className="wb-palette-list"
        >
          {sections.length === 0 ? (
            <div className="wb-palette-empty" data-testid="palette-empty">
              没有匹配「{query}」的机器、项目、会话、文件或操作
            </div>
          ) : (
            sections.map((section) => (
              <div key={section.group} className="wb-palette-group" data-group={section.group}>
                <div className="wb-palette-group-heading">{section.label}</div>
                {section.items.map((item) => {
                  const itemIndex = indexById.get(item.id) ?? -1;
                  const isActive = itemIndex === clampedActiveIndex;
                  return (
                    <button
                      key={item.id}
                      id={`${listboxId}-${itemIndex}`}
                      ref={(node) => {
                        if (node) itemRefs.current.set(item.id, node);
                        else itemRefs.current.delete(item.id);
                      }}
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      data-palette-item={item.id}
                      className={cn('wb-palette-item', isActive && 'is-active')}
                      onMouseEnter={() => {
                        if (itemIndex >= 0) setActiveIndex(itemIndex);
                      }}
                      onClick={() => executeItem(item)}
                    >
                      <span className="wb-palette-item-icon">{item.icon}</span>
                      <span className="wb-palette-item-main">
                        <span className="wb-palette-item-title">{item.label}</span>
                        {item.subtitle && (
                          <span className="wb-palette-item-sub">{item.subtitle}</span>
                        )}
                      </span>
                      {item.badge && (
                        <span
                          className={cn(
                            'wb-palette-item-badge',
                            item.badgeTone && `is-${item.badgeTone}`,
                          )}
                        >
                          {item.badge}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>

        <footer className="wb-palette-footer" aria-hidden="true">
          <span className="wb-palette-hint">
            <kbd className="wb-palette-kbd">↑↓</kbd> 导航
          </span>
          <span className="wb-palette-hint">
            <kbd className="wb-palette-kbd">↵</kbd> 执行
          </span>
          <span className="wb-palette-hint">
            <kbd className="wb-palette-kbd">Esc</kbd> 关闭
          </span>
        </footer>
      </div>
    </div>
  );
}

/** The machine whose workspace the page shows. */
function useWorkspaceOnScreen(): WorkspacePalette | null {
  const route = useWorkbenchKey('activeRoute');
  const isWorkspace = route.kind === 'session' || route.kind === 'new-session' || route.kind === 'machine';
  return useWorkspacePalette(isWorkspace ? route.nodeId : null);
}

function UnifiedCommandPaletteLayer(props: Omit<PaletteDialogBodyProps, 'workspace'>) {
  const workspace = useWorkspaceOnScreen();
  const dialog = <UnifiedCommandPaletteDialog {...props} workspace={workspace} />;
  // What it searches in the workspace is asked of the workspace's machine.
  return workspace ? <NodeTransportProvider transport={workspace.transport}>{dialog}</NodeTransportProvider> : dialog;
}

/**
 * The shell's command palette (`Cmd/Ctrl+K`): machines, projects, sessions, the
 * shell's pages and actions, and what CloudCLI's own palette finds in the
 * workspace on screen.
 */
export function UnifiedCommandPalette({
  open: controlledOpen,
  onOpenChange,
  ...dialogProps
}: UnifiedCommandPaletteProps) {
  const [internalOpen, setInternalOpen] = useState(false);
  const isControlled = controlledOpen !== undefined;
  const isOpen = isControlled ? controlledOpen : internalOpen;

  const setOpen = useCallback(
    (next: boolean) => {
      if (!isControlled) {
        setInternalOpen(next);
      }
      onOpenChange?.(next);
    },
    [isControlled, onOpenChange],
  );

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const isCmdOrCtrlK =
        (event.metaKey || event.ctrlKey)
        && !event.shiftKey
        && !event.altKey
        && event.key.toLowerCase() === 'k';
      if (!isCmdOrCtrlK) return;
      event.preventDefault();
      setOpen(!isOpen);
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, setOpen]);

  const handleClose = useCallback(() => {
    setOpen(false);
  }, [setOpen]);

  if (!isOpen) return null;
  return createPortal(<UnifiedCommandPaletteLayer {...dialogProps} onClose={handleClose} />, document.body);
}

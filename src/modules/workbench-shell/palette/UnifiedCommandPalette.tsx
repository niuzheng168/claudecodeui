import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  BarChart3,
  Bot,
  CornerDownLeft,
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

import {
  deriveSessionSidebarStatus,
  getSessionDisplayTitle,
  getSessionTimeMs,
  orderMachines,
  orderProjects,
  statusAriaLabel,
} from '@/modules/workbench-shell/sidebar/sidebarModel';
import {
  setWorkbenchRoute,
  useWorkbenchKey,
  useWorkbenchStore,
} from '@/modules/workbench-shell/store';
import type { WorkbenchRoute } from '@/modules/workbench-shell/store';
import { LLMProviderLogo } from '@/shared/ui';
import { cn } from '@/shared/utils';

const DEFAULT_LEGACY_FALLBACK_URL = '/workbench?legacy=1';
const DEFAULT_SESSION_BROWSE_LIMIT = 8;
const SEARCH_SESSION_LIMIT = 20;

export type UnifiedCommandPaletteExtraAction = {
  id: string;
  label: string;
  subtitle?: string;
  keywords?: readonly string[];
  group?: string;
  badge?: string;
  onSelect: () => void;
};

export type UnifiedCommandPaletteProps = {
  /** Controlled open state. Omit to let the palette manage its own open state via Cmd/Ctrl+K. */
  open?: boolean;
  /** Called whenever open state changes (Cmd/Ctrl+K, Escape, backdrop click, item selection). */
  onOpenChange?: (open: boolean) => void;
  /** Navigation handler. Defaults to updating `WorkbenchStore.activeRoute`. */
  onNavigate?: (route: WorkbenchRoute) => void;
  /** Launches a new session (optionally scoped to a machine or project). */
  onNewSession?: (target?: { nodeId?: string; projectId?: string | null; directory?: string }) => void;
  /** Opens a project's Track 4 Automations tab. Defaults to navigating to `{ kind: 'project', projectId, tab: 'automations' }`. */
  onOpenProjectAutomations?: (projectId: string) => void;
  /** Switches to the legacy Portal Workbench escape hatch. Defaults to `window.location.assign(url)`. */
  onSwitchToLegacy?: (url: string) => void;
  /** Legacy escape-hatch URL. Defaults to `'/workbench?legacy=1'`. */
  legacyFallbackUrl?: string;
  /** Whether the signed-in user has admin role (controls Admin view entry). */
  isAdmin?: boolean;
  /** Whether Track 4 Automations actions are enabled. Defaults to true. */
  automationsEnabled?: boolean;
  /** Optional theme toggle callback (adds theme toggle action when provided). */
  onToggleTheme?: () => void;
  /** Optional sidebar collapse toggle callback (adds sidebar toggle action when provided). */
  onToggleSidebar?: () => void;
  /** Optional additional context-scoped actions. */
  extraActions?: readonly UnifiedCommandPaletteExtraAction[];
  /** Whether to register the global `Cmd/Ctrl+K` listener. Defaults to true. */
  enableGlobalShortcut?: boolean;
};

type PaletteGroupId = 'actions' | 'views' | 'projects' | 'sessions' | 'machines' | 'shared';

type PaletteItem = {
  id: string;
  group: PaletteGroupId;
  groupLabel: string;
  label: string;
  subtitle?: string;
  badge?: string;
  badgeTone?: 'default' | 'online' | 'offline' | 'waiting' | 'running';
  keywords: readonly string[];
  icon: ReactNode;
  onSelect: () => void;
};

const GROUP_ORDER: readonly PaletteGroupId[] = [
  'actions',
  'views',
  'projects',
  'sessions',
  'machines',
  'shared',
];

function matchesTokens(item: PaletteItem, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return true;
  const corpus = [item.label, item.subtitle ?? '', item.badge ?? '', ...item.keywords]
    .join(' ')
    .toLowerCase();
  return tokens.every((token) => corpus.includes(token));
}

type PaletteDialogBodyProps = Omit<
  UnifiedCommandPaletteProps,
  'open' | 'onOpenChange' | 'enableGlobalShortcut'
> & {
  onClose: () => void;
};

function UnifiedCommandPaletteDialog({
  onClose,
  onNavigate,
  onNewSession,
  onOpenProjectAutomations,
  onSwitchToLegacy,
  legacyFallbackUrl = DEFAULT_LEGACY_FALLBACK_URL,
  isAdmin = false,
  automationsEnabled = true,
  onToggleTheme,
  onToggleSidebar,
  extraActions = [],
}: PaletteDialogBodyProps) {
  const store = useWorkbenchStore();
  const nodeIds = useWorkbenchKey('nodeIds');
  const nodesById = useWorkbenchKey('nodesById');
  const projectIds = useWorkbenchKey('projectIds');
  const projectsById = useWorkbenchKey('projectsById');
  const sessionsByKey = useWorkbenchKey('sessionsByKey');
  const activityByKey = useWorkbenchKey('activityByKey');
  const sharedGrantsById = useWorkbenchKey('sharedGrantsById');
  const ordersByScope = useWorkbenchKey('ordersByScope');
  const mainNodeId = useWorkbenchKey('mainNodeId');
  const activeRoute = useWorkbenchKey('activeRoute');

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

  const navigateTo = useCallback(
    (route: WorkbenchRoute) => {
      if (onNavigate) {
        onNavigate(route);
      } else {
        setWorkbenchRoute(store, route);
      }
    },
    [onNavigate, store],
  );

  const orderedMachines = useMemo(
    () => orderMachines(nodeIds, nodesById, ordersByScope, mainNodeId),
    [mainNodeId, nodeIds, nodesById, ordersByScope],
  );

  const orderedProjects = useMemo(
    () => orderProjects(projectIds, projectsById, ordersByScope),
    [ordersByScope, projectIds, projectsById],
  );

  const preferredOnlineNodeId = useMemo(() => {
    if (mainNodeId && nodesById[mainNodeId]?.online) return mainNodeId;
    return orderedMachines.find((machine) => machine.online)?.id;
  }, [mainNodeId, nodesById, orderedMachines]);

  const activeProjectId = useMemo(() => {
    if (activeRoute.kind === 'project') return activeRoute.projectId;
    if (activeRoute.kind === 'session' && activeRoute.projectId) return activeRoute.projectId;
    if (activeRoute.kind === 'new-session' && activeRoute.workbenchProjectId) {
      return activeRoute.workbenchProjectId;
    }
    return orderedProjects[0]?.id ?? null;
  }, [activeRoute, orderedProjects]);

  const launchNewSession = useCallback(
    (target?: { nodeId?: string; projectId?: string | null; directory?: string }) => {
      if (onNewSession) {
        onNewSession(target);
        return;
      }
      const targetNodeId = target?.nodeId ?? preferredOnlineNodeId;
      if (targetNodeId) {
        navigateTo({
          kind: 'new-session',
          nodeId: targetNodeId,
          projectId: target?.projectId ?? null,
          ...(target?.directory ? { directory: target.directory } : {}),
        });
      }
    },
    [navigateTo, onNewSession, preferredOnlineNodeId],
  );

  const openAutomationsForProject = useCallback(
    (projectId: string) => {
      if (onOpenProjectAutomations) {
        onOpenProjectAutomations(projectId);
      } else {
        navigateTo({ kind: 'project', projectId, tab: 'automations' });
      }
    },
    [navigateTo, onOpenProjectAutomations],
  );

  const switchToLegacy = useCallback(() => {
    if (typeof document !== 'undefined') {
      document.cookie = 'codey_workbench_shell=legacy; Path=/; Max-Age=31536000; SameSite=Lax';
    }
    if (onSwitchToLegacy) {
      onSwitchToLegacy(legacyFallbackUrl);
    } else if (typeof window !== 'undefined') {
      window.location.assign(legacyFallbackUrl);
    }
  }, [legacyFallbackUrl, onSwitchToLegacy]);

  const tokens = useMemo(
    () =>
      query
        .trim()
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean),
    [query],
  );

  const allItems = useMemo<PaletteItem[]>(() => {
    const items: PaletteItem[] = [];

    // 1. Actions
    items.push({
      id: 'action:new-session',
      group: 'actions',
      groupLabel: '快捷操作',
      label: '新建会话',
      subtitle: preferredOnlineNodeId
        ? `在 ${nodesById[preferredOnlineNodeId]?.name ?? preferredOnlineNodeId} 启动对话`
        : '选择机器启动新会话',
      keywords: ['new session', 'new chat', 'create session', '新建会话', '开始对话'],
      icon: <MessageSquarePlus className="h-4 w-4" aria-hidden />,
      onSelect: () =>
        launchNewSession(preferredOnlineNodeId ? { nodeId: preferredOnlineNodeId } : {}),
    });

    if (automationsEnabled && activeProjectId) {
      const targetProject = projectsById[activeProjectId];
      items.push({
        id: `action:automations:${activeProjectId}`,
        group: 'actions',
        groupLabel: '快捷操作',
        label: '打开项目自动化',
        subtitle: targetProject ? `${targetProject.name} · 自动化任务` : '项目自动化任务',
        keywords: [
          'open project automations',
          'automations',
          'schedule',
          'cron',
          'webhook',
          '打开项目自动化',
          '自动化',
          targetProject?.name ?? '',
          activeProjectId,
        ],
        icon: <Bot className="h-4 w-4" aria-hidden />,
        onSelect: () => openAutomationsForProject(activeProjectId),
      });

      // When filtering, also surface automations shortcuts for other projects.
      if (tokens.length > 0 && orderedProjects.length > 1) {
        for (const project of orderedProjects) {
          if (project.id === activeProjectId) continue;
          items.push({
            id: `action:automations:${project.id}`,
            group: 'actions',
            groupLabel: '快捷操作',
            label: `打开「${project.name}」自动化`,
            subtitle: '项目自动化任务',
            keywords: [
              'open project automations',
              'automations',
              '自动化',
              '定时任务',
              project.name,
              project.id,
            ],
            icon: <Bot className="h-4 w-4" aria-hidden />,
            onSelect: () => openAutomationsForProject(project.id),
          });
        }
      }
    }

    items.push({
      id: 'action:legacy-workbench',
      group: 'actions',
      groupLabel: '快捷操作',
      label: '切换经典工作台',
      subtitle: legacyFallbackUrl,
      keywords: [
        'switch to legacy workbench',
        'legacy',
        'classic',
        'fallback',
        'workbench',
        '切换经典工作台',
        '经典页面',
        '旧版',
        legacyFallbackUrl,
      ],
      icon: <History className="h-4 w-4" aria-hidden />,
      onSelect: switchToLegacy,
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

    for (const extra of extraActions) {
      items.push({
        id: `extra:${extra.id}`,
        group: 'actions',
        groupLabel: extra.group || '快捷操作',
        label: extra.label,
        subtitle: extra.subtitle,
        badge: extra.badge,
        keywords: extra.keywords ?? [],
        icon: <CornerDownLeft className="h-4 w-4" aria-hidden />,
        onSelect: extra.onSelect,
      });
    }

    // 2. Top-level Views (intentionally calm: Overview, Usage, Settings, optional Admin — NO shell/git tabs)
    items.push(
      {
        id: 'view:overview',
        group: 'views',
        groupLabel: '视图',
        label: '总览',
        subtitle: '待处理、运行中会话与机器概览',
        keywords: ['overview', 'focus', 'activity', 'home', '总览', '待处理', '首页'],
        icon: <Inbox className="h-4 w-4" aria-hidden />,
        onSelect: () => navigateTo({ kind: 'overview', tab: 'activity' }),
      },
      {
        id: 'view:usage',
        group: 'views',
        groupLabel: '视图',
        label: '用量',
        subtitle: 'Token、费用与配额统计',
        keywords: ['usage', 'tokens', 'cost', 'quota', '用量', '费用', '统计'],
        icon: <BarChart3 className="h-4 w-4" aria-hidden />,
        onSelect: () => navigateTo({ kind: 'overview', tab: 'usage' }),
      },
      {
        id: 'view:settings',
        group: 'views',
        groupLabel: '视图',
        label: '设置',
        subtitle: '机器管理、主节点与账号安全',
        keywords: ['settings', 'preferences', 'security', 'machines', '设置', '安全', '机器管理'],
        icon: <Settings className="h-4 w-4" aria-hidden />,
        onSelect: () => navigateTo({ kind: 'overview', tab: 'settings' }),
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
        onSelect: () => navigateTo({ kind: 'overview', tab: 'admin' }),
      });
    }

    // 3. Projects
    for (const project of orderedProjects) {
      const dirPaths = project.directories.map((dir) => dir.path);
      items.push({
        id: `project:${project.id}`,
        group: 'projects',
        groupLabel: '项目',
        label: project.name,
        subtitle:
          project.description
          || project.home
          || (project.directories.length > 0 ? `${project.directories.length} 个目录` : '项目页'),
        keywords: ['project', '项目', project.id, project.name, project.description ?? '', ...dirPaths],
        icon: <FolderKanban className="h-4 w-4" aria-hidden />,
        onSelect: () => navigateTo({ kind: 'project', projectId: project.id, tab: 'sessions' }),
      });
    }

    // 4. Sessions (non-archived, sorted newest-first)
    const activeSessionKey =
      activeRoute.kind === 'session' ? `${activeRoute.nodeId}/${activeRoute.sessionId}` : '';
    const sortedSessions = Object.values(sessionsByKey)
      .filter((session) => !session.archived)
      .sort(
        (left, right) =>
          getSessionTimeMs(right, activityByKey[right.key])
          - getSessionTimeMs(left, activityByKey[left.key]),
      );

    for (const session of sortedSessions) {
      const title = getSessionDisplayTitle(session);
      const nodeName = nodesById[session.nodeId]?.name ?? session.nodeId;
      const projectName = session.projectId ? (projectsById[session.projectId]?.name ?? '') : '';
      const status = deriveSessionSidebarStatus(activityByKey[session.key], session.key === activeSessionKey);
      const statusText = statusAriaLabel(status);
      const badgeTone =
        status === 'waiting' || status === 'failed'
          ? 'waiting'
          : status === 'running' || status === 'background'
            ? 'running'
            : 'default';

      items.push({
        id: `session:${session.key}`,
        group: 'sessions',
        groupLabel: '会话',
        label: title,
        subtitle: [projectName, nodeName].filter(Boolean).join(' · '),
        badge: statusText || undefined,
        badgeTone,
        keywords: [
          'session',
          '会话',
          session.sessionId,
          session.summary ?? '',
          session.path ?? '',
          session.directory ?? '',
          session.provider ?? '',
          nodeName,
          projectName,
        ],
        icon: <LLMProviderLogo provider={session.provider ?? 'claude'} className="h-4 w-4" />,
        onSelect: () =>
          navigateTo({
            kind: 'session',
            nodeId: session.nodeId,
            sessionId: session.sessionId,
            projectId: session.projectId ?? null,
          }),
      });
    }

    // 5. Machines
    for (const machine of orderedMachines) {
      const isMain = machine.id === mainNodeId;
      items.push({
        id: `machine:${machine.id}`,
        group: 'machines',
        groupLabel: '机器',
        label: machine.name,
        subtitle: machine.online
          ? `${isMain ? '主节点 · ' : ''}在此机器新建会话`
          : '机器离线 · 打开设置检查状态',
        badge: machine.online ? '在线' : '离线',
        badgeTone: machine.online ? 'online' : 'offline',
        keywords: [
          'machine',
          'node',
          'server',
          '机器',
          '节点',
          machine.id,
          machine.name,
          machine.online ? 'online 在线' : 'offline 离线',
          isMain ? 'main 主节点' : '',
        ],
        icon: <Server className="h-4 w-4" aria-hidden />,
        onSelect: () => {
          if (machine.online) {
            launchNewSession({ nodeId: machine.id });
          } else {
            navigateTo({ kind: 'overview', tab: 'settings' });
          }
        },
      });
    }

    // 6. Shared sessions
    for (const grant of Object.values(sharedGrantsById)) {
      items.push({
        id: `shared:${grant.id}`,
        group: 'shared',
        groupLabel: '共享会话',
        label: grant.title || grant.id,
        subtitle: grant.ownerName ? `来自 ${grant.ownerName}` : '共享给我的会话',
        keywords: ['shared', '共享', grant.id, grant.title ?? '', grant.ownerName ?? ''],
        icon: <Share2 className="h-4 w-4" aria-hidden />,
        onSelect: () =>
          navigateTo({
            kind: 'shared-session',
            grantId: grant.id,
            ...(grant.apiRoot ? { apiRoot: grant.apiRoot } : {}),
          }),
      });
    }

    return items;
  }, [
    activeProjectId,
    activeRoute,
    activityByKey,
    automationsEnabled,
    extraActions,
    isAdmin,
    launchNewSession,
    legacyFallbackUrl,
    mainNodeId,
    navigateTo,
    nodesById,
    onToggleSidebar,
    onToggleTheme,
    openAutomationsForProject,
    orderedMachines,
    orderedProjects,
    preferredOnlineNodeId,
    projectsById,
    sessionsByKey,
    sharedGrantsById,
    switchToLegacy,
    tokens.length,
  ]);

  const { groupedSections, flatItems } = useMemo(() => {
    const matched = allItems.filter((item) => matchesTokens(item, tokens));
    const sessionLimit = tokens.length > 0 ? SEARCH_SESSION_LIMIT : DEFAULT_SESSION_BROWSE_LIMIT;

    const byGroup = new Map<PaletteGroupId, PaletteItem[]>();
    for (const item of matched) {
      const bucket = byGroup.get(item.group) ?? [];
      if (item.group === 'sessions' && bucket.length >= sessionLimit) continue;
      bucket.push(item);
      byGroup.set(item.group, bucket);
    }

    const sections: Array<{ group: PaletteGroupId; label: string; items: PaletteItem[] }> = [];
    const flat: PaletteItem[] = [];
    for (const group of GROUP_ORDER) {
      const list = byGroup.get(group);
      if (!list || list.length === 0) continue;
      sections.push({ group, label: list[0].groupLabel, items: list });
      flat.push(...list);
    }

    return { groupedSections: sections, flatItems: flat };
  }, [allItems, tokens]);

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
            aria-activedescendant={activeItem ? `${listboxId}-${activeItem.id}` : undefined}
            aria-autocomplete="list"
            aria-label="搜索机器、项目、会话或操作"
            placeholder="搜索机器、项目、会话、视图或操作..."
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
          {groupedSections.length === 0 ? (
            <div className="wb-palette-empty" data-testid="palette-empty">
              没有匹配「{query}」的机器、项目、会话或操作
            </div>
          ) : (
            groupedSections.map((section) => (
              <div key={section.group} className="wb-palette-group" data-group={section.group}>
                <div className="wb-palette-group-heading">{section.label}</div>
                {section.items.map((item) => {
                  const itemIndex = indexById.get(item.id) ?? -1;
                  const isActive = itemIndex === clampedActiveIndex;
                  return (
                    <button
                      key={item.id}
                      id={`${listboxId}-${item.id}`}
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

/**
 * Unified React Shell Command Palette (`Cmd/Ctrl+K`):
 * searches across machines, projects, sessions, top-level views (Overview, Usage, Settings),
 * and quick actions (New Session, Open Project Automations, Switch to Legacy Workbench).
 */
export function UnifiedCommandPalette({
  open: controlledOpen,
  onOpenChange,
  enableGlobalShortcut = true,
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
    if (!enableGlobalShortcut || typeof document === 'undefined') return undefined;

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
  }, [enableGlobalShortcut, isOpen, setOpen]);

  const handleClose = useCallback(() => {
    setOpen(false);
  }, [setOpen]);

  if (!isOpen || typeof document === 'undefined') {
    return null;
  }

  return createPortal(
    <UnifiedCommandPaletteDialog {...dialogProps} onClose={handleClose} />,
    document.body,
  );
}

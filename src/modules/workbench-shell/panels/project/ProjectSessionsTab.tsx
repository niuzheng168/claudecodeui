import { useCallback, useMemo, useState } from 'react';
import {
  CheckCheck,
  Clock,
  FolderGit2,
  FolderPlus,
  History,
  Loader2,
  Plus,
  RefreshCw,
  Settings2,
} from 'lucide-react';

import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import {
  GROUP_LABELS,
  OVERVIEW_GROUPS,
  activityText,
  baseName,
  branchPrefix,
  cardState,
  compactTime,
  groupActivity,
  groupDetail,
  homeDirectories,
  sessionKey,
  taskBranch,
  workDirectories,
} from '@/modules/workbench-shell/model';
import type { OverviewGroupId } from '@/modules/workbench-shell/model';
import {
  errorMessage,
  extractTaskFolderBadge,
  formatClockTime,
  machineNameOf,
  machineOnlineOf,
  sessionBelongsToProject,
  toEpochMs,
  toOverviewActivityEntry,
  useNowMs,
} from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import type {
  EnrichedSessionActivity,
  NotifyFn,
  TaskFolderKind,
} from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import type {
  WorkbenchMachineSummary,
  WorkbenchProject,
  WorkbenchProjectTab,
  WorkbenchSessionActivity,
  WorkbenchSessionSummary,
} from '@/modules/workbench-shell/store';
import type { NodeTransportRegistry } from '@/shared/transport';
import { useNodeTransportRegistry } from '@/shared/transport';
import { Badge, Button, Dialog, DialogContent, DialogTitle } from '@/shared/ui';
import { cn } from '@/shared/utils';

export type NewSessionLaunchParams = {
  nodeId: string;
  directory?: string;
  workbenchProjectId: string;
  taskName?: string;
  branch?: string;
};

export type ProjectSessionsTabProps = {
  project: WorkbenchProject;
  machines: readonly WorkbenchMachineSummary[];
  sessions: readonly WorkbenchSessionSummary[];
  activityByKey: Readonly<Record<string, WorkbenchSessionActivity>>;
  portalApi: PortalApiClient;
  transportRegistry?: NodeTransportRegistry | null;
  activeSessionKey?: string;
  isNewUi?: boolean;
  onOpenSession: (nodeId: string, sessionId: string) => void;
  onNewSession?: (params: NewSessionLaunchParams) => void;
  onSelectTab?: (tab: WorkbenchProjectTab) => void;
  onMarkReads?: (reads: Array<{ nodeId: string; sessionId: string; at: number }>) => Promise<void> | void;
  onRefresh?: () => Promise<void> | void;
  onNotify?: NotifyFn;
};

type TaskFilter = 'all' | 'tasks' | TaskFolderKind;

type SummaryHistoryItem = {
  text: string;
  at: number;
  kind?: string;
};

const TASK_FILTER_OPTIONS: ReadonlyArray<{ id: TaskFilter; label: string }> = [
  { id: 'all', label: '全部会话' },
  { id: 'tasks', label: '仅任务目录' },
  { id: 'task', label: 'codey-task' },
  { id: 'ado', label: 'codey-ado' },
  { id: 'auto', label: 'codey-auto' },
];

function statusDotClass(state: OverviewGroupId | 'failed'): string {
  switch (state) {
    case 'waiting':
      return 'bg-amber-500';
    case 'failed':
      return 'bg-destructive';
    case 'unread':
      return 'bg-emerald-500';
    case 'running':
      return 'bg-sky-500 animate-pulse';
    case 'background':
      return 'bg-violet-500';
    case 'idle':
    default:
      return 'bg-muted-foreground/40';
  }
}

function taskBadgeTone(kind: TaskFolderKind): string {
  switch (kind) {
    case 'ado':
      return 'border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300';
    case 'auto':
      return 'border-violet-500/30 bg-violet-500/10 text-violet-700 dark:text-violet-300';
    case 'task':
    default:
      return 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300';
  }
}

export function ProjectSessionsTab({
  project,
  machines,
  sessions,
  activityByKey,
  portalApi,
  transportRegistry,
  activeSessionKey = '',
  isNewUi = false,
  onOpenSession,
  onNewSession,
  onSelectTab,
  onMarkReads,
  onRefresh,
  onNotify,
}: ProjectSessionsTabProps) {
  const contextRegistry = useNodeTransportRegistry();
  const registry = transportRegistry ?? contextRegistry;
  const now = useNowMs(30_000);

  const [taskFilter, setTaskFilter] = useState<TaskFilter>('all');
  const [markingRead, setMarkingRead] = useState(false);
  const [creatingTask, setCreatingTask] = useState(false);
  const [newSessionDialogOpen, setNewSessionDialogOpen] = useState(false);
  const [selectedLaunchMode, setSelectedLaunchMode] = useState<'task' | 'directory'>('task');
  const [selectedMachineId, setSelectedMachineId] = useState('');
  const [selectedDirKey, setSelectedDirKey] = useState('');

  const [summaryDialog, setSummaryDialog] = useState<{
    open: boolean;
    title: string;
    loading: boolean;
    error: string;
    items: SummaryHistoryItem[];
  }>({ open: false, title: '', loading: false, error: '', items: [] });

  const projectHomes = useMemo(() => homeDirectories(project), [project]);
  const homeMachineIds = useMemo(() => [...projectHomes.keys()], [projectHomes]);
  const allWorkDirs = useMemo(() => workDirectories(project), [project]);

  const enrichedEntries = useMemo<EnrichedSessionActivity[]>(() => {
    const projectSessions = sessions.filter(
      (session) => !session.archived && !session.isSubagent && sessionBelongsToProject(session, project),
    );
    const byKey = new Map<string, WorkbenchSessionSummary>();
    for (const session of projectSessions) {
      byKey.set(sessionKey(session.nodeId, session.sessionId), session);
    }

    const result: EnrichedSessionActivity[] = [];
    for (const [key, session] of byKey) {
      const activity = activityByKey[key];
      const baseEntry = activity
        ? toOverviewActivityEntry(activity)
        : {
            nodeId: session.nodeId,
            sessionId: session.sessionId,
            state: 'idle',
            lastActivity: toEpochMs(session.updatedAt ?? session.createdAt) || undefined,
          };
      const path = session.path || session.directory || '';
      const summaryText =
        activity?.latestSummary?.text ||
        activity?.summary ||
        session.summary ||
        '';
      result.push({
        ...baseEntry,
        title: session.title || session.summary || baseName(path) || session.sessionId.slice(0, 12),
        path,
        provider: session.provider || '',
        summaryText,
        taskBadge: extractTaskFolderBadge(path),
        session,
      });
    }
    return result;
  }, [activityByKey, project, sessions]);

  const taskFolderCounts = useMemo(() => {
    const counts = { total: 0, task: 0, ado: 0, auto: 0 };
    for (const entry of enrichedEntries) {
      if (entry.taskBadge) {
        counts.total += 1;
        counts[entry.taskBadge.kind] += 1;
      }
    }
    return counts;
  }, [enrichedEntries]);

  const filteredEntries = useMemo(() => {
    if (taskFilter === 'all') return enrichedEntries;
    if (taskFilter === 'tasks') return enrichedEntries.filter((entry) => Boolean(entry.taskBadge));
    return enrichedEntries.filter((entry) => entry.taskBadge?.kind === taskFilter);
  }, [enrichedEntries, taskFilter]);

  const grouped = useMemo(
    () => groupActivity(filteredEntries, { viewing: activeSessionKey }),
    [activeSessionKey, filteredEntries],
  );

  const unreadEntries = grouped.unread;
  const attentionCount = grouped.waiting.length + grouped.unread.length;

  const handleMarkAllRead = useCallback(async () => {
    if (!unreadEntries.length || markingRead) return;
    setMarkingRead(true);
    const readTimestamp = Date.now();
    const reads = unreadEntries.map((entry) => ({
      nodeId: entry.nodeId,
      sessionId: entry.sessionId,
      at: Math.max(readTimestamp, (entry.turnEndedAt ?? 0) + 1),
    }));
    try {
      if (onMarkReads) {
        await onMarkReads(reads);
      } else {
        await portalApi.activity.markReads(reads);
      }
      onNotify?.(`已将 ${reads.length} 个会话标为已读`, 'success');
    } catch (error) {
      onNotify?.(errorMessage(error, '标记已读失败'), 'error');
    } finally {
      setMarkingRead(false);
    }
  }, [markingRead, onMarkReads, onNotify, portalApi.activity, unreadEntries]);

  const openSummaryHistory = useCallback(
    async (entry: EnrichedSessionActivity) => {
      setSummaryDialog({
        open: true,
        title: entry.title,
        loading: true,
        error: '',
        items: [],
      });
      try {
        const res = await portalApi.activity.summaries(entry.nodeId, entry.sessionId);
        const raw = Array.isArray(res.summaries) ? res.summaries : [];
        const items: SummaryHistoryItem[] = raw
          .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
          .map((item) => ({
            text: String(item.text ?? item.summary ?? ''),
            at: toEpochMs(item.at ?? item.createdAt),
            kind: typeof item.kind === 'string' ? item.kind : undefined,
          }))
          .filter((item) => Boolean(item.text));
        setSummaryDialog({
          open: true,
          title: entry.title,
          loading: false,
          error: '',
          items,
        });
      } catch (error) {
        setSummaryDialog({
          open: true,
          title: entry.title,
          loading: false,
          error: errorMessage(error, '读取总结历史失败'),
          items: [],
        });
      }
    },
    [portalApi.activity],
  );

  const launchTaskFolderOnMachine = useCallback(
    async (nodeId: string) => {
      if (!onNewSession) return;
      const homeDir = projectHomes.get(nodeId);
      if (!project.home || !homeDir) {
        onNewSession({ nodeId, directory: homeDir?.path, workbenchProjectId: project.id });
        return;
      }
      setCreatingTask(true);
      try {
        let taskName = '';
        let createdPath = '';
        let branch = '';

        // 1. Allocate task name from Portal
        const allocated = await portalApi.projects.createTaskFolder(project.id, { nodeId });
        const rawName =
          typeof allocated.name === 'string'
            ? allocated.name
            : typeof (allocated.task as Record<string, unknown> | undefined)?.name === 'string'
              ? String((allocated.task as Record<string, unknown>).name)
              : '';
        if (rawName) {
          taskName = rawName;
          try {
            branch = taskBranch(project, taskName);
          } catch {
            branch = '';
          }
        }

        // 2. Materialize task folder on node if NodeTransport is available
        if (registry && taskName) {
          const transport = registry.getTransport(nodeId);
          const response = await transport.fetch('/api/project-home/tasks', {
            method: 'POST',
            body: JSON.stringify({
              home: project.home,
              name: taskName,
              branch: branch || undefined,
              project: {
                id: project.id,
                name: project.name,
                repos: project.repos ?? [],
              },
            }),
          });
          if (response.ok) {
            const payload = (await response.json()) as {
              data?: { path?: string };
              path?: string;
            };
            createdPath = payload.data?.path ?? payload.path ?? '';
          }
        }

        const sep = homeDir.path.includes('\\') ? '\\' : '/';
        const resolvedPath =
          createdPath ||
          (taskName
            ? `${homeDir.path.replace(/[\\/]+$/, '')}${sep}tasks${sep}${taskName}`
            : homeDir.path);

        onNewSession({
          nodeId,
          directory: resolvedPath,
          workbenchProjectId: project.id,
          taskName: taskName || undefined,
          branch: branch || undefined,
        });
        setNewSessionDialogOpen(false);
        if (taskName) {
          onNotify?.(`已创建任务目录 ${taskName}`, 'success');
        }
      } catch (error) {
        onNotify?.(errorMessage(error, '创建任务目录失败'), 'error');
      } finally {
        setCreatingTask(false);
      }
    },
    [onNewSession, onNotify, portalApi.projects, project, projectHomes, registry],
  );

  const openNewSessionLauncher = useCallback(() => {
    const onlineHomeMachine =
      homeMachineIds.find((id) => machineOnlineOf(machines.find((m) => m.id === id))) ??
      homeMachineIds[0] ??
      '';
    const firstDir = allWorkDirs[0];
    if (onlineHomeMachine && homeMachineIds.length === 1 && allWorkDirs.length <= 1 && !project.repos?.length) {
      void launchTaskFolderOnMachine(onlineHomeMachine);
      return;
    }
    setSelectedLaunchMode(onlineHomeMachine ? 'task' : 'directory');
    setSelectedMachineId(onlineHomeMachine || firstDir?.nodeId || machines[0]?.id || '');
    setSelectedDirKey(firstDir ? `${firstDir.nodeId}\n${firstDir.path}` : '');
    setNewSessionDialogOpen(true);
  }, [allWorkDirs, homeMachineIds, launchTaskFolderOnMachine, machines, project.repos]);

  const handleConfirmLaunch = useCallback(async () => {
    if (!onNewSession) return;
    if (selectedLaunchMode === 'task' && selectedMachineId && projectHomes.has(selectedMachineId)) {
      await launchTaskFolderOnMachine(selectedMachineId);
      return;
    }
    const [dirNodeId, dirPath] = selectedDirKey.split('\n');
    const targetNodeId = dirNodeId || selectedMachineId || machines[0]?.id;
    if (!targetNodeId) {
      onNotify?.('请先选择一台机器或目录', 'error');
      return;
    }
    onNewSession({
      nodeId: targetNodeId,
      directory: dirPath || undefined,
      workbenchProjectId: project.id,
    });
    setNewSessionDialogOpen(false);
  }, [
    launchTaskFolderOnMachine,
    machines,
    onNewSession,
    onNotify,
    project.id,
    projectHomes,
    selectedDirKey,
    selectedLaunchMode,
    selectedMachineId,
  ]);

  return (
    <div className="space-y-4">
      {/* 0.4.27 Project Home & Quick Actions Banner */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card px-4 py-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <FolderGit2 className="size-4 shrink-0 text-muted-foreground" />
            {project.home ? (
              <>
                <span className="text-sm font-medium text-foreground">
                  主目录 <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">~/{project.home}</code>
                </span>
                <Badge variant="outline" className="text-[11px]">
                  {project.repos?.length ?? 0} 个仓库
                </Badge>
                <Badge variant="outline" className="font-mono text-[11px]">
                  分支前缀 {branchPrefix(project)}
                </Badge>
                {homeMachineIds.length > 0 && (
                  <Badge variant="secondary" className="text-[11px]">
                    已准备 {homeMachineIds.length} 台机器
                  </Badge>
                )}
              </>
            ) : (
              <span className="text-sm text-muted-foreground">
                尚未配置项目主目录与任务目录（0.4.27 Project Home）
              </span>
            )}
          </div>
          {project.home && project.repos && project.repos.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              {project.repos.map((repo) => (
                <span
                  key={repo.name}
                  className="rounded border border-border/70 bg-muted/40 px-1.5 py-0.5 font-mono text-[11px]"
                >
                  {repo.name}
                </span>
              ))}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {!project.home && onSelectTab && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 gap-1.5 text-xs"
              onClick={() => onSelectTab('settings')}
            >
              <Settings2 className="size-3.5" />
              配置主目录
            </Button>
          )}
          {unreadEntries.length > 0 && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 gap-1.5 text-xs"
              disabled={markingRead}
              onClick={() => void handleMarkAllRead()}
            >
              {markingRead ? <Loader2 className="size-3.5 animate-spin" /> : <CheckCheck className="size-3.5" />}
              全部已读 ({unreadEntries.length})
            </Button>
          )}
          {onRefresh && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-8 gap-1.5 text-xs"
              onClick={() => void onRefresh()}
            >
              <RefreshCw className="size-3.5" />
              刷新
            </Button>
          )}
          {onNewSession && (
            <Button
              type="button"
              size="sm"
              className="h-8 gap-1.5 text-xs"
              disabled={creatingTask}
              onClick={openNewSessionLauncher}
            >
              {creatingTask ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : homeMachineIds.length > 0 ? (
                <FolderPlus className="size-3.5" />
              ) : (
                <Plus className="size-3.5" />
              )}
              {homeMachineIds.length > 0 ? '新建任务会话' : '新建会话'}
            </Button>
          )}
        </div>
      </div>

      {/* Task folder filter strip (0.4.27 codey-task-*, codey-ado-*, codey-auto-*) */}
      {taskFolderCounts.total > 0 && (
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="任务目录筛选">
          {TASK_FILTER_OPTIONS.map((option) => {
            const count =
              option.id === 'all'
                ? enrichedEntries.length
                : option.id === 'tasks'
                  ? taskFolderCounts.total
                  : taskFolderCounts[option.id];
            if (option.id !== 'all' && count === 0) return null;
            const active = taskFilter === option.id;
            return (
              <button
                key={option.id}
                type="button"
                onClick={() => setTaskFilter(option.id)}
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors',
                  active
                    ? 'border-primary bg-primary/10 text-primary'
                    : 'border-border bg-background text-muted-foreground hover:bg-muted/60 hover:text-foreground',
                )}
              >
                <span>{option.label}</span>
                <span className="font-mono text-[11px] opacity-80">{count}</span>
              </button>
            );
          })}
        </div>
      )}

      {/* Session activity groups */}
      {filteredEntries.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border bg-muted/20 px-6 py-10 text-center">
          <p className="text-sm font-medium text-foreground">
            {enrichedEntries.length === 0 ? '这个项目还没有会话' : '当前筛选下没有匹配的会话'}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            {enrichedEntries.length === 0
              ? '点击右上角新建会话，或在项目设置中配置目录与主目录。'
              : '切换筛选条件查看项目下的全部会话。'}
          </p>
        </div>
      ) : (
        <div className="space-y-5">
          {attentionCount === 0 && grouped.running.length === 0 && grouped.background.length === 0 && (
            <div className="rounded-md border border-border/60 bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
              当前没有等你处理或运行中的会话。
            </div>
          )}

          {OVERVIEW_GROUPS.map((groupId) => {
            const items = grouped[groupId];
            if (items.length === 0) return null;

            return (
              <section key={groupId} className="space-y-2" aria-label={GROUP_LABELS[groupId]}>
                <div className="flex items-center gap-2">
                  <span className={cn('size-2 rounded-full', statusDotClass(groupId))} />
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    {GROUP_LABELS[groupId]}
                  </h3>
                  <span className="font-mono text-xs text-muted-foreground">{items.length}</span>
                </div>

                {isNewUi ? (
                  <div className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
                    {items.map((entry) => {
                      const visualState = cardState(entry, groupId);
                      const key = sessionKey(entry.nodeId, entry.sessionId);
                      const timeLabel = compactTime(
                        entry.turnEndedAt ?? entry.lastActivity ?? entry.since ?? 0,
                        now,
                      );
                      return (
                        <div
                          key={key}
                          className="flex items-center gap-3 px-3.5 py-2.5 transition-colors hover:bg-muted/40"
                        >
                          <span className={cn('size-2 shrink-0 rounded-full', statusDotClass(visualState))} />
                          <button
                            type="button"
                            className="min-w-0 flex-1 text-left"
                            onClick={() => onOpenSession(entry.nodeId, entry.sessionId)}
                          >
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="truncate text-sm font-medium text-foreground">
                                {entry.title}
                              </span>
                              {entry.taskBadge && (
                                <Badge
                                  variant="outline"
                                  className={cn(
                                    'px-1.5 py-0 font-mono text-[10px]',
                                    taskBadgeTone(entry.taskBadge.kind),
                                  )}
                                >
                                  {entry.taskBadge.name}
                                </Badge>
                              )}
                              <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
                                {machineNameOf(machines, entry.nodeId)}
                              </Badge>
                            </div>
                            {entry.summaryText && (
                              <p className="mt-0.5 truncate text-xs text-muted-foreground">
                                {entry.summaryText}
                              </p>
                            )}
                          </button>
                          <div className="flex shrink-0 items-center gap-2">
                            <span className="font-mono text-xs text-muted-foreground">
                              {timeLabel || activityText(entry, groupId, now)}
                            </span>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              className="size-7 text-muted-foreground"
                              title="查看总结历史"
                              aria-label={`查看 ${entry.title} 的总结历史`}
                              onClick={() => void openSummaryHistory(entry)}
                            >
                              <History className="size-3.5" />
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div className="grid gap-2.5 sm:grid-cols-2">
                    {items.map((entry) => {
                      const visualState = cardState(entry, groupId);
                      const detail = groupDetail(entry, groupId);
                      const key = sessionKey(entry.nodeId, entry.sessionId);
                      return (
                        <div
                          key={key}
                          className="flex flex-col justify-between rounded-lg border border-border bg-card p-3.5 transition-colors hover:border-primary/40"
                        >
                          <button
                            type="button"
                            className="space-y-1.5 text-left"
                            onClick={() => onOpenSession(entry.nodeId, entry.sessionId)}
                          >
                            <div className="flex items-start justify-between gap-2">
                              <span className="line-clamp-1 text-sm font-medium text-foreground">
                                {entry.title}
                              </span>
                              <span className="flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground">
                                <Clock className="size-3" />
                                {activityText(entry, groupId, now)}
                              </span>
                            </div>

                            <div className="flex flex-wrap items-center gap-1.5">
                              {detail && (
                                <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                                  <span className={cn('size-1.5 rounded-full', statusDotClass(visualState))} />
                                  {detail}
                                </span>
                              )}
                              {entry.taskBadge && (
                                <Badge
                                  variant="outline"
                                  className={cn(
                                    'px-1.5 py-0 font-mono text-[10px]',
                                    taskBadgeTone(entry.taskBadge.kind),
                                  )}
                                >
                                  {entry.taskBadge.name}
                                </Badge>
                              )}
                            </div>

                            {entry.summaryText && (
                              <p className="line-clamp-2 text-xs text-muted-foreground">
                                {entry.summaryText}
                              </p>
                            )}
                          </button>

                          <div className="mt-3 flex items-center justify-between gap-2 border-t border-border/60 pt-2 text-[11px] text-muted-foreground">
                            <div className="flex min-w-0 items-center gap-1.5">
                              <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
                                {machineNameOf(machines, entry.nodeId)}
                              </Badge>
                              {entry.path && (
                                <span className="truncate font-mono" title={entry.path}>
                                  {baseName(entry.path)}
                                </span>
                              )}
                            </div>
                            <button
                              type="button"
                              className="inline-flex shrink-0 items-center gap-1 text-muted-foreground hover:text-foreground"
                              onClick={() => void openSummaryHistory(entry)}
                            >
                              <History className="size-3" />
                              历史
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}

      {/* New Session / Task Folder Launcher Dialog */}
      <Dialog open={newSessionDialogOpen} onOpenChange={setNewSessionDialogOpen}>
        <DialogContent className="max-w-md space-y-4 p-5">
          <DialogTitle className="not-sr-only text-base font-semibold text-foreground">
            在 {project.name} 中新建会话
          </DialogTitle>

          {homeMachineIds.length > 0 && (
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setSelectedLaunchMode('task')}
                className={cn(
                  'flex-1 rounded-md border px-3 py-2 text-left text-xs transition-colors',
                  selectedLaunchMode === 'task'
                    ? 'border-primary bg-primary/10 text-foreground'
                    : 'border-border text-muted-foreground hover:bg-muted/40',
                )}
              >
                <div className="font-medium">新建任务目录（推荐）</div>
                <div className="mt-0.5 text-[11px] opacity-80">
                  自动分配 codey-task-XXXX 与 {branchPrefix(project)} 分支
                </div>
              </button>
              <button
                type="button"
                onClick={() => setSelectedLaunchMode('directory')}
                className={cn(
                  'flex-1 rounded-md border px-3 py-2 text-left text-xs transition-colors',
                  selectedLaunchMode === 'directory'
                    ? 'border-primary bg-primary/10 text-foreground'
                    : 'border-border text-muted-foreground hover:bg-muted/40',
                )}
              >
                <div className="font-medium">在已有目录启动</div>
                <div className="mt-0.5 text-[11px] opacity-80">选择已登记的项目或仓库目录</div>
              </button>
            </div>
          )}

          {selectedLaunchMode === 'task' && homeMachineIds.length > 0 ? (
            <div className="space-y-2">
              <label className="block text-xs font-medium text-foreground" htmlFor="session-home-machine">
                目标机器（已准备 ~/{project.home}）
              </label>
              <select
                id="session-home-machine"
                value={selectedMachineId}
                onChange={(event) => setSelectedMachineId(event.target.value)}
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground"
              >
                {homeMachineIds.map((nodeId) => {
                  const machine = machines.find((m) => m.id === nodeId);
                  return (
                    <option key={nodeId} value={nodeId}>
                      {machineNameOf(machines, nodeId)}
                      {machineOnlineOf(machine) ? '' : '（离线）'}
                    </option>
                  );
                })}
              </select>
            </div>
          ) : (
            <div className="space-y-2">
              <label className="block text-xs font-medium text-foreground" htmlFor="session-work-dir">
                工作目录
              </label>
              {allWorkDirs.length > 0 ? (
                <select
                  id="session-work-dir"
                  value={selectedDirKey}
                  onChange={(event) => setSelectedDirKey(event.target.value)}
                  className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground"
                >
                  {allWorkDirs.map((directory) => {
                    const key = `${directory.nodeId}\n${directory.path}`;
                    return (
                      <option key={key} value={key}>
                        [{machineNameOf(machines, directory.nodeId)}] {directory.path}
                      </option>
                    );
                  })}
                </select>
              ) : (
                <select
                  id="session-work-dir"
                  value={selectedMachineId}
                  onChange={(event) => setSelectedMachineId(event.target.value)}
                  className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground"
                >
                  {machines.map((machine) => (
                    <option key={machine.id} value={machine.id}>
                      {machine.name}
                    </option>
                  ))}
                </select>
              )}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-1">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setNewSessionDialogOpen(false)}
            >
              取消
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={creatingTask}
              onClick={() => void handleConfirmLaunch()}
            >
              {creatingTask && <Loader2 className="size-3.5 animate-spin" />}
              开始会话
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* Session Summary History Dialog */}
      <Dialog
        open={summaryDialog.open}
        onOpenChange={(open) => setSummaryDialog((prev) => ({ ...prev, open }))}
      >
        <DialogContent className="max-h-[80vh] max-w-lg overflow-y-auto p-5">
          <DialogTitle className="not-sr-only text-base font-semibold text-foreground">
            会话总结历史 · {summaryDialog.title}
          </DialogTitle>
          <div className="mt-3 space-y-2.5">
            {summaryDialog.loading ? (
              <div className="flex items-center gap-2 py-6 text-xs text-muted-foreground">
                <Loader2 className="size-4 animate-spin" />
                正在加载总结历史…
              </div>
            ) : summaryDialog.error ? (
              <p className="text-xs text-destructive">{summaryDialog.error}</p>
            ) : summaryDialog.items.length === 0 ? (
              <p className="py-4 text-xs text-muted-foreground">还没有保存的回合总结。</p>
            ) : (
              summaryDialog.items.map((item, index) => (
                <div
                  key={`${item.at}-${index}`}
                  className="rounded-md border border-border bg-muted/30 p-3 text-xs"
                >
                  <div className="mb-1 flex items-center justify-between text-[11px] text-muted-foreground">
                    <span>{item.kind || '回合总结'}</span>
                    <span className="font-mono">{formatClockTime(item.at)}</span>
                  </div>
                  <p className="whitespace-pre-wrap text-foreground">{item.text}</p>
                </div>
              ))
            )}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

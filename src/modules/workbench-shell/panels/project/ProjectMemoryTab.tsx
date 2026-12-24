import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ComponentProps } from 'react';
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Edit3,
  FilePlus2,
  Loader2,
  MoreHorizontal,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Wrench,
  X,
} from 'lucide-react';

import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import {
  MEMORY_KINDS,
  MEMORY_KIND_LABELS,
  MEMORY_MODE_LABELS,
  MEMORY_STATE_LABELS,
  compactTime,
  memoryKindGroup,
  memoryMode,
  memorySections,
  memorySource,
  sessionKey,
} from '@/modules/workbench-shell/model';
import type { MemoryKind } from '@/modules/workbench-shell/model';
import { MemoryHistoryDialog } from '@/modules/workbench-shell/panels/project/MemoryHistoryDialog';
import { MemoryNoteDialog } from '@/modules/workbench-shell/panels/project/MemoryNoteDialog';
import type {
  MemoryNoteDialogMode,
  ProjectMemoryEntry,
  ProjectMemoryProposal,
} from '@/modules/workbench-shell/panels/project/MemoryNoteDialog';
import {
  errorMessage,
  machineNameOf,
  toEpochMs,
  useNowMs,
} from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import type { NotifyFn } from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import { httpStatusOf } from '@/modules/workbench-shell/panels/project/projectTabHelpers';
import type {
  WorkbenchMachineSummary,
  WorkbenchProject,
  WorkbenchSessionSummary,
} from '@/modules/workbench-shell/store';
import { ActionMenu, Badge, Button, Input } from '@/shared/ui';
import { cn, copyTextToClipboard } from '@/shared/utils';

type ActionMenuItem = ComponentProps<typeof ActionMenu>['items'][number];

type MemoryStateFilter = 'all' | 'candidate' | 'adopted' | 'archived' | 'invalidated';
type MemoryKindFilter = 'all' | MemoryKind;

type MemoryStorageInfo = {
  nodeId: string;
};

type MemoryMaintenanceInfo = {
  runId?: string;
  status?: string;
  summary?: string;
  startedAt?: number | string;
  finishedAt?: number | string;
};

type MemoryUpdateJob = {
  sessionId: string;
  status: string;
  lastError?: string | null;
};

type MemoryUpdatesInfo = {
  pending?: number;
  retrying?: number;
  failed?: number;
  recent?: MemoryUpdateJob[];
};

export type ProjectMemorySummary = {
  totalCount: number;
  proposalCount: number;
  candidateCount: number;
};

export type ProjectMemoryTabProps = {
  project: WorkbenchProject;
  machines: readonly WorkbenchMachineSummary[];
  sessions: readonly WorkbenchSessionSummary[];
  portalApi: PortalApiClient;
  onOpenSession?: (nodeId: string, sessionId: string) => void;
  onNotify?: NotifyFn;
  onCountChange?: (summary: ProjectMemorySummary) => void;
};

const STATE_FILTER_OPTIONS: ReadonlyArray<{ id: MemoryStateFilter; label: string }> = [
  { id: 'all', label: '全部状态' },
  { id: 'candidate', label: '候选' },
  { id: 'adopted', label: '已采纳' },
  { id: 'archived', label: '已归档' },
  { id: 'invalidated', label: '已失效' },
];

const KIND_FILTER_OPTIONS: ReadonlyArray<{ id: MemoryKindFilter; label: string }> = [
  { id: 'all', label: '全部分类' },
  ...MEMORY_KINDS.map((kind) => ({ id: kind, label: MEMORY_KIND_LABELS[kind] ?? kind })),
];

const PROVIDER_NAMES: Readonly<Record<string, string>> = Object.freeze({
  claude: 'Claude',
  codex: 'Codex',
  antigravity: 'Google Antigravity',
  copilot: 'GitHub Copilot',
});

const UPDATE_JOB_STATUS_LABELS: Readonly<Record<string, string>> = Object.freeze({
  pending: '排队 / 等待主节点',
  working: '处理中',
  done: '完成',
  cancelled: '已取消',
  failed: '失败',
  skipped: '已跳过',
});

function entryDisplayTitle(entry: ProjectMemoryEntry): string {
  return (
    entry.title?.trim() ||
    entry.filename?.trim() ||
    (entry.body ?? '').trim().split(/\r?\n/, 1)[0]?.slice(0, 120) ||
    '未命名记忆'
  );
}

function matchesMemoryFilters(
  entry: ProjectMemoryEntry,
  stateFilter: MemoryStateFilter,
  kindFilter: MemoryKindFilter,
  normalizedQuery: string,
): boolean {
  if (stateFilter === 'candidate' && entry.state !== 'candidate') return false;
  if (stateFilter === 'adopted' && (entry.state !== 'adopted' || entry.archived)) return false;
  if (stateFilter === 'archived' && !(entry.state === 'adopted' && entry.archived)) return false;
  if (stateFilter === 'invalidated' && entry.state !== 'invalidated') return false;

  if (kindFilter !== 'all' && memoryKindGroup(entry.kind) !== kindFilter) return false;

  if (!normalizedQuery) return true;
  const haystack = [
    entry.title ?? '',
    entry.filename ?? '',
    entry.body ?? '',
    entry.branch ?? '',
    MEMORY_KIND_LABELS[entry.kind] ?? entry.kind,
  ]
    .join('\n')
    .toLowerCase();
  return haystack.includes(normalizedQuery);
}

function reportCounts(
  entries: readonly ProjectMemoryEntry[],
  total: number,
  proposals: readonly ProjectMemoryProposal[],
  onCountChange?: (summary: ProjectMemorySummary) => void,
): void {
  if (!onCountChange) return;
  const candidateCount = entries.filter((item) => item.state === 'candidate').length;
  onCountChange({
    totalCount: total,
    proposalCount: proposals.length,
    candidateCount,
  });
}

type MemoryFetchState = {
  loadedKey: string;
  entries: ProjectMemoryEntry[];
  proposals: ProjectMemoryProposal[];
  storage: MemoryStorageInfo | null;
  maintenance: MemoryMaintenanceInfo | null;
  updates: MemoryUpdatesInfo | null;
  /** Where the next 100 start; null when all are read. */
  nextCursor: number | null;
  revision: number | null;
  total: number;
  error: string;
};

export function ProjectMemoryTab({
  project,
  machines,
  sessions,
  portalApi,
  onOpenSession,
  onNotify,
  onCountChange,
}: ProjectMemoryTabProps) {
  const now = useNowMs(60_000);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [searchQuery, setSearchQuery] = useState('');
  const [stateFilter, setStateFilter] = useState<MemoryStateFilter>('all');
  const [kindFilter, setKindFilter] = useState<MemoryKindFilter>('all');
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [showArchived, setShowArchived] = useState(false);
  const [showInvalidated, setShowInvalidated] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [maintenanceBusy, setMaintenanceBusy] = useState(false);
  const [busyId, setBusyId] = useState('');
  const [historyEntry, setHistoryEntry] = useState<ProjectMemoryEntry | null>(null);

  // MemoryNoteDialog state
  const [dialogState, setDialogState] = useState<{
    open: boolean;
    mode: MemoryNoteDialogMode;
    entry: ProjectMemoryEntry | null;
    proposal: ProjectMemoryProposal | null;
  }>({
    open: false,
    mode: 'note',
    entry: null,
    proposal: null,
  });

  const [data, setData] = useState<MemoryFetchState>({
    loadedKey: '',
    entries: [],
    proposals: [],
    storage: null,
    maintenance: null,
    updates: null,
    nextCursor: null,
    revision: null,
    total: 0,
    error: '',
  });

  const requestKey = `${project.id}|${refreshNonce}`;
  const loading = data.loadedKey !== requestKey;

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;

    async function fetchMemory() {
      try {
        const res = await portalApi.projects.data.list(project.id, 'memory', {}, controller.signal);
        if (cancelled) return;
        const entries = Array.isArray(res.memory) ? (res.memory as ProjectMemoryEntry[]) : [];
        const proposals = Array.isArray(res.proposals)
          ? (res.proposals as ProjectMemoryProposal[])
          : [];
        const storage =
          res.storage && typeof res.storage === 'object'
            ? (res.storage as MemoryStorageInfo)
            : null;
        const maintenance =
          res.maintenance && typeof res.maintenance === 'object'
            ? (res.maintenance as MemoryMaintenanceInfo)
            : null;
        const updates =
          res.updates && typeof res.updates === 'object'
            ? (res.updates as MemoryUpdatesInfo)
            : null;
        const nextCursor = typeof res.nextCursor === 'number' ? res.nextCursor : null;
        const revision = typeof res.revision === 'number' ? res.revision : null;
        const total = typeof res.total === 'number' && Number.isFinite(res.total) ? res.total : entries.length;

        setData({
          loadedKey: requestKey,
          entries,
          proposals,
          storage,
          maintenance,
          updates,
          nextCursor,
          revision,
          total,
          error: '',
        });
      } catch (err) {
        if (cancelled || controller.signal.aborted) return;
        const message = errorMessage(err, '读取项目记忆失败');
        setData((prev) => ({
          ...prev,
          loadedKey: requestKey,
          error: message,
        }));
      }
    }

    void fetchMemory();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [portalApi.projects.data, project.id, requestKey]);

  useEffect(() => {
    if (!data.loadedKey) return;
    reportCounts(data.entries, data.total, data.proposals, onCountChange);
  }, [data.entries, data.loadedKey, data.proposals, data.total, onCountChange]);

  const sessionMap = useMemo(() => {
    const map = new Map<string, WorkbenchSessionSummary>();
    for (const item of sessions) {
      map.set(sessionKey(item.nodeId, item.sessionId), item);
    }
    return map;
  }, [sessions]);

  const sessionTitleOf = useCallback(
    (ref: { nodeId: string; sessionId: string }): string => {
      const found = sessionMap.get(sessionKey(ref.nodeId, ref.sessionId));
      return found?.title || `会话 ${ref.sessionId.slice(0, 8)}`;
    },
    [sessionMap],
  );

  const reload = useCallback(() => {
    setRefreshNonce((prev) => prev + 1);
  }, []);

  const toggleExpanded = useCallback((id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const handleLoadMore = useCallback(async () => {
    if (data.nextCursor === null || loadingMore) return;
    setLoadingMore(true);
    try {
      const res = await portalApi.projects.data.list(project.id, 'memory', {
        cursor: data.nextCursor,
        revision: data.revision,
      });
      const batch = Array.isArray(res.memory) ? (res.memory as ProjectMemoryEntry[]) : [];
      const nextCursor = typeof res.nextCursor === 'number' ? res.nextCursor : null;
      setData((prev) => {
        const mergedMap = new Map<string, ProjectMemoryEntry>();
        for (const item of prev.entries) mergedMap.set(item.id, item);
        for (const item of batch) mergedMap.set(item.id, item);
        const merged = [...mergedMap.values()];
        return {
          ...prev,
          entries: merged,
          nextCursor,
        };
      });
    } catch (err) {
      // Something changed meanwhile: the pages no longer fit together.
      if (httpStatusOf(err) === 409) {
        reload();
      } else {
        onNotify?.(errorMessage(err, '加载更多记忆失败'), 'error');
      }
    } finally {
      setLoadingMore(false);
    }
  }, [data.nextCursor, data.revision, loadingMore, onNotify, portalApi.projects.data, project.id, reload]);

  const handleUpdateEntry = useCallback(
    async (
      entry: ProjectMemoryEntry,
      patch: Record<string, unknown>,
      successText: string,
    ) => {
      if (busyId) return;
      setBusyId(entry.id);
      try {
        const res = await portalApi.projects.data.update(project.id, 'memory', entry.id, {
          ...patch,
          ...(entry.version !== undefined ? { version: entry.version } : {}),
        });
        const updated =
          res.memory && typeof res.memory === 'object'
            ? (res.memory as ProjectMemoryEntry)
            : ({ ...entry, ...patch } as ProjectMemoryEntry);
        setData((prev) => {
          const nextEntries = prev.entries.map((item) => (item.id === entry.id ? updated : item));
          return { ...prev, entries: nextEntries };
        });
        onNotify?.(successText, 'success');
      } catch (err) {
        onNotify?.(`记忆没有改成：${errorMessage(err)}`, 'error');
        if (httpStatusOf(err) === 409) reload();
      } finally {
        setBusyId('');
      }
    },
    [busyId, onNotify, portalApi.projects.data, project.id, reload],
  );

  const handleDeleteEntry = useCallback(
    async (entry: ProjectMemoryEntry) => {
      if (busyId) return;
      if (!window.confirm(`删除记忆「${entryDisplayTitle(entry)}」和它的改动历史？`)) return;
      setBusyId(entry.id);
      try {
        await portalApi.projects.data.delete(project.id, 'memory', entry.id);
        setData((prev) => {
          const nextEntries = prev.entries.filter((item) => item.id !== entry.id);
          return { ...prev, entries: nextEntries, total: Math.max(0, prev.total - 1) };
        });
        onNotify?.('已删除记忆', 'success');
      } catch (err) {
        onNotify?.(`删除记忆失败：${errorMessage(err)}`, 'error');
      } finally {
        setBusyId('');
      }
    },
    [busyId, onNotify, portalApi.projects.data, project.id],
  );

  const handleDismissProposal = useCallback(
    async (proposal: ProjectMemoryProposal) => {
      if (busyId || !window.confirm('丢弃这条会话提交的记录？它不会保存到项目记忆。')) return;
      setBusyId(`proposal:${proposal.id}`);
      try {
        await portalApi.projects.memory.deleteProposal(project.id, proposal.id);
        setData((prev) => {
          const nextProposals = prev.proposals.filter((item) => item.id !== proposal.id);
          return { ...prev, proposals: nextProposals };
        });
        onNotify?.('已丢弃这条记录', 'success');
      } catch (err) {
        onNotify?.(`丢弃失败：${errorMessage(err)}`, 'error');
      } finally {
        setBusyId('');
      }
    },
    [busyId, onNotify, portalApi.projects.memory, project.id],
  );

  const handleRunMaintenance = useCallback(async () => {
    if (maintenanceBusy) return;
    setMaintenanceBusy(true);
    try {
      await portalApi.projects.memory.runMaintenance(project.id, { deep: false });
      onNotify?.('已排队开始自动整理项目记忆，稍后刷新可查看结果', 'success');
      reload();
    } catch (err) {
      onNotify?.(`触发整理失败：${errorMessage(err)}`, 'error');
    } finally {
      setMaintenanceBusy(false);
    }
  }, [maintenanceBusy, onNotify, portalApi.projects.memory, project.id, reload]);

  const handleRollbackMaintenance = useCallback(
    async (runId: string) => {
      if (maintenanceBusy) return;
      if (!window.confirm('确认回滚这次自动整理？被修改或归档的记忆将恢复到整理前的状态。')) return;
      setMaintenanceBusy(true);
      try {
        const res = await portalApi.projects.memory.rollbackMaintenance(project.id, runId);
        const restored = Array.isArray(res.restored) ? res.restored.length : 0;
        onNotify?.(restored ? `已回滚 ${restored} 条记忆变更` : '已完成回滚', 'success');
        reload();
      } catch (err) {
        onNotify?.(`回滚失败：${errorMessage(err)}`, 'error');
      } finally {
        setMaintenanceBusy(false);
      }
    },
    [maintenanceBusy, onNotify, portalApi.projects.memory, project.id, reload],
  );

  const normalizedQuery = searchQuery.trim().toLowerCase();

  const stateCounts = useMemo(() => {
    let candidate = 0;
    let adopted = 0;
    let archived = 0;
    let invalidated = 0;
    for (const entry of data.entries) {
      if (entry.state === 'candidate') candidate += 1;
      else if (entry.state === 'invalidated') invalidated += 1;
      else if (entry.state === 'adopted' && entry.archived) archived += 1;
      else if (entry.state === 'adopted') adopted += 1;
    }
    return {
      all: data.entries.length,
      candidate,
      adopted,
      archived,
      invalidated,
    };
  }, [data.entries]);

  const filteredEntries = useMemo(
    () =>
      data.entries.filter((entry) =>
        matchesMemoryFilters(entry, stateFilter, kindFilter, normalizedQuery),
      ),
    [data.entries, kindFilter, normalizedQuery, stateFilter],
  );

  const sections = useMemo(() => memorySections(filteredEntries), [filteredEntries]);

  const filteredProposals = useMemo(() => {
    if (!normalizedQuery) return data.proposals;
    return data.proposals.filter((proposal) => proposal.text.toLowerCase().includes(normalizedQuery));
  }, [data.proposals, normalizedQuery]);

  const entryMenu = (entry: ProjectMemoryEntry): ActionMenuItem[] => [
    memoryMode(entry) === 'auto'
      ? {
          key: 'manual',
          label: '设为手动保护',
          description: '自动总结不再改动此文件',
          onSelect: () => void handleUpdateEntry(entry, { mode: 'manual' }, '已设为手动保护'),
        }
      : {
          key: 'auto',
          label: '允许自动整理',
          description: '模型可根据会话修改或删除此文件',
          onSelect: () => {
            if (window.confirm('允许模型在会话归档后修改或删除这个文件？改动会保留历史。')) {
              void handleUpdateEntry(entry, { mode: 'auto' }, '已允许自动整理');
            }
          },
        },
    {
      key: 'copy',
      label: '复制内容',
      onSelect: () =>
        void copyTextToClipboard(entry.body).then((copied) =>
          onNotify?.(copied ? '已复制' : '没有复制成', copied ? 'success' : 'error'),
        ),
    },
    ...(entry.state === 'adopted'
      ? [
          {
            key: 'invalidate',
            label: '设为失效',
            description: '不再算数，记录还在',
            onSelect: () => void handleUpdateEntry(entry, { state: 'invalidated' }, '已设为失效'),
          },
        ]
      : []),
    { key: 'history', label: '改动历史…', onSelect: () => setHistoryEntry(entry) },
    {
      key: 'delete',
      label: '删除',
      isDanger: true,
      showDividerBefore: true,
      onSelect: () => void handleDeleteEntry(entry),
    },
  ];

  const renderEntryCard = (entry: ProjectMemoryEntry) => {
    const title = entryDisplayTitle(entry);
    const expanded = expandedIds.has(entry.id);
    const source = memorySource(entry.source ?? 'user');
    const mode = memoryMode(entry);
    const isBusy = busyId === entry.id;
    const isMutedCard = entry.state === 'invalidated' || Boolean(entry.archived);

    return (
      <article
        key={entry.id}
        data-testid={`memory-card-${entry.id}`}
        className={cn(
          'rounded-lg border border-border bg-card transition-colors',
          isMutedCard && 'opacity-75',
        )}
      >
        <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5">
          <button
            type="button"
            className="flex min-w-0 flex-1 items-center gap-2 text-left"
            aria-expanded={expanded}
            onClick={() => toggleExpanded(entry.id)}
          >
            {expanded ? (
              <ChevronDown className="size-4 shrink-0 text-muted-foreground" />
            ) : (
              <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
            )}
            <span className="truncate text-sm font-medium text-foreground" title={title}>
              {title}
            </span>
            <Badge variant="outline" className="shrink-0 px-1.5 py-0 text-[10px]">
              {MEMORY_MODE_LABELS[mode]}
            </Badge>
            <Badge variant="secondary" className="shrink-0 px-1.5 py-0 text-[10px]">
              {MEMORY_KIND_LABELS[entry.kind] ?? entry.kind}
            </Badge>
            {entry.branch && (
              <Badge variant="outline" className="shrink-0 px-1.5 py-0 font-mono text-[10px]">
                branch: {entry.branch}
              </Badge>
            )}
            {entry.state === 'candidate' && (
              <Badge
                variant="outline"
                className="shrink-0 border-amber-500/40 bg-amber-500/10 px-1.5 py-0 text-[10px] text-amber-700 dark:text-amber-300"
              >
                {MEMORY_STATE_LABELS.candidate}
              </Badge>
            )}
            {entry.archived && (
              <Badge variant="outline" className="shrink-0 px-1.5 py-0 text-[10px] text-muted-foreground">
                已归档
              </Badge>
            )}
            {entry.state === 'invalidated' && (
              <Badge variant="outline" className="shrink-0 px-1.5 py-0 text-[10px] text-muted-foreground">
                {MEMORY_STATE_LABELS.invalidated}
              </Badge>
            )}
            {entry.staleWarning && (
              <Badge
                variant="outline"
                title={entry.staleWarning.reason}
                className="shrink-0 border-amber-500/40 bg-amber-500/10 px-1.5 py-0 text-[10px] text-amber-700 dark:text-amber-300"
              >
                待复核
              </Badge>
            )}
          </button>

          <div className="flex shrink-0 flex-wrap items-center gap-1">
            {entry.state === 'candidate' && (
              <>
                <Button
                  type="button"
                  size="sm"
                  className="h-7 gap-1 px-2 text-xs"
                  disabled={isBusy}
                  onClick={() => void handleUpdateEntry(entry, { state: 'adopted' }, '已采纳该候选记忆')}
                >
                  <Check className="size-3" />
                  采纳
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 gap-1 px-2 text-xs"
                  disabled={isBusy}
                  onClick={() => void handleUpdateEntry(entry, { state: 'invalidated' }, '已标记为不采纳')}
                >
                  <X className="size-3" />
                  不采纳
                </Button>
              </>
            )}

            {entry.state === 'adopted' && !entry.archived && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
                disabled={isBusy}
                title="归档记忆"
                onClick={() => void handleUpdateEntry(entry, { archived: true }, '记忆已归档')}
              >
                <Archive className="size-3.5" />
                归档
              </Button>
            )}

            {entry.state === 'adopted' && entry.archived && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 gap-1 px-2 text-xs"
                disabled={isBusy}
                onClick={() => void handleUpdateEntry(entry, { archived: false }, '已恢复到活跃记忆')}
              >
                <ArchiveRestore className="size-3.5" />
                恢复到活跃
              </Button>
            )}

            {entry.state === 'invalidated' && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 gap-1 px-2 text-xs"
                disabled={isBusy}
                onClick={() => void handleUpdateEntry(entry, { state: 'adopted' }, '已重新采纳记忆')}
              >
                <Check className="size-3" />
                重新采纳
              </Button>
            )}

            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 gap-1 px-2 text-xs"
              disabled={isBusy}
              onClick={() =>
                setDialogState({
                  open: true,
                  mode: 'file',
                  entry,
                  proposal: null,
                })
              }
            >
              <Edit3 className="size-3.5" />
              编辑
            </Button>

            <ActionMenu
              label="更多操作"
              ariaLabel={`${title}：更多操作`}
              icon={MoreHorizontal}
              iconOnly
              portal
              variant="ghost"
              triggerClassName="h-7 w-7 p-0"
              disabled={isBusy}
              items={entryMenu(entry)}
            />
          </div>
        </div>

        {expanded && (
          <div className="space-y-3 border-t border-border/70 px-3.5 py-3 text-xs">
            {entry.staleWarning && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-amber-800 dark:text-amber-200">
                <span>代码核验提示：{entry.staleWarning.reason}</span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-6 px-2 text-[11px]"
                  disabled={isBusy}
                  onClick={() =>
                    void handleUpdateEntry(entry, { staleWarning: null }, '已忽略待复核提示')
                  }
                >
                  忽略提示
                </Button>
              </div>
            )}

            <pre className="whitespace-pre-wrap break-words rounded-md bg-muted/40 p-3 font-sans text-xs leading-relaxed text-foreground">
              {entry.body}
            </pre>

            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
              <div className="flex flex-wrap items-center gap-2">
                {entry.filename && <code className="font-mono">{entry.filename}</code>}
                <span>
                  {source.session ? (
                    <>
                      {source.label}（
                      {onOpenSession ? (
                        <button
                          type="button"
                          className="underline hover:text-foreground"
                          onClick={() =>
                            onOpenSession(source.session!.nodeId, source.session!.sessionId)
                          }
                        >
                          {sessionTitleOf(source.session)}
                        </button>
                      ) : (
                        sessionTitleOf(source.session)
                      )}
                      ）
                    </>
                  ) : (
                    source.label
                  )}
                </span>
                <span>更新于 {compactTime(toEpochMs(entry.updatedAt), now) || '刚刚'}</span>
              </div>
            </div>
          </div>
        )}
      </article>
    );
  };

  const archivedVisible = showArchived || stateFilter === 'archived' || Boolean(normalizedQuery);
  const invalidatedVisible =
    showInvalidated || stateFilter === 'invalidated' || Boolean(normalizedQuery);

  return (
    <div className="space-y-4" data-testid="project-memory-tab">
      {/* Header toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card px-4 py-3">
        <div className="min-w-0 space-y-1">
          <div className="flex items-center gap-2">
            <BookOpen className="size-4 text-muted-foreground" />
            <h2 className="text-sm font-semibold text-foreground">项目记忆</h2>
            <Badge variant="secondary" className="text-[11px]">
              {data.total} 条
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">
            {data.storage
              ? `存储在主节点：${machineNameOf(machines, data.storage.nodeId)}。资料与会话记忆统一管理；仅在归档后和每周自动整理允许自动整理的主题文件，手动保护文件永不自动修改。`
              : '每个项目独立存放在主节点，支持多个 Markdown 文件。请先在总览设置中指定主节点。'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            className="h-8 gap-1.5 text-xs"
            data-testid="memory-note-btn"
            onClick={() =>
              setDialogState({
                open: true,
                mode: 'note',
                entry: null,
                proposal: null,
              })
            }
          >
            <Sparkles className="size-3.5" />
            记一条
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8 gap-1.5 text-xs"
            data-testid="memory-new-file-btn"
            onClick={() =>
              setDialogState({
                open: true,
                mode: 'file',
                entry: null,
                proposal: null,
              })
            }
          >
            <FilePlus2 className="size-3.5" />
            添加记忆文件
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8 gap-1.5 text-xs"
            disabled={maintenanceBusy}
            onClick={() => void handleRunMaintenance()}
          >
            {maintenanceBusy ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <Wrench className="size-3.5" />
            )}
            {maintenanceBusy ? '整理中…' : '立即整理'}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-8 px-2"
            aria-label="刷新记忆"
            disabled={loading}
            onClick={reload}
          >
            <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />
          </Button>
        </div>
      </div>

      {/* Maintenance & archive update notices */}
      {data.maintenance && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-3.5 py-2 text-xs text-muted-foreground"
        >
          <span>
            上次自动整理（
            {compactTime(
              toEpochMs(data.maintenance.finishedAt ?? data.maintenance.startedAt),
              now,
            ) || '近期'}
            ）：{data.maintenance.summary || '已完成'}
            {data.maintenance.status === 'rolled_back' ? '（已回滚）' : ''}
          </span>
          {data.maintenance.status === 'completed' && data.maintenance.runId && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 gap-1 px-2 text-xs"
              disabled={maintenanceBusy}
              onClick={() => void handleRollbackMaintenance(data.maintenance!.runId!)}
            >
              <RotateCcw className="size-3" />
              一键回滚
            </Button>
          )}
        </div>
      )}

      {data.updates && (data.updates.pending || data.updates.failed || data.updates.recent?.length) ? (
        <div className="space-y-1.5 rounded-md border border-border bg-muted/20 px-3.5 py-2 text-xs">
          {Boolean(data.updates.pending) && (
            <p role="status" className="text-muted-foreground">
              {data.updates.pending} 个归档会话等待更新记忆
              {data.updates.retrying ? `，其中 ${data.updates.retrying} 个正在等待重试` : ''}。
            </p>
          )}
          {Boolean(data.updates.failed) && (
            <p role="status" className="text-destructive">
              {data.updates.failed} 个归档处理失败，未标记总结成功。
            </p>
          )}
          {data.updates.recent && data.updates.recent.length > 0 && (
            <details className="text-muted-foreground">
              <summary className="cursor-pointer">最近归档处理</summary>
              <ul className="mt-1 list-disc space-y-0.5 pl-4">
                {data.updates.recent.map((job) => (
                  <li key={`${job.sessionId}-${job.status}`}>
                    {UPDATE_JOB_STATUS_LABELS[job.status] ?? job.status} · {job.sessionId}
                    {job.lastError === 'retry_pending' ? ' · 等待重试' : ''}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      ) : null}

      {/* Search & filter controls */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[200px] flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            placeholder="搜索标题、文件名、分支或正文…"
            aria-label="搜索项目记忆"
            className="h-8 pl-8 text-xs"
          />
        </div>

        <div className="flex flex-wrap items-center gap-1" role="group" aria-label="按记忆状态筛选">
          {STATE_FILTER_OPTIONS.map((option) => {
            const active = stateFilter === option.id;
            const count = stateCounts[option.id];
            return (
              <button
                key={option.id}
                type="button"
                aria-pressed={active}
                onClick={() => setStateFilter(option.id)}
                className={cn(
                  'rounded-md border px-2.5 py-1 text-xs transition-colors',
                  active
                    ? 'border-primary/40 bg-primary/10 font-medium text-foreground'
                    : 'border-border bg-background text-muted-foreground hover:text-foreground',
                )}
              >
                {option.label}
                <span className="ml-1 text-[10px] opacity-75">{count}</span>
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-1" role="group" aria-label="按记忆分类筛选">
          {KIND_FILTER_OPTIONS.map((option) => {
            const active = kindFilter === option.id;
            return (
              <button
                key={option.id}
                type="button"
                aria-pressed={active}
                onClick={() => setKindFilter(option.id)}
                className={cn(
                  'rounded-md border px-2 py-1 text-xs transition-colors',
                  active
                    ? 'border-primary/40 bg-primary/10 font-medium text-foreground'
                    : 'border-border bg-background text-muted-foreground hover:text-foreground',
                )}
              >
                {option.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Error banner */}
      {data.error && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3.5 py-2 text-xs text-destructive"
        >
          <span className="flex items-center gap-1.5">
            <AlertTriangle className="size-3.5 shrink-0" />
            {data.entries.length > 0 ? `显示上次读取的记忆；${data.error}` : data.error}
          </span>
          <Button type="button" variant="outline" size="sm" className="h-7 text-xs" onClick={reload}>
            重试
          </Button>
        </div>
      )}

      {/* Session proposals waiting for confirmation */}
      {filteredProposals.length > 0 && (
        <section className="space-y-2.5" aria-label="会话提交的记录">
          <div className="space-y-0.5">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-foreground">
              会话提交，等你确认（{filteredProposals.length}）
            </h3>
            <p className="text-xs text-muted-foreground">
              Agent 在会话里通过 memory_note 提交的记录，整理并确认后才保存到项目记忆；30 天不处理自动丢弃。
            </p>
          </div>
          <div className="space-y-2">
            {filteredProposals.map((proposal) => {
              const { session } = memorySource(proposal.source ?? '');
              const machine = session ? machineNameOf(machines, session.nodeId) : '';
              const agentLabel =
                proposal.provider && PROVIDER_NAMES[proposal.provider]
                  ? `${PROVIDER_NAMES[proposal.provider]} 会话`
                  : '会话';
              const fromText = session
                ? `来自 ${machine ? `${machine} 上的 ` : ''}${agentLabel}「${sessionTitleOf(session)}」`
                : '来自会话';
              const proposalBusy = busyId === `proposal:${proposal.id}`;

              return (
                <article
                  key={proposal.id}
                  data-testid={`memory-proposal-${proposal.id}`}
                  className="space-y-2 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3.5 text-xs"
                >
                  <p className="whitespace-pre-wrap text-sm text-foreground">{proposal.text}</p>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[11px] text-muted-foreground">
                      {fromText} · {compactTime(toEpochMs(proposal.createdAt), now) || '刚刚'}
                    </span>
                    <div className="flex items-center gap-1.5">
                      <Button
                        type="button"
                        size="sm"
                        className="h-7 px-2.5 text-xs"
                        disabled={proposalBusy}
                        onClick={() =>
                          setDialogState({
                            open: true,
                            mode: 'note',
                            entry: null,
                            proposal,
                          })
                        }
                      >
                        整理并保存…
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-7 px-2.5 text-xs"
                        disabled={proposalBusy}
                        onClick={() => void handleDismissProposal(proposal)}
                      >
                        丢弃
                      </Button>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      )}

      {/* Main memory sections */}
      {loading && data.entries.length === 0 ? (
        <div className="flex items-center gap-2 rounded-lg border border-border bg-card px-4 py-8 text-xs text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          正在读取项目记忆…
        </div>
      ) : data.entries.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border bg-card/50 px-4 py-8 text-center text-xs text-muted-foreground">
          还没有记忆。点「记一条」直接描述想记住的内容，确认后保存；项目会话归档后也会自动整理记忆。
        </div>
      ) : filteredEntries.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border bg-card/50 px-4 py-8 text-center text-xs text-muted-foreground">
          当前筛选条件下没有匹配的记忆。
        </div>
      ) : (
        <div className="space-y-5">
          {sections.candidates.length > 0 && (
            <section className="space-y-2">
              <h3 className="text-xs font-semibold text-foreground">
                候选，等你采纳（{sections.candidates.length}）
              </h3>
              <div className="space-y-2">{sections.candidates.map(renderEntryCard)}</div>
            </section>
          )}

          {sections.adopted.map(({ kind, entries }) => (
            <section key={kind} className="space-y-2">
              <h3 className="text-xs font-semibold text-foreground">
                {MEMORY_KIND_LABELS[kind]}（{entries.length}）
              </h3>
              <div className="space-y-2">{entries.map(renderEntryCard)}</div>
            </section>
          ))}

          {sections.archived.length > 0 && (
            <section className="space-y-2">
              <button
                type="button"
                className="text-xs font-medium text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                onClick={() => setShowArchived((prev) => !prev)}
              >
                {archivedVisible ? '收起' : '展开'}已归档的（{sections.archived.length}）
              </button>
              {archivedVisible && (
                <div className="space-y-2">{sections.archived.map(renderEntryCard)}</div>
              )}
            </section>
          )}

          {sections.invalidated.length > 0 && (
            <section className="space-y-2">
              <button
                type="button"
                className="text-xs font-medium text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                onClick={() => setShowInvalidated((prev) => !prev)}
              >
                {invalidatedVisible ? '收起' : '展开'}已失效的（{sections.invalidated.length}）
              </button>
              {invalidatedVisible && (
                <div className="space-y-2">{sections.invalidated.map(renderEntryCard)}</div>
              )}
            </section>
          )}
        </div>
      )}

      {/* Pagination */}
      {data.nextCursor !== null && (
        <div className="flex flex-col items-center gap-1 pt-1">
          {(normalizedQuery || stateFilter !== 'all' || kindFilter !== 'all') && (
            <p className="text-xs text-muted-foreground">筛选只看已读取的 {data.entries.length} 条，继续加载会找到更多。</p>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={loadingMore}
            onClick={() => void handleLoadMore()}
          >
            {loadingMore && <Loader2 className="mr-1.5 size-3.5 animate-spin" />}
            {loadingMore ? '加载中…' : `加载更多（已显示 ${data.entries.length} / ${data.total}）`}
          </Button>
        </div>
      )}

      {historyEntry && (
        <MemoryHistoryDialog
          projectId={project.id}
          entry={historyEntry}
          portalApi={portalApi}
          onClose={() => setHistoryEntry(null)}
        />
      )}

      {/* Memory note / file dialog */}
      <MemoryNoteDialog
        open={dialogState.open}
        onOpenChange={(open) => setDialogState((prev) => ({ ...prev, open }))}
        projectId={project.id}
        portalApi={portalApi}
        mode={dialogState.mode}
        entry={dialogState.entry}
        proposal={dialogState.proposal}
        onSaved={reload}
        onNotify={onNotify}
      />
    </div>
  );
}

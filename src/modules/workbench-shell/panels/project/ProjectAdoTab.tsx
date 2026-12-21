import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import {
  AlertTriangle,
  ExternalLink,
  GitPullRequest,
  ListTodo,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  Trash2,
} from 'lucide-react';

import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import {
  adoRows,
  adoScopes,
  adoTaskName,
  homeDirectories,
  homeRepoPath,
  isTaskPath,
  readAdoTarget,
  taskBranch,
  taskHome,
  workDirectories,
} from '@/modules/workbench-shell/model';
import type { AdoQueryRelation, AdoWorkItemLike } from '@/modules/workbench-shell/model';
import {
  errorMessage,
  formatClockTime,
  machineNameOf,
} from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import type { NotifyFn } from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import type {
  WorkbenchMachineSummary,
  WorkbenchProject,
  WorkbenchProjectTab,
} from '@/modules/workbench-shell/store';
import { Badge, Button, Dialog, DialogContent, DialogTitle, Input } from '@/shared/ui';
import { cn } from '@/shared/utils';

type AdoSessionRef = {
  nodeId: string;
  sessionId: string;
  path?: string;
  directory?: string;
  branch?: string;
  provider?: string;
  model?: string;
  effort?: string;
};

type AdoDirectoryRef = {
  nodeId: string;
  path: string;
};

type AdoTriageInfo = {
  verdict?: string;
  confidence?: string;
  reason?: string;
  directory?: AdoDirectoryRef | null;
  alternatives?: AdoDirectoryRef[];
  worktree?: boolean;
  goal?: string;
  acceptance?: string[];
  question?: string;
  project?: { id?: string; name?: string; tag?: string } | null;
  duplicateOf?: string | number | null;
};

type AdoDiagnosisInfo = {
  verdict?: string;
  confidence?: string;
  summary?: string;
  rootCause?: string;
  plan?: string[];
  risk?: string;
  question?: string;
  text?: string;
  latest?: string;
};

type AdoCrossCheckInfo = {
  provider?: string;
  model?: string;
  effort?: string;
  nodeId?: string;
  sessionId?: string;
  result?: {
    verdict?: string;
    confidence?: string;
    summary?: string;
    rootCause?: string;
    plan?: string[];
    text?: string;
    agrees?: boolean;
    error?: string;
  } | null;
};

export type AdoPullRequestInfo = {
  url: string;
  title?: string;
  number?: number | string;
  repository?: string;
  source?: string;
  isDraft?: boolean;
  status?: {
    state?: string;
    isDraft?: boolean;
    hasConflicts?: boolean;
    ciFailed?: number;
    checkedAt?: string;
  } | null;
  drives?: Array<{ status?: string; progress?: { summary?: string } | null }> | null;
  autoDrive?: { state?: string; detail?: string } | null;
  sessions?: Array<{ nodeId?: string; sessionId?: string; role?: string }> | null;
};

export type AdoIntakeItem = {
  id: number | string;
  url: string;
  title: string;
  type?: string;
  state?: string;
  createdBy?: string;
  areaPath?: string;
  status: string;
  receivedBy?: string;
  sourceLinkId?: string;
  triage?: AdoTriageInfo | null;
  diagnosis?: AdoDiagnosisInfo | null;
  diagnosisSession?: AdoSessionRef | null;
  diagnosisPlace?: AdoDirectoryRef | null;
  crossCheck?: AdoCrossCheckInfo | null;
  session?: AdoSessionRef | null;
  directory?: AdoDirectoryRef | null;
  pullRequests?: AdoPullRequestInfo[] | null;
  note?: string;
  error?: string;
  updatedAt?: string;
};

export type AdoLinkEntry = {
  id: string;
  name: string;
  url: string;
  auto?: boolean | { polledAt?: string; error?: string } | null;
};

type AdoQueryColumn = {
  referenceName: string;
  name: string;
};

type AdoQueryItem = AdoWorkItemLike & {
  url: string;
  title?: string;
  type?: string;
  state?: string;
  assignedTo?: string;
  values?: Record<string, string>;
};

type AdoRunResult = {
  title?: string;
  queryType?: string;
  fetchedAt?: string;
  truncated?: boolean;
  missingIds?: Array<string | number>;
  columns?: AdoQueryColumn[];
  items: AdoQueryItem[];
  relations?: Array<AdoQueryRelation & { rel?: string }>;
};

type AdoIntakeSettings = {
  autoDiagnose: boolean;
  maxDiagnoses: number;
  provider: string;
  model?: string;
  effort?: string;
  permission?: string;
  autoExecute?: boolean;
  crossCheck?: { provider?: string; model?: string; effort?: string } | null;
};

type StatusFilter = 'all' | 'pending' | 'started' | 'decided';

type DecisionActionKind = 'ask' | 'forward' | 'duplicate' | 'reject' | 'ignore' | 'done';

export type ProjectAdoTabProps = {
  project: WorkbenchProject;
  projects?: readonly WorkbenchProject[];
  machines: readonly WorkbenchMachineSummary[];
  portalApi: PortalApiClient;
  onOpenSession: (nodeId: string, sessionId: string) => void;
  onSelectTab?: (tab: WorkbenchProjectTab) => void;
  onNotify?: NotifyFn;
  onCountChange?: (count: number) => void;
};

const INTAKE_STATUS_LABELS: Readonly<Record<string, string>> = Object.freeze({
  triage: '等待分诊',
  triaging: '分诊中',
  proposed: '待你决定',
  triage_failed: '分诊失败',
  asked: '已追问',
  diagnose_queued: '排队诊断',
  diagnosing: '诊断中',
  cross_checking: '交叉验证中',
  diagnosed: '已诊断',
  diagnose_failed: '诊断失败',
  starting: '开工中',
  started: '进行中',
  done: '已完成',
  rejected: '已退回',
  forwarded: '已转派',
  duplicate: '已标为重复',
  ignored: '已忽略',
  gone: '已关闭或移出',
});

const VERDICT_LABELS: Readonly<Record<string, string>> = Object.freeze({
  actionable: '可开工',
  needs_info: '信息不足',
  other_project: '像是别的项目',
  not_ours: '不属于这里',
  duplicate: '重复',
});

const DIAGNOSIS_LABELS: Readonly<Record<string, string>> = Object.freeze({
  fix: '可以修',
  not_ours: '不属于这里',
  needs_info: '信息不足',
  duplicate: '重复',
  no_action: '无需处理',
});

const CONFIDENCE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  high: '高',
  medium: '中',
  low: '低',
});

const AGENT_LABELS: Readonly<Record<string, string>> = Object.freeze({
  claude: 'Claude',
  codex: 'Codex',
  antigravity: 'Google Antigravity',
});

const PENDING_STATUSES = new Set([
  'triage',
  'triaging',
  'proposed',
  'triage_failed',
  'asked',
  'diagnose_queued',
  'diagnosing',
  'cross_checking',
  'diagnosed',
  'diagnose_failed',
  'starting',
]);

const DECIDED_STATUSES = new Set(['done', 'rejected', 'forwarded', 'duplicate', 'ignored', 'gone']);

const DEFAULT_COLUMNS: readonly AdoQueryColumn[] = [
  { referenceName: 'System.Id', name: 'ID' },
  { referenceName: 'System.Title', name: '标题' },
  { referenceName: 'System.WorkItemType', name: '类型' },
  { referenceName: 'System.State', name: '状态' },
  { referenceName: 'System.AssignedTo', name: '负责人' },
];

const STATUS_FILTER_OPTIONS: ReadonlyArray<{ id: StatusFilter; label: string }> = [
  { id: 'all', label: '全部工单' },
  { id: 'pending', label: '待决定 / 诊断中' },
  { id: 'started', label: '进行中' },
  { id: 'decided', label: '已处理' },
];

function statusTone(status: string): string {
  if (status === 'triage_failed' || status === 'diagnose_failed') {
    return 'border-destructive/40 bg-destructive/10 text-destructive';
  }
  if (status === 'proposed' || status === 'diagnosed' || status === 'asked') {
    return 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300';
  }
  if (
    status === 'started' ||
    status === 'diagnosing' ||
    status === 'cross_checking' ||
    status === 'triaging' ||
    status === 'starting'
  ) {
    return 'border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300';
  }
  if (status === 'done') {
    return 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300';
  }
  return 'border-border bg-muted/60 text-muted-foreground';
}

const PR_DRIVE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  watching: '有序推进',
  driving: '攻坚克难中…',
  waiting_approval: '待批复',
  merged: '顺利收官',
  closed: '已关闭',
  stopped: '已暂缓',
  error: '请示汇报',
});

function createdItemPullRequests(item: AdoIntakeItem): AdoPullRequestInfo[] {
  return (item.pullRequests ?? []).filter((pr) => {
    if (!pr?.url) return false;
    if (pr.source === 'linked') return false;
    if (Array.isArray(pr.sessions) && pr.sessions.length > 0 && pr.sessions.every((s) => s.role === 'linked')) {
      return false;
    }
    return true;
  });
}

function prCardLabel(pr: AdoPullRequestInfo): string {
  if (pr.repository && pr.number) {
    return `${pr.repository}#${pr.number}${pr.title ? ` ${pr.title}` : ''}`;
  }
  if (pr.number) {
    return `PR #${pr.number}${pr.title ? ` ${pr.title}` : ''}`;
  }
  return pr.title || pr.url;
}

function prStateInfo(pr: AdoPullRequestInfo): { label: string; className: string } {
  const state = pr.status?.state;
  const isDraft = Boolean(pr.status?.isDraft ?? pr.isDraft);
  if (state === 'merged') {
    return { label: '已合并', className: 'border-violet-500/30 bg-violet-500/10 text-violet-700 dark:text-violet-300' };
  }
  if (state === 'closed') {
    return { label: '已关闭', className: 'border-border bg-muted/60 text-muted-foreground' };
  }
  if (state === 'open' && isDraft) {
    return { label: '草稿', className: 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300' };
  }
  if (state === 'open') {
    return { label: '打开', className: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300' };
  }
  return { label: '待检查状态', className: 'border-border bg-muted/60 text-muted-foreground' };
}

function directorySummary(machines: readonly WorkbenchMachineSummary[], dir: AdoDirectoryRef): string {
  return `${machineNameOf(machines, dir.nodeId)} · ${dir.path}`;
}

function itemMatchesFilter(item: AdoIntakeItem, filter: StatusFilter, needle: string): boolean {
  if (filter === 'pending' && !PENDING_STATUSES.has(item.status)) return false;
  if (filter === 'started' && item.status !== 'started') return false;
  if (filter === 'decided' && !DECIDED_STATUSES.has(item.status)) return false;
  if (!needle) return true;
  const haystack = `${item.id} ${item.title ?? ''} ${item.type ?? ''} ${item.state ?? ''} ${item.areaPath ?? ''} ${item.createdBy ?? ''} ${item.diagnosis?.summary ?? ''} ${item.triage?.reason ?? ''}`.toLowerCase();
  return haystack.includes(needle);
}

export function ProjectAdoTab({
  project,
  projects = [],
  machines,
  portalApi,
  onOpenSession,
  onSelectTab,
  onNotify,
  onCountChange,
}: ProjectAdoTabProps) {
  const [items, setItems] = useState<AdoIntakeItem[]>([]);
  const [settings, setSettings] = useState<AdoIntakeSettings | null>(null);
  const [links, setLinks] = useState<AdoLinkEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [linksError, setLinksError] = useState('');

  // Filters
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [searchText, setSearchText] = useState('');

  // Query execution state
  const [selectedLinkId, setSelectedLinkId] = useState('');
  const [runningLinkId, setRunningLinkId] = useState('');
  const [queryResult, setQueryResult] = useState<AdoRunResult | null>(null);
  const [runError, setRunError] = useState('');
  const [receiving, setReceiving] = useState(false);
  const [busyItemId, setBusyItemId] = useState('');
  const [autoBusyLinkId, setAutoBusyLinkId] = useState('');

  // Add Work Item dialog
  const [addItemOpen, setAddItemOpen] = useState(false);
  const [addItemInput, setAddItemInput] = useState('');
  const [addItemScope, setAddItemScope] = useState('');
  const [addItemError, setAddItemError] = useState('');
  const [addItemBusy, setAddItemBusy] = useState(false);

  // Add/Rename Query dialog
  const [queryDialog, setQueryDialog] = useState<{
    open: boolean;
    editing: AdoLinkEntry | null;
    url: string;
    name: string;
    auto: boolean;
    error: string;
    busy: boolean;
  }>({ open: false, editing: null, url: '', name: '', auto: false, error: '', busy: false });

  // Start Session dialog
  const [startDialog, setStartDialog] = useState<{
    open: boolean;
    item: AdoIntakeItem | null;
    workspace: string;
    provider: string;
    goal: string;
    acceptance: string;
    note: string;
    error: string;
    busy: boolean;
  }>({
    open: false,
    item: null,
    workspace: '',
    provider: 'claude',
    goal: '',
    acceptance: '',
    note: '',
    error: '',
    busy: false,
  });

  // Decision dialog (ask / forward / duplicate / reject / ignore / done)
  const [decisionDialog, setDecisionDialog] = useState<{
    open: boolean;
    kind: DecisionActionKind;
    item: AdoIntakeItem | null;
    text: string;
    targetProjectId: string;
    duplicateOf: string;
    assignTo: string;
    closeState: string;
    error: string;
    busy: boolean;
  }>({
    open: false,
    kind: 'ask',
    item: null,
    text: '',
    targetProjectId: '',
    duplicateOf: '',
    assignTo: 'creator',
    closeState: 'completed',
    error: '',
    busy: false,
  });

  const loadAll = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setError('');
      setLinksError('');
      const [intakeRes, linksRes] = await Promise.allSettled([
        portalApi.ado.intake(project.id, '/items', { method: 'GET', signal }),
        portalApi.ado.listLinks(project.id, signal),
      ]);
      if (signal?.aborted) return;

      if (intakeRes.status === 'fulfilled') {
        const nextItems = Array.isArray(intakeRes.value?.items)
          ? (intakeRes.value.items as AdoIntakeItem[])
          : [];
        setItems(nextItems);
        setSettings((intakeRes.value?.settings as AdoIntakeSettings | null) ?? null);
        const activeCount = nextItems.filter(
          (entry) => PENDING_STATUSES.has(entry.status) || entry.status === 'started',
        ).length;
        onCountChange?.(activeCount);
      } else {
        setError(errorMessage(intakeRes.reason, '读取已接收的工单失败'));
      }

      if (linksRes.status === 'fulfilled') {
        const nextLinks = Array.isArray(linksRes.value?.links)
          ? (linksRes.value.links as AdoLinkEntry[])
          : [];
        setLinks(nextLinks);
      } else {
        setLinksError(errorMessage(linksRes.reason, '读取 ADO Query 列表失败'));
      }
      setLoading(false);
    },
    [onCountChange, portalApi.ado, project.id],
  );

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      await loadAll(controller.signal);
    })();
    return () => controller.abort();
  }, [loadAll]);

  const scopes = useMemo(() => {
    const raw = [...links, ...items].filter((entry) => typeof entry.url === 'string' && entry.url);
    try {
      return adoScopes(raw);
    } catch {
      return [];
    }
  }, [items, links]);

  const otherProjects = useMemo(
    () => projects.filter((entry) => entry.id !== project.id),
    [project.id, projects],
  );

  const normalizedSearch = searchText.trim().toLowerCase();

  const filteredItems = useMemo(
    () => items.filter((item) => itemMatchesFilter(item, statusFilter, normalizedSearch)),
    [items, normalizedSearch, statusFilter],
  );

  const counts = useMemo(() => {
    let pending = 0;
    let started = 0;
    let decided = 0;
    for (const item of items) {
      if (PENDING_STATUSES.has(item.status)) pending += 1;
      else if (item.status === 'started') started += 1;
      else decided += 1;
    }
    return { all: items.length, pending, started, decided };
  }, [items]);

  const receivedById = useMemo(
    () => new Map(items.map((item) => [String(item.id), item])),
    [items],
  );

  const queryRows = useMemo(() => {
    if (!queryResult) return [];
    const rows = adoRows(queryResult);
    if (!normalizedSearch) return rows;
    return rows.filter(({ item }) => {
      const text = `${item.id} ${item.title ?? ''} ${item.type ?? ''} ${item.state ?? ''} ${item.assignedTo ?? ''}`.toLowerCase();
      return text.includes(normalizedSearch);
    });
  }, [normalizedSearch, queryResult]);

  const unreceivedQueryIds = useMemo(() => {
    if (!queryResult) return [];
    return queryResult.items
      .filter((entry) => !receivedById.has(String(entry.id)))
      .map((entry) => Number(entry.id))
      .filter((id) => Number.isFinite(id));
  }, [queryResult, receivedById]);

  const mergeUpdatedItem = useCallback(
    (updated: AdoIntakeItem | null, removedId?: string | number) => {
      setItems((prev) => {
        let next: AdoIntakeItem[];
        if (!updated && removedId !== undefined) {
          next = prev.filter((entry) => String(entry.id) !== String(removedId));
        } else if (updated) {
          const exists = prev.some((entry) => String(entry.id) === String(updated.id));
          next = exists
            ? prev.map((entry) => (String(entry.id) === String(updated.id) ? updated : entry))
            : [updated, ...prev];
        } else {
          return prev;
        }
        const activeCount = next.filter(
          (entry) => PENDING_STATUSES.has(entry.status) || entry.status === 'started',
        ).length;
        onCountChange?.(activeCount);
        return next;
      });
    },
    [onCountChange],
  );

  const handleIntakeRefresh = useCallback(async () => {
    if (refreshing) return;
    setRefreshing(true);
    setError('');
    try {
      const res = await portalApi.ado.intake(project.id, '/refresh', { method: 'POST', body: {} });
      if (Array.isArray(res?.items)) {
        const nextItems = res.items as AdoIntakeItem[];
        setItems(nextItems);
        const activeCount = nextItems.filter(
          (entry) => PENDING_STATUSES.has(entry.status) || entry.status === 'started',
        ).length;
        onCountChange?.(activeCount);
      }
      if (res?.settings) {
        setSettings(res.settings as AdoIntakeSettings);
      }
      onNotify?.('已触发 ADO 工单检查', 'success');
    } catch (err) {
      const msg = errorMessage(err, '检查工单失败');
      setError(msg);
      onNotify?.(msg, 'error');
    } finally {
      setRefreshing(false);
    }
  }, [onCountChange, onNotify, portalApi.ado, project.id, refreshing]);

  const actOnItem = useCallback(
    async (itemId: string | number, action: string, body: Record<string, unknown> = {}) => {
      setBusyItemId(String(itemId));
      try {
        const res = await portalApi.ado.intake(
          project.id,
          `/items/${encodeURIComponent(String(itemId))}/${action}`,
          { method: 'POST', body },
        );
        const updated = (res?.item as AdoIntakeItem | null | undefined) ?? null;
        mergeUpdatedItem(updated, updated ? undefined : itemId);
        return updated;
      } catch (err) {
        const msg = errorMessage(err, '执行工单操作失败');
        onNotify?.(msg, 'error');
        throw err;
      } finally {
        setBusyItemId('');
      }
    },
    [mergeUpdatedItem, onNotify, portalApi.ado, project.id],
  );

  const handleAddItemSubmit = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      if (addItemBusy) return;
      setAddItemError('');
      let target;
      try {
        target = readAdoTarget(addItemInput, addItemScope);
        if (target.kind !== 'item') {
          throw new Error('请使用 Work Item 链接或编号；Query 请用「添加 Query」');
        }
      } catch (err) {
        setAddItemError(errorMessage(err, 'Work Item 链接无效'));
        return;
      }
      setAddItemBusy(true);
      try {
        const res = await portalApi.ado.intake(project.id, '/items', {
          method: 'POST',
          body: { url: target.url },
        });
        if (res?.item) {
          mergeUpdatedItem(res.item as AdoIntakeItem);
        }
        setAddItemOpen(false);
        setAddItemInput('');
        onNotify?.(`已添加 Work Item #${target.id}`, 'success');
      } catch (err) {
        setAddItemError(errorMessage(err, '添加 Work Item 失败'));
      } finally {
        setAddItemBusy(false);
      }
    },
    [addItemBusy, addItemInput, addItemScope, mergeUpdatedItem, onNotify, portalApi.ado, project.id],
  );

  const handleRunQuery = useCallback(
    async (link: AdoLinkEntry) => {
      if (runningLinkId) return;
      setSelectedLinkId(link.id);
      setRunningLinkId(link.id);
      setRunError('');
      try {
        const res = await portalApi.ado.runLink(project.id, link.id, {});
        setQueryResult({
          title: typeof res.title === 'string' ? res.title : link.name,
          queryType: typeof res.queryType === 'string' ? res.queryType : 'flat',
          fetchedAt: typeof res.fetchedAt === 'string' ? res.fetchedAt : undefined,
          truncated: Boolean(res.truncated),
          missingIds: Array.isArray(res.missingIds) ? (res.missingIds as Array<string | number>) : [],
          columns: Array.isArray(res.columns) ? (res.columns as AdoQueryColumn[]) : undefined,
          items: Array.isArray(res.items) ? (res.items as AdoQueryItem[]) : [],
          relations: Array.isArray(res.relations)
            ? (res.relations as Array<AdoQueryRelation & { rel?: string }>)
            : undefined,
        });
      } catch (err) {
        const msg = errorMessage(err, '执行 Query 失败');
        setRunError(msg);
        onNotify?.(msg, 'error');
      } finally {
        setRunningLinkId('');
      }
    },
    [onNotify, portalApi.ado, project.id, runningLinkId],
  );

  const handleReceiveFromQuery = useCallback(
    async (ids: number[]) => {
      if (!selectedLinkId || !ids.length || receiving) return;
      setReceiving(true);
      try {
        const res = await portalApi.ado.intake(project.id, '/receive', {
          method: 'POST',
          body: { linkId: selectedLinkId, ids },
        });
        const receivedItems = Array.isArray(res?.items) ? (res.items as AdoIntakeItem[]) : [];
        for (const entry of receivedItems) {
          mergeUpdatedItem(entry);
        }
        onNotify?.(`已接收 ${receivedItems.length || ids.length} 个工单`, 'success');
      } catch (err) {
        onNotify?.(errorMessage(err, '接收工单失败'), 'error');
      } finally {
        setReceiving(false);
      }
    },
    [mergeUpdatedItem, onNotify, portalApi.ado, project.id, receiving, selectedLinkId],
  );

  const handleToggleAutoQuery = useCallback(
    async (link: AdoLinkEntry) => {
      if (autoBusyLinkId) return;
      setAutoBusyLinkId(link.id);
      try {
        const res = await portalApi.ado.updateLink(project.id, link.id, { auto: !link.auto });
        const saved = (res?.link as AdoLinkEntry | undefined) ?? { ...link, auto: !link.auto };
        setLinks((prev) => prev.map((entry) => (entry.id === saved.id ? saved : entry)));
        onNotify?.(saved.auto ? `已开启「${saved.name}」自动接收` : `已关闭「${saved.name}」自动接收`, 'success');
      } catch (err) {
        onNotify?.(errorMessage(err, '更新 Query 失败'), 'error');
      } finally {
        setAutoBusyLinkId('');
      }
    },
    [autoBusyLinkId, onNotify, portalApi.ado, project.id],
  );

  const handleDeleteQuery = useCallback(
    async (link: AdoLinkEntry) => {
      try {
        await portalApi.ado.deleteLink(project.id, link.id);
        setLinks((prev) => prev.filter((entry) => entry.id !== link.id));
        if (selectedLinkId === link.id) {
          setSelectedLinkId('');
          setQueryResult(null);
        }
        onNotify?.(`已移除 Query「${link.name}」`, 'success');
      } catch (err) {
        onNotify?.(errorMessage(err, '移除 Query 失败'), 'error');
      }
    },
    [onNotify, portalApi.ado, project.id, selectedLinkId],
  );

  const handleQueryDialogSubmit = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      if (queryDialog.busy) return;
      let payload: Record<string, unknown>;
      try {
        if (queryDialog.editing) {
          const trimmed = queryDialog.name.trim();
          if (!trimmed) throw new Error('请输入 Query 名称');
          payload = { name: trimmed };
        } else {
          const target = readAdoTarget(queryDialog.url);
          if (target.kind !== 'query') {
            throw new Error('请使用 Query 链接；单个工单请用「添加 Work Item」');
          }
          payload = {
            url: target.url,
            ...(queryDialog.name.trim() ? { name: queryDialog.name.trim() } : {}),
            ...(queryDialog.auto ? { auto: true } : {}),
          };
        }
      } catch (err) {
        setQueryDialog((prev) => ({ ...prev, error: errorMessage(err, '参数无效') }));
        return;
      }

      setQueryDialog((prev) => ({ ...prev, busy: true, error: '' }));
      try {
        const res = queryDialog.editing
          ? await portalApi.ado.updateLink(project.id, queryDialog.editing.id, payload)
          : await portalApi.ado.createLink(project.id, payload);
        const saved = res?.link as AdoLinkEntry | undefined;
        if (saved) {
          setLinks((prev) => [
            ...prev.filter((entry) => entry.id !== saved.id),
            saved,
          ]);
        }
        const isNew = !queryDialog.editing;
        setQueryDialog({
          open: false,
          editing: null,
          url: '',
          name: '',
          auto: false,
          error: '',
          busy: false,
        });
        onNotify?.(isNew ? '已添加 Query' : '已更新 Query 名称', 'success');
        if (isNew && saved) {
          void handleRunQuery(saved);
        }
      } catch (err) {
        setQueryDialog((prev) => ({
          ...prev,
          busy: false,
          error: errorMessage(err, '保存 Query 失败'),
        }));
      }
    },
    [handleRunQuery, onNotify, portalApi.ado, project.id, queryDialog],
  );

  const workspaceChoicesForItem = useCallback(
    (item: AdoIntakeItem): Array<{ value: string; label: string }> => {
      const choices: Array<{ value: string; label: string }> = [];
      const diagSession = item.diagnosisSession;
      if (diagSession && diagSession.path) {
        choices.push({
          value: `diagnosis\n${diagSession.nodeId}\n${diagSession.path}`,
          label: `${machineNameOf(machines, diagSession.nodeId)} · ${diagSession.path}（${
            isTaskPath(diagSession.path) ? '诊断任务目录' : '诊断 worktree'
          }）`,
        });
      }
      const homes = project.repos?.length ? [...homeDirectories(project).values()] : [];
      const task = adoTaskName(item.id);
      const branch = taskBranch(project, task);
      for (const home of homes) {
        const taskDir = homeRepoPath(homeRepoPath(home.path, 'tasks'), task);
        choices.push({
          value: `task\n${home.nodeId}\n${home.path}`,
          label: `${machineNameOf(machines, home.nodeId)} · ${taskDir}（任务目录 · ${branch}）`,
        });
      }
      const dirs = workDirectories(project).filter((entry) => !taskHome(project, entry));
      for (const dir of dirs) {
        choices.push({
          value: `worktree\n${dir.nodeId}\n${dir.path}`,
          label: `${machineNameOf(machines, dir.nodeId)} · ${dir.path}（新建 worktree · ${branch}）`,
        });
        choices.push({
          value: `here\n${dir.nodeId}\n${dir.path}`,
          label: `${machineNameOf(machines, dir.nodeId)} · ${dir.path}（直接在目录里）`,
        });
      }
      return choices;
    },
    [machines, project],
  );

  const openStartDialog = useCallback(
    (item: AdoIntakeItem) => {
      const choices = workspaceChoicesForItem(item);
      if (choices.length === 0) {
        onNotify?.('项目还没有配置目录或主目录，请先在项目设置中添加', 'error');
        return;
      }
      setStartDialog({
        open: true,
        item,
        workspace: choices[0].value,
        provider: settings?.provider || 'claude',
        goal: item.triage?.goal ?? '',
        acceptance: (item.triage?.acceptance ?? []).join('\n'),
        note: '',
        error: '',
        busy: false,
      });
    },
    [onNotify, settings?.provider, workspaceChoicesForItem],
  );

  const handleStartSubmit = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      if (!startDialog.item || startDialog.busy) return;
      const [mode, nodeId, path] = startDialog.workspace.split('\n');
      if (!nodeId || !path) {
        setStartDialog((prev) => ({ ...prev, error: '请选择工作区' }));
        return;
      }
      const criteria = startDialog.acceptance
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
      if (criteria.length > 5) {
        setStartDialog((prev) => ({ ...prev, error: '验收标准最多 5 条' }));
        return;
      }
      setStartDialog((prev) => ({ ...prev, busy: true, error: '' }));
      try {
        const body: Record<string, unknown> = {
          nodeId,
          path,
          provider: startDialog.provider,
          ...(mode === 'task' ? { task: true } : { worktree: mode === 'worktree' }),
          ...(startDialog.goal.trim() ? { goal: startDialog.goal.trim() } : {}),
          ...(criteria.length ? { acceptance: criteria } : {}),
          ...(startDialog.note.trim() ? { note: startDialog.note.trim() } : {}),
        };
        const updated = await actOnItem(startDialog.item.id, 'start', body);
        setStartDialog((prev) => ({ ...prev, open: false, busy: false }));
        onNotify?.(`已为 #${startDialog.item.id} 启动会话`, 'success');
        if (updated?.session?.nodeId && updated?.session?.sessionId) {
          onOpenSession(updated.session.nodeId, updated.session.sessionId);
        }
      } catch (err) {
        setStartDialog((prev) => ({
          ...prev,
          busy: false,
          error: errorMessage(err, '启动会话失败'),
        }));
      }
    },
    [actOnItem, onNotify, onOpenSession, startDialog],
  );

  const openDecision = useCallback(
    (kind: DecisionActionKind, item: AdoIntakeItem) => {
      const defaultText =
        kind === 'ask'
          ? item.triage?.question ?? item.diagnosis?.question ?? ''
          : kind === 'reject'
            ? item.diagnosis?.summary ?? item.triage?.reason ?? ''
            : kind === 'ignore'
              ? item.diagnosis?.summary ?? ''
              : '';
      setDecisionDialog({
        open: true,
        kind,
        item,
        text: defaultText,
        targetProjectId: item.triage?.project?.id ?? otherProjects[0]?.id ?? '',
        duplicateOf: item.triage?.duplicateOf ? String(item.triage.duplicateOf) : '',
        assignTo: 'creator',
        closeState: 'completed',
        error: '',
        busy: false,
      });
    },
    [otherProjects],
  );

  const handleDecisionSubmit = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      const { item, kind, busy } = decisionDialog;
      if (!item || busy) return;
      const body: Record<string, unknown> = {};
      if (kind === 'ask') {
        if (!decisionDialog.text.trim()) {
          setDecisionDialog((prev) => ({ ...prev, error: '请输入要追问的问题' }));
          return;
        }
        body.text = decisionDialog.text.trim();
      } else if (kind === 'forward') {
        if (!decisionDialog.targetProjectId) {
          setDecisionDialog((prev) => ({ ...prev, error: '请选择转派目标项目' }));
          return;
        }
        body.projectId = decisionDialog.targetProjectId;
        if (decisionDialog.text.trim()) body.text = decisionDialog.text.trim();
      } else if (kind === 'duplicate') {
        if (!decisionDialog.duplicateOf.trim()) {
          setDecisionDialog((prev) => ({ ...prev, error: '请输入重复的工单编号' }));
          return;
        }
        body.of = decisionDialog.duplicateOf.trim();
        if (decisionDialog.text.trim()) body.text = decisionDialog.text.trim();
      } else if (kind === 'reject') {
        body.text = decisionDialog.text.trim();
        body.assignTo = decisionDialog.assignTo || 'creator';
        if (decisionDialog.closeState) body.close = decisionDialog.closeState;
      } else if (kind === 'ignore') {
        if (decisionDialog.text.trim()) body.text = decisionDialog.text.trim();
        if (decisionDialog.closeState) body.close = decisionDialog.closeState;
      } else if (kind === 'done') {
        if (decisionDialog.text.trim()) body.text = decisionDialog.text.trim();
      }

      setDecisionDialog((prev) => ({ ...prev, busy: true, error: '' }));
      try {
        await actOnItem(item.id, kind, body);
        setDecisionDialog((prev) => ({ ...prev, open: false, busy: false }));
        onNotify?.(`已更新工单 #${item.id}`, 'success');
      } catch (err) {
        setDecisionDialog((prev) => ({
          ...prev,
          busy: false,
          error: errorMessage(err, '操作失败'),
        }));
      }
    },
    [actOnItem, decisionDialog, onNotify],
  );

  const startChoices = useMemo(
    () => (startDialog.item ? workspaceChoicesForItem(startDialog.item) : []),
    [startDialog.item, workspaceChoicesForItem],
  );

  const activeColumns = queryResult?.columns?.length ? queryResult.columns : DEFAULT_COLUMNS;

  return (
    <div className="space-y-6">
      {/* Received Work Items Section */}
      <section className="space-y-3" aria-label="已接收的工单">
        <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-border bg-card p-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold text-foreground">已接收的工单</h2>
              {settings && (
                <span className="text-xs text-muted-foreground">
                  诊断：{settings.autoDiagnose ? '自动' : '手动'} · 最多 {settings.maxDiagnoses} 并发 ·{' '}
                  {AGENT_LABELS[settings.provider] ?? settings.provider}
                  {settings.model ? ` (${settings.model})` : ''}
                  {settings.autoExecute
                    ? settings.crossCheck
                      ? ` · 置信度高且 ${AGENT_LABELS[settings.crossCheck.provider ?? ''] ?? settings.crossCheck.provider ?? 'Agent'} 交叉验证也是高时自动执行`
                      : ' · 置信度高时自动执行'
                    : ''}
                </span>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              开启自动接收的 Query 会定时拉取工单；接收后自动分诊并可启动诊断或执行会话。
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {onSelectTab && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-8 gap-1.5 text-xs"
                onClick={() => onSelectTab('settings')}
              >
                <Settings2 className="size-3.5" />
                诊断设置
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 gap-1.5 text-xs"
              disabled={refreshing}
              onClick={() => void handleIntakeRefresh()}
            >
              {refreshing ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
              {refreshing ? '检查中…' : '立即检查'}
            </Button>
            <Button
              type="button"
              size="sm"
              className="h-8 gap-1.5 text-xs"
              onClick={() => {
                setAddItemScope(scopes.length === 1 ? scopes[0].url : '');
                setAddItemError('');
                setAddItemOpen(true);
              }}
            >
              <Plus className="size-3.5" />
              添加 Work Item
            </Button>
          </div>
        </div>

        {/* Filter bar */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="工单状态筛选">
            {STATUS_FILTER_OPTIONS.map((option) => {
              const active = statusFilter === option.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setStatusFilter(option.id)}
                  className={cn(
                    'inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors',
                    active
                      ? 'border-primary bg-primary/10 text-primary'
                      : 'border-border bg-background text-muted-foreground hover:bg-muted/60 hover:text-foreground',
                  )}
                >
                  <span>{option.label}</span>
                  <span className="font-mono text-[11px] opacity-80">{counts[option.id]}</span>
                </button>
              );
            })}
          </div>
          <div className="relative w-full sm:w-60">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              type="search"
              aria-label="筛选 Work Items"
              value={searchText}
              onChange={(event) => setSearchText(event.target.value)}
              placeholder="按编号、标题、状态或区域筛选…"
              className="h-8 pl-8 text-xs"
            />
          </div>
        </div>

        {error && (
          <div className="flex items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            <AlertTriangle className="size-4 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {loading && items.length === 0 ? (
          <div className="flex items-center justify-center gap-2 py-10 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            正在读取 Azure DevOps Work Items…
          </div>
        ) : filteredItems.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border bg-muted/20 px-6 py-8 text-center">
            <ListTodo className="mx-auto size-6 text-muted-foreground/60" />
            <p className="mt-2 text-sm font-medium text-foreground">
              {items.length === 0 ? '还没有接收的 Work Items' : '当前筛选条件下没有匹配的工单'}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              {items.length === 0
                ? '点击右上角添加 Work Item，或在下方关联并执行 ADO Query。'
                : '尝试切换状态筛选或清空搜索关键词。'}
            </p>
          </div>
        ) : (
          <div className="space-y-2.5">
            {filteredItems.map((item) => {
              const busy = busyItemId === String(item.id);
              const isDecided = DECIDED_STATUSES.has(item.status);
              const diag = item.diagnosis;
              const triage = item.triage;
              const cross = item.crossCheck;
              const activeSession = item.session ?? item.diagnosisSession;
              const itemPrs = createdItemPullRequests(item);
              const crossOutcome = !cross?.result?.agrees
                ? '结论不同，由你决定'
                : cross.result.confidence === 'high' && (!diag?.confidence || diag.confidence === 'high')
                  ? '结论一致'
                  : '结论一致但置信度非高，由你决定';

              return (
                <article
                  key={String(item.id)}
                  className={cn(
                    'space-y-2.5 rounded-lg border border-border bg-card p-3.5 transition-colors',
                    isDecided && 'opacity-80',
                  )}
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge
                          variant="outline"
                          className={cn('px-1.5 py-0 text-[11px]', statusTone(item.status))}
                        >
                          {INTAKE_STATUS_LABELS[item.status] ?? item.status}
                        </Badge>
                        <a
                          href={item.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-sm font-medium text-foreground hover:text-primary hover:underline"
                        >
                          <span>
                            #{item.id} {item.title}
                          </span>
                          <ExternalLink className="size-3 shrink-0 opacity-70" />
                        </a>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {[
                          item.type,
                          item.state,
                          item.createdBy ? `创建者 ${item.createdBy}` : '',
                          item.areaPath,
                          item.updatedAt ? `更新于 ${formatClockTime(item.updatedAt)}` : '',
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </p>
                    </div>
                  </div>

                  {/* Diagnosis report */}
                  {diag && (diag.verdict || diag.summary || diag.rootCause) && (
                    <div className="space-y-1 rounded-md border border-border/70 bg-muted/30 p-2.5 text-xs">
                      <div className="font-medium text-foreground">
                        诊断：{DIAGNOSIS_LABELS[diag.verdict ?? ''] ?? diag.verdict ?? '结论'}
                        {diag.confidence ? `（置信度${CONFIDENCE_LABELS[diag.confidence] ?? diag.confidence}）` : ''}
                        {diag.summary ? ` · ${diag.summary}` : ''}
                      </div>
                      {diag.rootCause && <p className="text-muted-foreground">根因：{diag.rootCause}</p>}
                      {diag.plan && diag.plan.length > 0 && (
                        <ol className="list-inside list-decimal space-y-0.5 text-muted-foreground">
                          {diag.plan.map((step, idx) => (
                            <li key={`${item.id}-plan-${idx}`}>{step}</li>
                          ))}
                        </ol>
                      )}
                      {diag.risk && <p className="text-muted-foreground">风险：{diag.risk}</p>}
                      {diag.question && <p className="text-muted-foreground">待确认：{diag.question}</p>}
                    </div>
                  )}

                  {/* Cross-check summary */}
                  {cross && (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/70 bg-muted/20 px-2.5 py-2 text-xs">
                      <div className="text-muted-foreground">
                        {item.status === 'cross_checking' ? (
                          <span>
                            正在交叉验证（{AGENT_LABELS[cross.provider ?? ''] ?? cross.provider ?? 'Agent'}）…
                            结论也是可以修且置信度高将自动执行
                          </span>
                        ) : cross.result?.error ? (
                          <span className="text-destructive">交叉验证未完成：{cross.result.error}</span>
                        ) : cross.result ? (
                          <span>
                            交叉验证：{DIAGNOSIS_LABELS[cross.result.verdict ?? ''] ?? cross.result.verdict ?? '未知'}
                            {cross.result.confidence
                              ? `（置信度${CONFIDENCE_LABELS[cross.result.confidence] ?? cross.result.confidence}）`
                              : ''}
                            {' · '}
                            {crossOutcome}
                          </span>
                        ) : null}
                      </div>
                      {cross.nodeId && cross.sessionId && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-6 px-2 text-xs"
                          onClick={() => onOpenSession(cross.nodeId!, cross.sessionId!)}
                        >
                          打开验证会话
                        </Button>
                      )}
                    </div>
                  )}

                  {/* Triage verdict (when no diagnosis report yet) */}
                  {triage && !diag && PENDING_STATUSES.has(item.status) && (
                    <div className="space-y-1 text-xs text-muted-foreground">
                      <p className="text-foreground">
                        <span className="font-medium">
                          {VERDICT_LABELS[triage.verdict ?? ''] ?? triage.verdict ?? '分诊结论'}
                        </span>
                        {triage.confidence
                          ? `（置信度${CONFIDENCE_LABELS[triage.confidence] ?? triage.confidence}）`
                          : ''}
                        {triage.reason ? ` ${triage.reason}` : ''}
                      </p>
                      {triage.directory && (
                        <p>
                          建议工作区：{directorySummary(machines, triage.directory)}
                          {taskHome(project, triage.directory)
                            ? `（任务目录 ${adoTaskName(item.id)}）`
                            : triage.worktree === false
                              ? '（直接在目录里）'
                              : '（新建 worktree）'}
                        </p>
                      )}
                      {triage.goal && <p>目标：{triage.goal}</p>}
                    </div>
                  )}

                  {/* Associated Pull Requests */}
                  {itemPrs.length > 0 && (
                    <div className="space-y-1.5 rounded-md border border-border/70 bg-muted/20 px-2.5 py-2 text-xs">
                      {itemPrs.map((pr) => {
                        const stateBadge = prStateInfo(pr);
                        const isOpen = pr.status?.state === 'open';
                        const drives = pr.drives ?? [];
                        return (
                          <div key={pr.url} className="flex flex-wrap items-center gap-1.5">
                            <GitPullRequest className="size-3.5 shrink-0 text-muted-foreground" />
                            <a
                              href={pr.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 font-medium text-foreground hover:text-primary hover:underline"
                            >
                              <span>{prCardLabel(pr)}</span>
                              <ExternalLink className="size-3 shrink-0 opacity-70" />
                            </a>
                            <Badge variant="outline" className={cn('px-1.5 py-0 text-[11px]', stateBadge.className)}>
                              {stateBadge.label}
                            </Badge>
                            {isOpen && pr.status?.hasConflicts && (
                              <Badge variant="outline" className="border-destructive/40 bg-destructive/10 px-1.5 py-0 text-[11px] text-destructive">
                                有冲突
                              </Badge>
                            )}
                            {isOpen && (pr.status?.ciFailed ?? 0) > 0 && (
                              <Badge variant="outline" className="border-destructive/40 bg-destructive/10 px-1.5 py-0 text-[11px] text-destructive">
                                CI 失败 {pr.status?.ciFailed}
                              </Badge>
                            )}
                            {drives.map((drive, idx) => (
                              <Badge
                                key={`${pr.url}-drive-${idx}`}
                                variant="outline"
                                className="border-sky-500/30 bg-sky-500/10 px-1.5 py-0 text-[11px] text-sky-700 dark:text-sky-300"
                              >
                                {PR_DRIVE_LABELS[drive.status ?? ''] ?? drive.status ?? '推进中'}
                              </Badge>
                            ))}
                            {drives.length === 0 && pr.autoDrive?.state && (
                              <Badge
                                variant="outline"
                                title={pr.autoDrive.detail}
                                className="border-border bg-muted/60 px-1.5 py-0 text-[11px] text-muted-foreground"
                              >
                                自动推进：{pr.autoDrive.state}
                              </Badge>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {item.note && <p className="text-xs text-muted-foreground">备注：{item.note}</p>}
                  {item.error && <p className="text-xs text-destructive">{item.error}</p>}

                  {/* Card Actions */}
                  <div className="flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-2.5">
                    {activeSession && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-7 text-xs"
                        onClick={() => onOpenSession(activeSession.nodeId, activeSession.sessionId)}
                      >
                        打开会话
                      </Button>
                    )}

                    {item.status === 'diagnosed' && item.diagnosisSession && (
                      <Button
                        type="button"
                        size="sm"
                        className="h-7 text-xs"
                        disabled={busy}
                        onClick={() =>
                          void actOnItem(item.id, 'execute', {}).then(() =>
                            onNotify?.(`已在原诊断会话执行 #${item.id}`, 'success'),
                          )
                        }
                      >
                        在原会话执行
                      </Button>
                    )}

                    {!isDecided && item.status !== 'started' && (
                      <>
                        <Button
                          type="button"
                          variant={item.status === 'diagnosed' ? 'outline' : 'default'}
                          size="sm"
                          className="h-7 text-xs"
                          disabled={busy}
                          onClick={() => openStartDialog(item)}
                        >
                          {item.diagnosisSession ? '新会话执行…' : '直接开工…'}
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-7 text-xs"
                          disabled={busy}
                          onClick={() =>
                            void actOnItem(item.id, 'diagnose', {}).then(() =>
                              onNotify?.(`已触发 #${item.id} 诊断`, 'success'),
                            )
                          }
                        >
                          {item.diagnosisSession || item.status === 'diagnose_failed' ? '重新诊断' : '诊断'}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-7 text-xs"
                          disabled={busy}
                          onClick={() => openDecision('ask', item)}
                        >
                          追问
                        </Button>
                        {otherProjects.length > 0 && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="h-7 text-xs"
                            disabled={busy}
                            onClick={() => openDecision('forward', item)}
                          >
                            转派
                          </Button>
                        )}
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-7 text-xs"
                          disabled={busy}
                          onClick={() => openDecision('duplicate', item)}
                        >
                          重复
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-7 text-xs"
                          disabled={busy}
                          onClick={() => openDecision('reject', item)}
                        >
                          退回
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-7 text-xs"
                          disabled={busy}
                          onClick={() => openDecision('ignore', item)}
                        >
                          忽略
                        </Button>
                      </>
                    )}

                    {item.status === 'started' && (
                      <>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-7 text-xs"
                          disabled={busy}
                          onClick={() => openDecision('done', item)}
                        >
                          标记完成
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-7 text-xs"
                          disabled={busy}
                          onClick={() => openDecision('reject', item)}
                        >
                          退回
                        </Button>
                      </>
                    )}

                    {isDecided && (
                      <>
                        {(item.status === 'ignored' || item.status === 'gone') && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-7 text-xs"
                            disabled={busy}
                            onClick={() => void actOnItem(item.id, 'triage', {})}
                          >
                            重新分诊
                          </Button>
                        )}
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-7 text-xs text-muted-foreground hover:text-destructive"
                          disabled={busy}
                          onClick={() => void actOnItem(item.id, 'remove', {})}
                        >
                          移除记录
                        </Button>
                      </>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      {/* Saved ADO Queries Section */}
      <section className="space-y-3" aria-label="ADO Query">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-foreground">已保存的 ADO Query</h2>
            <p className="text-xs text-muted-foreground">
              通过主节点的 Azure 登录执行 Query，开启自动接收后每 5 分钟自动拉取未关闭工单。
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8 gap-1.5 text-xs"
            onClick={() =>
              setQueryDialog({
                open: true,
                editing: null,
                url: '',
                name: '',
                auto: false,
                error: '',
                busy: false,
              })
            }
          >
            <Plus className="size-3.5" />
            添加 Query
          </Button>
        </div>

        {linksError && (
          <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {linksError}
          </div>
        )}

        {links.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border bg-muted/20 px-4 py-6 text-center text-xs text-muted-foreground">
            还没有保存的 Query。粘贴 ADO 中已保存的 Query 链接即可关联。
          </p>
        ) : (
          <div className="grid gap-2.5 sm:grid-cols-2">
            {links.map((link) => {
              const autoEnabled = Boolean(link.auto);
              const autoMeta = link.auto && typeof link.auto === 'object' ? link.auto : null;
              const isRunning = runningLinkId === link.id;
              return (
                <article
                  key={link.id}
                  className={cn(
                    'flex flex-col justify-between gap-2 rounded-lg border bg-card p-3.5',
                    selectedLinkId === link.id ? 'border-primary/60' : 'border-border',
                  )}
                >
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">
                        Query
                      </Badge>
                      {autoEnabled && (
                        <Badge
                          variant="outline"
                          className="border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0 text-[10px] text-emerald-700 dark:text-emerald-300"
                        >
                          自动接收
                        </Badge>
                      )}
                      <h3 className="truncate text-sm font-medium text-foreground">{link.name}</h3>
                    </div>
                    {autoMeta?.error ? (
                      <p className="text-xs text-destructive">上次自动执行失败：{autoMeta.error}</p>
                    ) : autoMeta?.polledAt ? (
                      <p className="text-xs text-muted-foreground">
                        上次自动执行：{formatClockTime(autoMeta.polledAt)}
                      </p>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-1.5 border-t border-border/60 pt-2">
                    <a
                      href={link.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
                    >
                      在 ADO 中打开
                      <ExternalLink className="size-3" />
                    </a>
                    <div className="flex flex-wrap items-center gap-1">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-7 gap-1 px-2 text-xs"
                        disabled={Boolean(runningLinkId)}
                        onClick={() => void handleRunQuery(link)}
                      >
                        {isRunning ? <Loader2 className="size-3 animate-spin" /> : <Play className="size-3" />}
                        {isRunning ? '执行中…' : '执行'}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 text-xs"
                        disabled={autoBusyLinkId === link.id}
                        onClick={() => void handleToggleAutoQuery(link)}
                      >
                        {autoEnabled ? '关闭自动' : '开启自动'}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 text-xs"
                        onClick={() =>
                          setQueryDialog({
                            open: true,
                            editing: link,
                            url: link.url,
                            name: link.name,
                            auto: autoEnabled,
                            error: '',
                            busy: false,
                          })
                        }
                      >
                        改名
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="size-7 text-muted-foreground hover:text-destructive"
                        aria-label={`移除 Query ${link.name}`}
                        onClick={() => void handleDeleteQuery(link)}
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}

        {runError && (
          <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {runError}
          </div>
        )}

        {/* Query Result Table */}
        {queryResult && (
          <div className="space-y-2.5 rounded-lg border border-border bg-card p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-foreground">{queryResult.title || 'Query 结果'}</h3>
                <p className="text-xs text-muted-foreground">
                  {queryResult.items.length} 个工单 ·{' '}
                  {queryResult.queryType === 'tree'
                    ? '树形查询'
                    : queryResult.queryType === 'oneHop'
                      ? '关联查询'
                      : '列表查询'}
                  {queryResult.fetchedAt ? ` · ${formatClockTime(queryResult.fetchedAt)}` : ''}
                </p>
              </div>
              {unreceivedQueryIds.length > 0 && (
                <Button
                  type="button"
                  size="sm"
                  className="h-7 text-xs"
                  disabled={receiving}
                  onClick={() => void handleReceiveFromQuery(unreceivedQueryIds.slice(0, 200))}
                >
                  {receiving ? '接收中…' : `接收全部未接收 (${unreceivedQueryIds.length})`}
                </Button>
              )}
            </div>

            {queryResult.truncated && (
              <p className="text-xs text-amber-700 dark:text-amber-300">
                结果达到读取上限（1000 条），请缩小 Query 范围。
              </p>
            )}

            {queryRows.length === 0 ? (
              <p className="py-4 text-center text-xs text-muted-foreground">没有匹配的查询结果。</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-border text-muted-foreground">
                      {activeColumns.map((col) => (
                        <th key={col.referenceName} className="px-2.5 py-2 font-medium">
                          {col.name}
                        </th>
                      ))}
                      <th className="px-2.5 py-2 text-right font-medium">操作</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/60">
                    {queryRows.map(({ item, depth }) => {
                      const existing = receivedById.get(String(item.id));
                      const fallbacks: Record<string, string> = {
                        'System.Id': String(item.id),
                        'System.Title': item.title ?? '',
                        'System.WorkItemType': item.type ?? '',
                        'System.State': item.state ?? '',
                        'System.AssignedTo': item.assignedTo ?? '',
                      };
                      return (
                        <tr key={String(item.id)} className="hover:bg-muted/30">
                          {activeColumns.map((col) => {
                            const val = item.values?.[col.referenceName] ?? fallbacks[col.referenceName] ?? '';
                            if (col.referenceName === 'System.Id') {
                              return (
                                <td key={col.referenceName} className="whitespace-nowrap px-2.5 py-2 font-mono">
                                  <a
                                    href={item.url}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="text-primary hover:underline"
                                  >
                                    #{item.id}
                                  </a>
                                </td>
                              );
                            }
                            if (col.referenceName === 'System.Title') {
                              return (
                                <td key={col.referenceName} className="px-2.5 py-2">
                                  <span style={{ paddingLeft: `${depth * 14}px` }} className="inline-flex items-center">
                                    {depth > 0 ? '↳ ' : ''}
                                    <a
                                      href={item.url}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="text-foreground hover:text-primary hover:underline"
                                    >
                                      {val || `#${item.id}`}
                                    </a>
                                  </span>
                                </td>
                              );
                            }
                            return (
                              <td key={col.referenceName} className="whitespace-nowrap px-2.5 py-2 text-muted-foreground">
                                {val || '—'}
                              </td>
                            );
                          })}
                          <td className="whitespace-nowrap px-2.5 py-2 text-right">
                            {!existing ? (
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                className="h-6 px-2 text-[11px]"
                                disabled={receiving}
                                onClick={() => void handleReceiveFromQuery([Number(item.id)])}
                              >
                                接收
                              </Button>
                            ) : (
                              <div className="inline-flex items-center gap-1.5">
                                <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
                                  {INTAKE_STATUS_LABELS[existing.status] ?? existing.status}
                                </Badge>
                                {DECIDED_STATUSES.has(existing.status) && (
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    className="h-6 px-2 text-[11px]"
                                    disabled={receiving}
                                    onClick={() => void handleReceiveFromQuery([Number(item.id)])}
                                  >
                                    重新接收
                                  </Button>
                                )}
                              </div>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </section>

      {/* Add Work Item Dialog */}
      <Dialog open={addItemOpen} onOpenChange={setAddItemOpen}>
        <DialogContent className="max-w-md space-y-4 p-5">
          <DialogTitle className="not-sr-only text-base font-semibold text-foreground">
            添加 Work Item
          </DialogTitle>
          <form onSubmit={(event) => void handleAddItemSubmit(event)} className="space-y-3">
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-foreground" htmlFor="ado-item-url">
                工单链接 / 编号
              </label>
              <Input
                id="ado-item-url"
                value={addItemInput}
                onChange={(event) => setAddItemInput(event.target.value)}
                placeholder="https://dev.azure.com/org/proj/_workitems/edit/12345 或编号"
                required
              />
            </div>
            {scopes.length > 0 && (
              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-foreground" htmlFor="ado-item-scope">
                  编号所属组织 / 项目
                </label>
                <select
                  id="ado-item-scope"
                  value={addItemScope}
                  onChange={(event) => setAddItemScope(event.target.value)}
                  className="w-full rounded-md border border-input bg-background px-3 py-2 text-xs text-foreground"
                >
                  <option value="">完整链接不需要选择</option>
                  {scopes.map((scope) => (
                    <option key={scope.url} value={scope.url}>
                      {scope.label}
                    </option>
                  ))}
                </select>
              </div>
            )}
            {addItemError && <p className="text-xs text-destructive">{addItemError}</p>}
            <div className="flex justify-end gap-2 pt-1">
              <Button type="button" variant="outline" size="sm" onClick={() => setAddItemOpen(false)}>
                取消
              </Button>
              <Button type="submit" size="sm" disabled={addItemBusy}>
                {addItemBusy && <Loader2 className="mr-1.5 size-3.5 animate-spin" />}
                添加并接收
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Add / Rename Query Dialog */}
      <Dialog
        open={queryDialog.open}
        onOpenChange={(open) => setQueryDialog((prev) => ({ ...prev, open }))}
      >
        <DialogContent className="max-w-md space-y-4 p-5">
          <DialogTitle className="not-sr-only text-base font-semibold text-foreground">
            {queryDialog.editing ? '修改 Query 名称' : '添加 ADO Query'}
          </DialogTitle>
          <form onSubmit={(event) => void handleQueryDialogSubmit(event)} className="space-y-3">
            {!queryDialog.editing && (
              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-foreground" htmlFor="ado-query-url">
                  Query 链接
                </label>
                <Input
                  id="ado-query-url"
                  value={queryDialog.url}
                  onChange={(event) => setQueryDialog((prev) => ({ ...prev, url: event.target.value }))}
                  placeholder="https://dev.azure.com/org/proj/_queries/query/<uuid>"
                  required
                />
              </div>
            )}
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-foreground" htmlFor="ado-query-name">
                名称
              </label>
              <Input
                id="ado-query-name"
                value={queryDialog.name}
                onChange={(event) => setQueryDialog((prev) => ({ ...prev, name: event.target.value }))}
                placeholder="例如：活跃 Bug 列表"
                required={Boolean(queryDialog.editing)}
              />
            </div>
            {!queryDialog.editing && (
              <label className="flex items-center gap-2 text-xs text-foreground">
                <input
                  type="checkbox"
                  checked={queryDialog.auto}
                  onChange={(event) => setQueryDialog((prev) => ({ ...prev, auto: event.target.checked }))}
                />
                开启自动接收（每 5 分钟执行并接收查到的工单）
              </label>
            )}
            {queryDialog.error && <p className="text-xs text-destructive">{queryDialog.error}</p>}
            <div className="flex justify-end gap-2 pt-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setQueryDialog((prev) => ({ ...prev, open: false }))}
              >
                取消
              </Button>
              <Button type="submit" size="sm" disabled={queryDialog.busy}>
                {queryDialog.busy && <Loader2 className="mr-1.5 size-3.5 animate-spin" />}
                {queryDialog.editing ? '保存名称' : '保存并执行'}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Start Work Item Session Dialog */}
      <Dialog
        open={startDialog.open}
        onOpenChange={(open) => setStartDialog((prev) => ({ ...prev, open }))}
      >
        <DialogContent className="max-w-lg space-y-4 p-5">
          <DialogTitle className="not-sr-only text-base font-semibold text-foreground">
            为 Work Item #{startDialog.item?.id} 启动会话
          </DialogTitle>
          <form onSubmit={(event) => void handleStartSubmit(event)} className="space-y-3">
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-foreground" htmlFor="ado-start-workspace">
                工作区
              </label>
              <select
                id="ado-start-workspace"
                value={startDialog.workspace}
                onChange={(event) => setStartDialog((prev) => ({ ...prev, workspace: event.target.value }))}
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-xs text-foreground"
              >
                {startChoices.map((choice) => (
                  <option key={choice.value} value={choice.value}>
                    {choice.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-foreground" htmlFor="ado-start-provider">
                Agent
              </label>
              <select
                id="ado-start-provider"
                value={startDialog.provider}
                onChange={(event) => setStartDialog((prev) => ({ ...prev, provider: event.target.value }))}
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-xs text-foreground"
              >
                {Object.entries(AGENT_LABELS).map(([id, label]) => (
                  <option key={id} value={id}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-foreground" htmlFor="ado-start-goal">
                目标（可选）
              </label>
              <Input
                id="ado-start-goal"
                value={startDialog.goal}
                onChange={(event) => setStartDialog((prev) => ({ ...prev, goal: event.target.value }))}
                placeholder="给 agent 的任务目标"
              />
            </div>
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-foreground" htmlFor="ado-start-acceptance">
                验收标准（每行一条，最多 5 条）
              </label>
              <textarea
                id="ado-start-acceptance"
                rows={3}
                value={startDialog.acceptance}
                onChange={(event) => setStartDialog((prev) => ({ ...prev, acceptance: event.target.value }))}
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-xs text-foreground"
              />
            </div>
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-foreground" htmlFor="ado-start-note">
                补充说明（可选）
              </label>
              <textarea
                id="ado-start-note"
                rows={2}
                value={startDialog.note}
                onChange={(event) => setStartDialog((prev) => ({ ...prev, note: event.target.value }))}
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-xs text-foreground"
              />
            </div>
            {startDialog.error && <p className="text-xs text-destructive">{startDialog.error}</p>}
            <div className="flex justify-end gap-2 pt-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setStartDialog((prev) => ({ ...prev, open: false }))}
              >
                取消
              </Button>
              <Button type="submit" size="sm" disabled={startDialog.busy}>
                {startDialog.busy && <Loader2 className="mr-1.5 size-3.5 animate-spin" />}
                开工
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Decision Dialog */}
      <Dialog
        open={decisionDialog.open}
        onOpenChange={(open) => setDecisionDialog((prev) => ({ ...prev, open }))}
      >
        <DialogContent className="max-w-md space-y-4 p-5">
          <DialogTitle className="not-sr-only text-base font-semibold text-foreground">
            {decisionDialog.kind === 'ask' && `追问 #${decisionDialog.item?.id}`}
            {decisionDialog.kind === 'forward' && `转派 #${decisionDialog.item?.id}`}
            {decisionDialog.kind === 'duplicate' && `标为重复 #${decisionDialog.item?.id}`}
            {decisionDialog.kind === 'reject' && `退回 #${decisionDialog.item?.id}`}
            {decisionDialog.kind === 'ignore' && `忽略 #${decisionDialog.item?.id}`}
            {decisionDialog.kind === 'done' && `标记完成 #${decisionDialog.item?.id}`}
          </DialogTitle>
          <form onSubmit={(event) => void handleDecisionSubmit(event)} className="space-y-3">
            {decisionDialog.kind === 'forward' && (
              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-foreground" htmlFor="ado-forward-target">
                  转给项目
                </label>
                <select
                  id="ado-forward-target"
                  value={decisionDialog.targetProjectId}
                  onChange={(event) =>
                    setDecisionDialog((prev) => ({ ...prev, targetProjectId: event.target.value }))
                  }
                  className="w-full rounded-md border border-input bg-background px-3 py-2 text-xs text-foreground"
                >
                  {otherProjects.map((entry) => (
                    <option key={entry.id} value={entry.id}>
                      {entry.name}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {decisionDialog.kind === 'duplicate' && (
              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-foreground" htmlFor="ado-dup-of">
                  重复的工单编号
                </label>
                <Input
                  id="ado-dup-of"
                  value={decisionDialog.duplicateOf}
                  onChange={(event) =>
                    setDecisionDialog((prev) => ({ ...prev, duplicateOf: event.target.value }))
                  }
                  placeholder="例如：42013"
                  required
                />
              </div>
            )}

            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-foreground" htmlFor="ado-decision-text">
                {decisionDialog.kind === 'ask'
                  ? '问题（将写入 ADO 评论）'
                  : decisionDialog.kind === 'reject'
                    ? '退回理由'
                    : '说明 / 评论'}
              </label>
              <textarea
                id="ado-decision-text"
                rows={3}
                value={decisionDialog.text}
                onChange={(event) => setDecisionDialog((prev) => ({ ...prev, text: event.target.value }))}
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-xs text-foreground"
                required={decisionDialog.kind === 'ask'}
              />
            </div>

            {decisionDialog.kind === 'reject' && (
              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-foreground" htmlFor="ado-reject-assign">
                  指派
                </label>
                <select
                  id="ado-reject-assign"
                  value={decisionDialog.assignTo}
                  onChange={(event) => setDecisionDialog((prev) => ({ ...prev, assignTo: event.target.value }))}
                  className="w-full rounded-md border border-input bg-background px-3 py-2 text-xs text-foreground"
                >
                  <option value="creator">指派回创建者</option>
                  <option value="none">不改指派</option>
                </select>
              </div>
            )}

            {(decisionDialog.kind === 'reject' || decisionDialog.kind === 'ignore') && (
              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-foreground" htmlFor="ado-close-state">
                  ADO 状态
                </label>
                <select
                  id="ado-close-state"
                  value={decisionDialog.closeState}
                  onChange={(event) =>
                    setDecisionDialog((prev) => ({ ...prev, closeState: event.target.value }))
                  }
                  className="w-full rounded-md border border-input bg-background px-3 py-2 text-xs text-foreground"
                >
                  <option value="completed">改成完成（Closed / Done）</option>
                  <option value="removed">改成已移除（Removed）</option>
                  <option value="">不改 ADO 状态</option>
                </select>
              </div>
            )}

            {decisionDialog.error && <p className="text-xs text-destructive">{decisionDialog.error}</p>}
            <div className="flex justify-end gap-2 pt-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setDecisionDialog((prev) => ({ ...prev, open: false }))}
              >
                取消
              </Button>
              <Button type="submit" size="sm" disabled={decisionDialog.busy}>
                {decisionDialog.busy && <Loader2 className="mr-1.5 size-3.5 animate-spin" />}
                确认
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}

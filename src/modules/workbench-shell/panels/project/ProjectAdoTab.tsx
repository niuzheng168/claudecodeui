import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ListTodo, Loader2, Plus, RefreshCw, Search, Settings2 } from 'lucide-react';

import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import { adoScopes } from '@/modules/workbench-shell/model';
import {
  DEFAULT_INTAKE_SETTINGS,
  intakeGroup,
  intakePollDelay,
  itemPullRequests,
  settingsSummary,
} from '@/modules/workbench-shell/panels/project/ado/adoIntake';
import type {
  AdoIntakeItem,
  AdoIntakeSettings,
  AdoLinkEntry,
  IntakeAction,
  IntakeGroup,
} from '@/modules/workbench-shell/panels/project/ado/adoIntake';
import { diagnosisDirectories, startWorkspaces } from '@/modules/workbench-shell/panels/project/ado/adoWorkspaces';
import { AdoDecisionDialog } from '@/modules/workbench-shell/panels/project/ado/AdoDecisionDialogs';
import { AdoDiagnoseDialog } from '@/modules/workbench-shell/panels/project/ado/AdoDiagnoseDialog';
import { AdoExecuteDialog } from '@/modules/workbench-shell/panels/project/ado/AdoExecuteDialog';
import { AdoItemCard } from '@/modules/workbench-shell/panels/project/ado/AdoItemCard';
import { AdoQueries } from '@/modules/workbench-shell/panels/project/ado/AdoQueries';
import { AddItemDialog } from '@/modules/workbench-shell/panels/project/ado/AdoQueryDialogs';
import { AdoStartDialog } from '@/modules/workbench-shell/panels/project/ado/AdoStartDialog';
import { useStartOptionsReader } from '@/modules/workbench-shell/panels/project/ado/useStartOptions';
import { errorMessage, machineNameOf } from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import type { NotifyFn } from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import { knownPullRequests } from '@/modules/workbench-shell/panels/project/projectPullRequests';
import { useKeptState } from '@/modules/workbench-shell/panels/project/projectTabHelpers';
import type {
  WorkbenchMachineSummary,
  WorkbenchProject,
  WorkbenchProjectTab,
} from '@/modules/workbench-shell/store';
import { Button, Input } from '@/shared/ui';
import { cn } from '@/shared/utils';

export type { AdoIntakeItem, AdoLinkEntry } from '@/modules/workbench-shell/panels/project/ado/adoIntake';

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

type StatusFilter = 'all' | IntakeGroup;

const STATUS_FILTER_OPTIONS: ReadonlyArray<{ id: StatusFilter; label: string }> = [
  { id: 'all', label: '全部工单' },
  { id: 'pending', label: '待决定 / 诊断中' },
  { id: 'started', label: '进行中' },
  { id: 'decided', label: '已处理' },
];

const START_TIMEOUT_MS = 200_000;
const EXECUTE_TIMEOUT_MS = 150_000;

/** The dialog open for an item, as it was when the user chose the action: a later read must not reset what is typed. */
type ItemDialog = { action: Exclude<IntakeAction['action'], 'open-session' | 'triage' | 'remove'>; item: AdoIntakeItem };

function matchesSearch(item: AdoIntakeItem, needle: string): boolean {
  if (!needle) return true;
  return [
    item.id, item.title, item.type, item.state, item.areaPath, item.createdBy,
    item.diagnosis?.summary, item.triage?.reason,
  ].join(' ').toLowerCase().includes(needle);
}

/** Puts items the Portal returned in place of the ones shown, new ones first. */
function mergeItems(current: readonly AdoIntakeItem[], items: readonly AdoIntakeItem[]): AdoIntakeItem[] {
  const byId = new Map(items.map((item) => [String(item.id), item]));
  const known = new Set(current.map((item) => String(item.id)));
  return [...items.filter((item) => !known.has(String(item.id))), ...current.map((item) => byId.get(String(item.id)) ?? item)];
}

/**
 * The project page's Work Items tab: the work items the project received from
 * Azure DevOps, triaged and diagnosed for the user to decide on, and the saved
 * queries they come from. Nothing is written to Azure DevOps unless the user
 * decides so in a dialog here.
 */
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
  // Null until read.
  const [items, setItems] = useState<AdoIntakeItem[] | null>(null);
  const [settings, setSettings] = useState<AdoIntakeSettings | null>(null);
  const [itemsError, setItemsError] = useState('');
  const [links, setLinks] = useState<AdoLinkEntry[] | null>(null);
  const [linksLoading, setLinksLoading] = useState(true);
  const [linksError, setLinksError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const [statusFilter, setStatusFilter] = useKeptState<StatusFilter>(`ado-status:${project.id}`, () => 'all');
  const [searchText, setSearchText] = useKeptState(`ado-search:${project.id}`, () => '');
  const [addingItem, setAddingItem] = useState(false);
  const [dialog, setDialog] = useState<ItemDialog | null>(null);
  const readStartOptions = useStartOptionsReader(portalApi, project.id);

  // A late read never replaces a newer one.
  const itemsVersionRef = useRef(0);
  const linksVersionRef = useRef(0);

  const loadItems = useCallback(async () => {
    const version = ++itemsVersionRef.current;
    try {
      const answer = await portalApi.ado.intake(project.id, '/items', { timeoutMs: 20_000 });
      if (version !== itemsVersionRef.current) return;
      setItems(Array.isArray(answer?.items) ? (answer.items as AdoIntakeItem[]) : []);
      setSettings((answer?.settings as AdoIntakeSettings | null) ?? null);
      setItemsError('');
    } catch (err) {
      if (version === itemsVersionRef.current) setItemsError(errorMessage(err, '读取已接收的工单失败'));
    }
  }, [portalApi, project.id]);

  const loadLinks = useCallback(async () => {
    const version = ++linksVersionRef.current;
    setLinksLoading(true);
    try {
      const answer = await portalApi.ado.listLinks(project.id);
      if (version !== linksVersionRef.current) return;
      setLinks(Array.isArray(answer?.links) ? (answer.links as AdoLinkEntry[]) : []);
      setLinksError('');
    } catch (err) {
      if (version === linksVersionRef.current) setLinksError(errorMessage(err, '读取 Query 列表失败'));
    } finally {
      if (version === linksVersionRef.current) setLinksLoading(false);
    }
  }, [portalApi, project.id]);

  useEffect(() => {
    void (async () => {
      await Promise.all([loadItems(), loadLinks()]);
    })();
    const itemsVersion = itemsVersionRef;
    const linksVersion = linksVersionRef;
    return () => {
      itemsVersion.current += 1;
      linksVersion.current += 1;
    };
  }, [loadItems, loadLinks]);

  // While some are being triaged, diagnosed or started, look again shortly.
  const pollDelay = intakePollDelay(items ?? []);
  useEffect(() => {
    if (!pollDelay) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') void loadItems();
    }, pollDelay);
    return () => window.clearInterval(timer);
  }, [loadItems, pollDelay]);

  const count = items?.length ?? links?.length;
  useEffect(() => {
    if (count !== undefined) onCountChange?.(count);
  }, [count, onCountChange]);

  /** Runs the project's automatic queries now and looks again at its items awaiting the user. */
  const checkNow = useCallback(async () => {
    setRefreshing(true);
    setItemsError('');
    try {
      const answer = await portalApi.ado.intake(project.id, '/refresh', { method: 'POST', body: {} });
      itemsVersionRef.current += 1;
      if (Array.isArray(answer?.items)) setItems(answer.items as AdoIntakeItem[]);
      if (answer?.settings) setSettings(answer.settings as AdoIntakeSettings);
      if (typeof answer?.error === 'string' && answer.error) setItemsError(answer.error);
      else onNotify?.('已检查 ADO 工单', 'success');
    } catch (err) {
      setItemsError(errorMessage(err, '检查工单失败'));
    } finally {
      setRefreshing(false);
      // The queries' last runs, which this changed.
      void loadLinks();
    }
  }, [loadLinks, onNotify, portalApi, project.id]);

  const showItems = useCallback(
    (changed: readonly AdoIntakeItem[]) => {
      setItems((prev) => (prev ? mergeItems(prev, changed) : prev));
      void loadItems();
    },
    [loadItems],
  );

  const changeLink = useCallback(
    (id: string, link: AdoLinkEntry | null) => {
      linksVersionRef.current += 1;
      setLinksLoading(false);
      if (!links) {
        void loadLinks();
        return;
      }
      setLinks([...links.filter((entry) => entry.id !== id), ...(link ? [link] : [])]);
    },
    [links, loadLinks],
  );

  /** One decision on one item; the item comes back from the Portal as it now is, or null once removed. Reads the list again either way. */
  const act = useCallback(
    async (item: AdoIntakeItem, action: string, body: Record<string, unknown> = {}, timeoutMs?: number) => {
      const id = String(item.id);
      setBusyIds((prev) => new Set(prev).add(id));
      try {
        const answer = await portalApi.ado.intake(project.id, `/items/${encodeURIComponent(id)}/${action}`, {
          method: 'POST',
          body,
          ...(timeoutMs ? { timeoutMs } : {}),
        });
        const updated = (answer?.item as AdoIntakeItem | null | undefined) ?? null;
        setItems((prev) => prev && (updated ? mergeItems(prev, [updated]) : prev.filter((entry) => String(entry.id) !== id)));
        return updated;
      } finally {
        setBusyIds((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
        void loadItems();
      }
    },
    [loadItems, portalApi, project.id],
  );

  const others = useMemo(() => projects.filter((entry) => entry.id !== project.id), [project.id, projects]);
  const machineName = useCallback((nodeId: string) => machineNameOf(machines, nodeId), [machines]);
  const projectName = useCallback(
    (projectId: string) => projects.find((entry) => entry.id === projectId)?.name,
    [projects],
  );

  const handleAction = async (item: AdoIntakeItem, { action, target }: IntakeAction) => {
    try {
      switch (action) {
        case 'open-session':
          if (target) onOpenSession(target.nodeId, target.sessionId);
          return;
        case 'triage':
          await act(item, 'triage');
          return;
        case 'remove':
          if (window.confirm(`移除 #${item.id}？只删除 Codey 里的记录，不修改 ADO；自动接收的 Query 还查得到它时会再次接收。`)) {
            await act(item, 'remove');
          }
          return;
        case 'diagnose':
          // The triage chose where; diagnosing again, or without that, asks.
          if (!item.diagnosisSession && item.status !== 'diagnose_failed' && item.triage?.directory) {
            await act(item, 'diagnose');
            return;
          }
          if (!item.diagnosisSession && !diagnosisDirectories(project).length) {
            throw new Error('项目还没有目录，请先在设置里添加');
          }
          break;
        case 'start':
          if (!startWorkspaces(project, item, machineName).workspaces.length) {
            throw new Error('项目还没有目录，请先在设置里添加');
          }
          break;
        case 'execute':
          if (!item.diagnosisSession) throw new Error('这个工单还没有诊断会话');
          break;
        case 'forward':
          if (!others.length) throw new Error('没有别的项目可以转');
          break;
        default:
      }
      setDialog({ action, item });
    } catch (err) {
      onNotify?.(errorMessage(err), 'error');
    }
  };

  const scopes = useMemo(() => {
    try {
      return adoScopes([...(links ?? []), ...(items ?? [])]);
    } catch {
      return [];
    }
  }, [items, links]);

  const received = useMemo(() => new Map((items ?? []).map((item) => [String(item.id), item])), [items]);
  const groups = useMemo(() => {
    const byGroup: Record<IntakeGroup, AdoIntakeItem[]> = { pending: [], started: [], decided: [] };
    for (const item of items ?? []) byGroup[intakeGroup(item.status)].push(item);
    return byGroup;
  }, [items]);
  const counts: Record<StatusFilter, number> = {
    all: items?.length ?? 0,
    pending: groups.pending.length,
    started: groups.started.length,
    decided: groups.decided.length,
  };

  const needle = searchText.trim().toLowerCase();
  const visible = (group: IntakeGroup) =>
    statusFilter === 'all' || statusFilter === group ? groups[group].filter((item) => matchesSearch(item, needle)) : [];
  const pending = visible('pending');
  const started = visible('started');
  const decided = visible('decided');
  const shownCount = pending.length + started.length + decided.length;

  const live = knownPullRequests(project.id);
  const effectiveSettings = settings ?? DEFAULT_INTAKE_SETTINGS;
  const card = (item: AdoIntakeItem) => (
    <AdoItemCard
      key={String(item.id)}
      project={project}
      item={item}
      pullRequests={itemPullRequests(item, live)}
      settings={effectiveSettings}
      links={links ?? []}
      busy={busyIds.has(String(item.id))}
      machineName={machineName}
      projectName={projectName}
      onAction={(target, action) => void handleAction(target, action)}
      onOpenSession={onOpenSession}
    />
  );

  const closeDialog = () => setDialog(null);

  return (
    <div className="space-y-6" data-testid="project-ado-tab">
      <section className="space-y-3" aria-label="已接收的工单">
        <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-border bg-card p-3">
          <div className="min-w-0 flex-1 space-y-1">
            <h2 className="text-sm font-semibold text-foreground">已接收的工单</h2>
            <p className="text-xs text-muted-foreground">
              开启自动接收的 Query 每 5 分钟执行一次，查到的工单自动接收；也可以直接添加工单，或从 Query
              结果里手动接收。接收后先分诊选出目录，再在有代码的机器上开会话诊断；你在会话里继续聊，然后在原会话或新会话执行。
            </p>
            {settings && <p className="text-xs text-muted-foreground">诊断：{settingsSummary(settings)}</p>}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {onSelectTab && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-8 gap-1.5 text-xs"
                title="在「设置」里修改"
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
              onClick={() => void checkNow()}
            >
              {refreshing ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
              {refreshing ? '检查中…' : '立即检查'}
            </Button>
            <Button type="button" size="sm" className="h-8 gap-1.5 text-xs" onClick={() => setAddingItem(true)}>
              <Plus className="size-3.5" />
              添加 Work Item
            </Button>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="工单状态筛选">
            {STATUS_FILTER_OPTIONS.map((option) => (
              <button
                key={option.id}
                type="button"
                aria-pressed={statusFilter === option.id}
                onClick={() => setStatusFilter(option.id)}
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors',
                  statusFilter === option.id
                    ? 'border-primary bg-primary/10 text-primary'
                    : 'border-border bg-background text-muted-foreground hover:bg-muted/60 hover:text-foreground',
                )}
              >
                <span>{option.label}</span>
                <span className="font-mono text-[11px] opacity-80">{counts[option.id]}</span>
              </button>
            ))}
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

        {itemsError && (
          <div
            role="alert"
            className="flex items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            <AlertTriangle className="size-4 shrink-0" />
            <span className="flex-1">{itemsError}</span>
            <Button type="button" variant="outline" size="sm" className="h-6 px-2 text-xs" onClick={() => void loadItems()}>
              重试
            </Button>
          </div>
        )}

        {!items ? (
          !itemsError && (
            <div className="flex items-center justify-center gap-2 py-10 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              正在读取已接收的工单…
            </div>
          )
        ) : shownCount === 0 ? (
          <div className="rounded-lg border border-dashed border-border bg-muted/20 px-6 py-8 text-center">
            <ListTodo className="mx-auto size-6 text-muted-foreground/60" />
            <p className="mt-2 text-sm text-foreground">
              {items.length === 0 ? '还没有接收的工单。' : '没有符合筛选条件的工单。'}
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            {statusFilter === 'all' && !needle && pending.length === 0 && (
              <p className="text-xs text-muted-foreground">没有等你决定的工单。</p>
            )}
            {pending.length > 0 && <div className="space-y-2.5">{pending.map(card)}</div>}
            {started.length > 0 && (
              <div className="space-y-2.5">
                <h3 className="text-xs font-semibold text-foreground">进行中 {started.length}</h3>
                {started.map(card)}
              </div>
            )}
            {decided.length > 0 && (
              <details open={statusFilter === 'decided' || Boolean(needle)}>
                <summary className="cursor-pointer text-xs font-semibold text-muted-foreground">已处理 {decided.length}</summary>
                <div className="mt-2.5 space-y-2.5">{decided.map(card)}</div>
              </details>
            )}
          </div>
        )}
      </section>

      <AdoQueries
        project={project}
        portalApi={portalApi}
        links={links}
        loading={linksLoading}
        error={linksError}
        received={received}
        onReload={() => {
          void loadLinks();
          void loadItems();
        }}
        onLinkChange={changeLink}
        onReceived={showItems}
        onCheckNow={() => void checkNow()}
        onNotify={onNotify}
      />

      {addingItem && (
        <AddItemDialog
          scopes={scopes}
          onClose={() => setAddingItem(false)}
          onAdd={async (url) => {
            const answer = await portalApi.ado.intake(project.id, '/items', { method: 'POST', body: { url }, timeoutMs: 90_000 });
            showItems(answer?.item ? [answer.item as AdoIntakeItem] : []);
          }}
        />
      )}

      {dialog?.action === 'start' && (
        <AdoStartDialog
          project={project}
          item={dialog.item}
          machineName={machineName}
          readStartOptions={readStartOptions}
          onClose={closeDialog}
          onStart={async (body) => {
            const updated = await act(dialog.item, 'start', body, START_TIMEOUT_MS);
            const session = updated?.session;
            onNotify?.(
              `#${dialog.item.id} 已开工`,
              'success',
              session ? { label: '打开会话', run: () => onOpenSession(session.nodeId, session.sessionId) } : undefined,
            );
          }}
        />
      )}
      {dialog?.action === 'execute' && dialog.item.diagnosisSession && (
        <AdoExecuteDialog
          item={dialog.item}
          session={dialog.item.diagnosisSession}
          machineName={machineName}
          readStartOptions={readStartOptions}
          onClose={closeDialog}
          onExecute={async (body) => {
            await act(dialog.item, 'execute', body, EXECUTE_TIMEOUT_MS);
            onNotify?.(`#${dialog.item.id} 已在原会话开始执行`, 'success');
          }}
        />
      )}
      {dialog?.action === 'diagnose' && (
        <AdoDiagnoseDialog
          project={project}
          item={dialog.item}
          settings={effectiveSettings}
          machineName={machineName}
          readStartOptions={readStartOptions}
          onClose={closeDialog}
          onDiagnose={async (body) => {
            await act(dialog.item, 'diagnose', body, EXECUTE_TIMEOUT_MS);
          }}
        />
      )}
      {dialog && !['start', 'execute', 'diagnose'].includes(dialog.action) && (
        <AdoDecisionDialog
          kind={dialog.action as Exclude<ItemDialog['action'], 'start' | 'execute' | 'diagnose'>}
          item={dialog.item}
          others={others}
          onClose={closeDialog}
          onDecide={async (body) => {
            await act(dialog.item, dialog.action, body);
          }}
        />
      )}
    </div>
  );
}

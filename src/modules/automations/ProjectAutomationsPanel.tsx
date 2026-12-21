import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  ExternalLink,
  FastForward,
  KeyRound,
  Loader2,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Terminal,
  Trash2,
  Webhook,
} from 'lucide-react';

import {
  AutomationEditorModal,
  RotateWebhookSecretModal,
  WebhookSecretRevealModal,
} from '@/modules/automations/AutomationEditorModal';
import { AutomationRunHistory } from '@/modules/automations/AutomationRunHistory';
import {
  ACTIVE_RUN_STATUSES,
  EXECUTION_MODE_LABELS,
  RUN_STATUS_LABELS,
  computeAutomationsSummary,
  describeTrigger,
  formatDateTime,
  formatRelativeTime,
  machineIdOf,
  machineOnlineOf,
  providerLabel,
} from '@/modules/automations/cronPresets';
import type {
  AutomationRecord,
  AutomationRunStatus,
  ProjectAutomationsPanelProps,
} from '@/modules/automations/types';
import { Badge, Button } from '@/shared/ui';
import { cn } from '@/shared/utils';

type SecretRevealState = {
  automation: AutomationRecord;
  secret: string;
  previousExpiresAt: string | null;
};

function isConflictError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { status?: number; statusCode?: number; code?: string };
  return (
    candidate.status === 409 ||
    candidate.statusCode === 409 ||
    candidate.code === 'AUTOMATION_ALREADY_RUNNING'
  );
}

function statusPillClass(status: AutomationRunStatus): string {
  switch (status) {
    case 'succeeded':
      return 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300';
    case 'failed':
      return 'border-destructive/40 bg-destructive/10 text-destructive';
    case 'running':
    case 'queued':
    case 'precheck_running':
      return 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300';
    case 'skipped_precheck':
    default:
      return 'border-border bg-muted/60 text-muted-foreground';
  }
}

export function ProjectAutomationsPanel({
  project,
  machines,
  portalApi,
  fetchStartOptions,
  onOpenSession,
  onNotify,
  onSummaryChange,
  isNewUi,
}: ProjectAutomationsPanelProps) {
  const api = portalApi.automations;
  const [automations, setAutomations] = useState<AutomationRecord[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set());
  const [expandedRuns, setExpandedRuns] = useState<Set<string>>(() => new Set());
  const [historyRefreshToken, setHistoryRefreshToken] = useState(0);

  const [editorOpen, setEditorOpen] = useState(false);
  const [editing, setEditing] = useState<AutomationRecord | null>(null);
  const [rotating, setRotating] = useState<AutomationRecord | null>(null);
  const [secretReveal, setSecretReveal] = useState<SecretRevealState | null>(null);

  const machineMap = useMemo(() => {
    const map = new Map<string, (typeof machines)[number]>();
    for (const m of machines) {
      const id = machineIdOf(m);
      if (id) map.set(id, m);
    }
    return map;
  }, [machines]);

  const reportSummary = useCallback(
    (list: readonly AutomationRecord[]) => {
      onSummaryChange?.(computeAutomationsSummary(list));
    },
    [onSummaryChange],
  );

  const loadList = useCallback(
    async (silent = false) => {
      if (!silent) {
        setLoading(true);
        setError('');
      }
      try {
        const res = await api.list(project.id);
        const list = Array.isArray(res.automations) ? res.automations : [];
        setAutomations(list);
        reportSummary(list);
        setError('');
      } catch (err) {
        const message = err instanceof Error ? err.message : '读取项目自动化失败';
        setError(message);
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [api, project.id, reportSummary],
  );

  useEffect(() => {
    let active = true;
    void api
      .list(project.id)
      .then((res) => {
        if (!active) return;
        const list = Array.isArray(res.automations) ? res.automations : [];
        setAutomations(list);
        reportSummary(list);
        setError('');
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : '读取项目自动化失败');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [api, project.id, reportSummary]);

  const hasActiveRun = useMemo(
    () =>
      (automations ?? []).some(
        (item) =>
          Boolean(item.activeRunId) ||
          Boolean(item.lastRun && ACTIVE_RUN_STATUSES.includes(item.lastRun.status)),
      ),
    [automations],
  );

  useEffect(() => {
    if (!hasActiveRun) return undefined;
    const timer = window.setInterval(() => {
      void loadList(true);
      setHistoryRefreshToken((n) => n + 1);
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [hasActiveRun, loadList]);

  const setBusy = (id: string, busy: boolean) => {
    setBusyIds((prev) => {
      const next = new Set(prev);
      if (busy) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const handleToggleEnabled = async (item: AutomationRecord) => {
    if (busyIds.has(item.id)) return;
    const previous = item.enabled;
    const nextEnabled = !previous;
    setBusy(item.id, true);
    setAutomations((prev) => {
      const updated = (prev ?? []).map((entry) =>
        entry.id === item.id ? { ...entry, enabled: nextEnabled } : entry,
      );
      reportSummary(updated);
      return updated;
    });

    try {
      const res = await api.update(project.id, item.id, { enabled: nextEnabled });
      if (res?.automation) {
        setAutomations((prev) => {
          const updated = (prev ?? []).map((entry) =>
            entry.id === item.id ? res.automation : entry,
          );
          reportSummary(updated);
          return updated;
        });
      }
      onNotify(nextEnabled ? `已启用「${item.name}」` : `已暂停「${item.name}」`, 'success');
    } catch (err) {
      setAutomations((prev) => {
        const rolled = (prev ?? []).map((entry) =>
          entry.id === item.id ? { ...entry, enabled: previous } : entry,
        );
        reportSummary(rolled);
        return rolled;
      });
      onNotify(
        `更新状态失败：${err instanceof Error ? err.message : '未知错误'}`,
        'error',
      );
    } finally {
      setBusy(item.id, false);
    }
  };

  const handleRunNow = async (item: AutomationRecord, skipPrecheck = false) => {
    if (busyIds.has(item.id)) return;
    setBusy(item.id, true);
    try {
      const res = await api.runNow(project.id, item.id, { skipPrecheck });
      if (res?.run) {
        setAutomations((prev) => {
          const updated = (prev ?? []).map((entry) =>
            entry.id === item.id
              ? { ...entry, lastRun: res.run, activeRunId: res.run.id }
              : entry,
          );
          reportSummary(updated);
          return updated;
        });
        setExpandedRuns((prev) => new Set(prev).add(item.id));
        setHistoryRefreshToken((n) => n + 1);
      }
      onNotify(`已触发「${item.name}」${skipPrecheck ? '（跳过预检）' : ''}`, 'success');
    } catch (err) {
      if (isConflictError(err)) {
        onNotify(`「${item.name}」已有运行正在执行中，请等待当前运行结束`, 'error');
      } else {
        onNotify(
          `立即运行失败：${err instanceof Error ? err.message : '未知错误'}`,
          'error',
        );
      }
    } finally {
      setBusy(item.id, false);
    }
  };

  const handleDelete = async (item: AutomationRecord) => {
    const deleteFn = api.delete ?? api.remove;
    if (!deleteFn) return;
    if (
      typeof window !== 'undefined' &&
      !window.confirm(`删除自动化「${item.name}」及其运行历史？已产生的会话、Worktree 与任务目录不会被删除。`)
    ) {
      return;
    }
    setBusy(item.id, true);
    try {
      await deleteFn(project.id, item.id);
      setAutomations((prev) => {
        const updated = (prev ?? []).filter((entry) => entry.id !== item.id);
        reportSummary(updated);
        return updated;
      });
      setExpandedRuns((prev) => {
        const next = new Set(prev);
        next.delete(item.id);
        return next;
      });
      onNotify(`已删除自动化「${item.name}」`, 'info');
    } catch (err) {
      onNotify(`删除失败：${err instanceof Error ? err.message : '未知错误'}`, 'error');
    } finally {
      setBusy(item.id, false);
    }
  };

  const handleSaved = (record: AutomationRecord, oneTimeWebhookSecret?: string | null) => {
    setAutomations((prev) => {
      const current = prev ?? [];
      const exists = current.some((entry) => entry.id === record.id);
      const updated = exists
        ? current.map((entry) => (entry.id === record.id ? record : entry))
        : [record, ...current];
      reportSummary(updated);
      return updated;
    });
    onNotify(editing ? `已保存「${record.name}」` : `已创建「${record.name}」`, 'success');
    if (oneTimeWebhookSecret) {
      setSecretReveal({
        automation: record,
        secret: oneTimeWebhookSecret,
        previousExpiresAt: null,
      });
    }
  };

  const handleRotated = (
    automation: AutomationRecord,
    secret: string,
    prefix: string | null,
    previousExpiresAt: string | null,
  ) => {
    const updatedRecord: AutomationRecord = {
      ...automation,
      webhookSecretPrefix: prefix ?? automation.webhookSecretPrefix,
    };
    setAutomations((prev) =>
      (prev ?? []).map((entry) => (entry.id === automation.id ? updatedRecord : entry)),
    );
    setSecretReveal({
      automation: updatedRecord,
      secret,
      previousExpiresAt,
    });
  };

  const toggleHistory = (automationId: string) => {
    setExpandedRuns((prev) => {
      const next = new Set(prev);
      if (next.has(automationId)) next.delete(automationId);
      else next.add(automationId);
      return next;
    });
  };

  const copyWebhookUrl = async (item: AutomationRecord) => {
    const url =
      item.webhookUrl ||
      (typeof window !== 'undefined'
        ? `${window.location.origin}/api/v1/automations/${item.id}/webhook`
        : '');
    try {
      await navigator.clipboard.writeText(url);
      onNotify('已复制 Webhook 地址', 'success');
    } catch {
      onNotify('复制失败，请手动复制', 'error');
    }
  };

  return (
    <section
      className={cn(
        'space-y-4',
        isNewUi ? 'px-1 py-2' : 'py-2',
      )}
      aria-label="项目自动化"
    >
      {/* Header Toolbar */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h2 className="text-base font-semibold text-foreground">项目自动化</h2>
          <p className="text-xs text-muted-foreground">
            由 Portal 7×24 调度，在项目机器上按需执行零 Token Shell 预检并自动启动会话。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            size="sm"
            className="h-8 gap-1.5 text-xs"
            onClick={() => {
              setEditing(null);
              setEditorOpen(true);
            }}
          >
            <Plus className="size-3.5" />
            <span>新建自动化</span>
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8 gap-1.5 text-xs"
            disabled={loading}
            onClick={() => void loadList(false)}
          >
            <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />
            <span>{loading ? '刷新中…' : '刷新'}</span>
          </Button>
        </div>
      </div>

      {error && (
        <div
          className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          role="alert"
        >
          {error}
        </div>
      )}

      {loading && automations === null ? (
        <div className="flex items-center gap-2 py-6 text-xs text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          <span>正在读取项目自动化…</span>
        </div>
      ) : !automations?.length ? (
        <div className="rounded-xl border border-dashed border-border/80 bg-muted/15 px-5 py-8 text-center">
          <p className="text-sm font-medium text-foreground">还没有配置项目自动化</p>
          <p className="mt-1 text-xs text-muted-foreground">
            支持定时预设、IANA 时区 Cron、一次性触发、Webhook HMAC 签名触发，以及零 Token Shell 预检。
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {automations.map((item) => {
            const busy = busyIds.has(item.id);
            const machine = machineMap.get(item.targetNodeId);
            const online = machineOnlineOf(machine);
            const machineName = machine?.name || item.targetNodeId;
            const lastRun = item.lastRun ?? null;
            const active =
              Boolean(item.activeRunId) ||
              Boolean(lastRun && ACTIVE_RUN_STATUSES.includes(lastRun.status));
            const runsOpen = expandedRuns.has(item.id);
            const agentSummary = [providerLabel(item.provider), item.model || '', item.effort || '']
              .filter(Boolean)
              .join(' · ');
            const locationText =
              item.executionMode === 'new_task_folder'
                ? project.home
                  ? `~/${project.home}/tasks/codey-auto-*`
                  : '项目主目录任务'
                : item.targetPath || '未指定目录';
            const nextRunLabel =
              item.triggerType === 'webhook'
                ? '等待 Webhook 触发'
                : !item.enabled
                  ? '已暂停'
                  : item.nextRunAt
                    ? `下次：${formatDateTime(item.nextRunAt, item.triggerConfig.timezone || '')}`
                    : '无后续计划';
            const lastRunTime = lastRun?.finishedAt ?? lastRun?.startedAt ?? lastRun?.createdAt ?? item.lastRunAt;

            return (
              <article
                key={item.id}
                className={cn(
                  'rounded-xl border border-border/70 bg-card p-4 transition-colors',
                  isNewUi && 'shadow-xs',
                  !item.enabled && 'opacity-75',
                )}
                data-testid={`automation-card-${item.id}`}
              >
                {/* Card Header */}
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={item.enabled}
                    aria-label={`${item.name} 启用开关`}
                    disabled={busy}
                    onClick={() => void handleToggleEnabled(item)}
                    className={cn(
                      'relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50',
                      item.enabled
                        ? 'border-primary bg-primary'
                        : 'border-border bg-muted',
                    )}
                  >
                    <span
                      className={cn(
                        'pointer-events-none block size-3.5 rounded-full bg-background shadow-sm transition-transform',
                        item.enabled ? 'translate-x-4' : 'translate-x-0.5',
                      )}
                    />
                  </button>

                  <h3 className="text-sm font-semibold text-foreground">{item.name}</h3>

                  <Badge variant="secondary" className="gap-1 text-[11px] font-normal">
                    {item.triggerType === 'webhook' ? (
                      <Webhook className="size-3" />
                    ) : (
                      <Clock className="size-3" />
                    )}
                    <span>{describeTrigger(item)}</span>
                  </Badge>

                  {active && (
                    <Badge
                      variant="outline"
                      className="border-amber-500/40 bg-amber-500/10 text-[11px] text-amber-700 dark:text-amber-300"
                    >
                      运行中
                    </Badge>
                  )}

                  <div className="ml-auto flex flex-wrap items-center gap-1.5">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-7 gap-1 px-2.5 text-xs"
                      disabled={busy || active}
                      onClick={() => void handleRunNow(item, false)}
                    >
                      <Play className="size-3" />
                      <span>立即运行</span>
                    </Button>
                    {item.precheckCommand && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
                        disabled={busy || active}
                        title="跳过 Shell 预检并立即启动 Agent"
                        onClick={() => void handleRunNow(item, true)}
                      >
                        <FastForward className="size-3" />
                        <span>跳过预检</span>
                      </Button>
                    )}
                    {item.triggerType === 'webhook' && (
                      <>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
                          title="复制 Webhook 地址"
                          onClick={() => void copyWebhookUrl(item)}
                        >
                          <Copy className="size-3" />
                          <span>复制地址</span>
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
                          title="轮换 Webhook 签名密钥"
                          onClick={() => setRotating(item)}
                        >
                          <KeyRound className="size-3" />
                          <span>轮换密钥</span>
                        </Button>
                      </>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                      aria-label={`编辑 ${item.name}`}
                      onClick={() => {
                        setEditing(item);
                        setEditorOpen(true);
                      }}
                    >
                      <Pencil className="size-3.5" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2 text-xs text-muted-foreground hover:text-destructive"
                      aria-label={`删除 ${item.name}`}
                      disabled={busy}
                      onClick={() => void handleDelete(item)}
                    >
                      <Trash2 className="size-3.5" />
                    </Button>
                  </div>
                </div>

                {item.description && (
                  <p className="mt-1.5 text-xs text-muted-foreground">{item.description}</p>
                )}

                {/* Meta Row */}
                <div className="mt-2.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <span className="inline-flex items-center gap-1.5 font-medium text-foreground/90">
                    <span
                      className={cn(
                        'inline-block size-2 rounded-full',
                        online === true
                          ? 'bg-emerald-500'
                          : online === false
                            ? 'bg-destructive'
                            : 'bg-muted-foreground/50',
                      )}
                      aria-hidden="true"
                    />
                    <span>{machineName}</span>
                    {online === false && <span className="text-destructive">（离线）</span>}
                  </span>

                  <Badge variant="outline" className="text-[11px] font-normal">
                    {EXECUTION_MODE_LABELS[item.executionMode] ?? item.executionMode}
                  </Badge>

                  <span className="max-w-xs truncate font-mono text-[11px]" title={locationText}>
                    {locationText}
                  </span>

                  <Badge variant="outline" className="text-[11px] font-normal">
                    {agentSummary}
                  </Badge>

                  {item.precheckCommand && (
                    <Badge
                      variant="outline"
                      className="gap-1 text-[11px] font-normal"
                      title={item.precheckCommand}
                    >
                      <Terminal className="size-3" />
                      <span>含预检 {item.precheckTimeoutSeconds ?? 60}s</span>
                    </Badge>
                  )}

                  {item.triggerType === 'webhook' && item.webhookSecretPrefix && (
                    <Badge variant="outline" className="font-mono text-[11px] font-normal">
                      {item.webhookSecretPrefix}…
                    </Badge>
                  )}
                </div>

                {/* Status & Footer Row */}
                <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-border/50 pt-2.5 text-xs">
                  {lastRun ? (
                    <Badge variant="outline" className={cn('text-[11px] font-medium', statusPillClass(lastRun.status))}>
                      {RUN_STATUS_LABELS[lastRun.status] ?? lastRun.status}
                      {lastRunTime ? ` · ${formatRelativeTime(lastRunTime)}` : ''}
                    </Badge>
                  ) : (
                    <span className="text-muted-foreground">尚未运行</span>
                  )}

                  <span className="text-muted-foreground">{nextRunLabel}</span>

                  <div className="ml-auto flex items-center gap-2">
                    {lastRun?.sessionId && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-6 gap-1 px-2 text-xs text-primary hover:text-primary"
                        onClick={() => onOpenSession(lastRun.nodeId || item.targetNodeId, lastRun.sessionId!)}
                      >
                        <span>上次会话</span>
                        <ExternalLink className="size-3" />
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-6 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
                      aria-expanded={runsOpen}
                      onClick={() => toggleHistory(item.id)}
                    >
                      {runsOpen ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                      <span>{runsOpen ? '收起历史' : '运行历史'}</span>
                    </Button>
                  </div>
                </div>

                {runsOpen && (
                  <AutomationRunHistory
                    projectId={project.id}
                    automation={item}
                    api={api}
                    refreshToken={historyRefreshToken}
                    onOpenSession={onOpenSession}
                    onNotify={onNotify}
                    isNewUi={isNewUi}
                  />
                )}
              </article>
            );
          })}
        </div>
      )}

      <AutomationEditorModal
        open={editorOpen}
        onOpenChange={setEditorOpen}
        project={project}
        machines={machines}
        existing={editing}
        api={api}
        fetchStartOptions={fetchStartOptions}
        onSaved={handleSaved}
        onRequestRotateSecret={(record) => {
          setEditorOpen(false);
          setRotating(record);
        }}
        onNotify={onNotify}
      />

      <RotateWebhookSecretModal
        open={Boolean(rotating)}
        onOpenChange={(open) => {
          if (!open) setRotating(null);
        }}
        projectId={project.id}
        automation={rotating}
        api={api}
        onRotated={handleRotated}
      />

      <WebhookSecretRevealModal
        open={Boolean(secretReveal)}
        onOpenChange={(open) => {
          if (!open) setSecretReveal(null);
        }}
        automation={secretReveal?.automation ?? null}
        secret={secretReveal?.secret ?? ''}
        previousExpiresAt={secretReveal?.previousExpiresAt ?? null}
        onNotify={onNotify}
      />
    </section>
  );
}

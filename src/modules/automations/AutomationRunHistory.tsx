import { useCallback, useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, Copy, ExternalLink, Loader2, Terminal } from 'lucide-react';

import {
  RUN_STATUS_LABELS,
  TRIGGER_SOURCE_LABELS,
  formatDateTime,
  formatRelativeTime,
  formatRunDuration,
} from '@/modules/automations/cronPresets';
import type {
  AutomationRecord,
  AutomationRunRecord,
  AutomationRunStatus,
  PortalAutomationsApi,
} from '@/modules/automations/types';
import { Badge, Button } from '@/shared/ui';
import { cn } from '@/shared/utils';

type AutomationRunHistoryProps = {
  projectId: string;
  automation: AutomationRecord;
  api: PortalAutomationsApi;
  refreshToken?: number;
  onOpenSession: (nodeId: string, sessionId: string) => void;
  onNotify: (message: string, tone?: 'info' | 'success' | 'error') => void;
  isNewUi: boolean;
};

function statusBadgeClass(status: AutomationRunStatus): string {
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

export function AutomationRunHistory({
  projectId,
  automation,
  api,
  refreshToken = 0,
  onOpenSession,
  onNotify,
  isNewUi,
}: AutomationRunHistoryProps) {
  const [runs, setRuns] = useState<AutomationRunRecord[] | null>(null);
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [expandedPrecheck, setExpandedPrecheck] = useState<Set<string>>(() => new Set());
  const [detailByRunId, setDetailByRunId] = useState<Record<string, AutomationRunRecord>>({});
  const [loadingDetailIds, setLoadingDetailIds] = useState<Set<string>>(() => new Set());

  const fetchRuns = useCallback(
    async (before?: string) => {
      setLoading(true);
      setError('');
      try {
        const res = await api.listRuns(projectId, automation.id, {
          limit: 20,
          ...(before ? { before } : {}),
        });
        const incoming = Array.isArray(res.runs) ? res.runs : [];
        setRuns((prev) => {
          if (!before || !prev) return incoming;
          const seen = new Set(prev.map((item) => item.id));
          return [...prev, ...incoming.filter((item) => !seen.has(item.id))];
        });
        setNextBefore(res.nextBefore ?? null);
      } catch (err) {
        setError(err instanceof Error ? err.message : '读取运行历史失败');
      } finally {
        setLoading(false);
      }
    },
    [api, automation.id, projectId],
  );

  useEffect(() => {
    let active = true;
    void api
      .listRuns(projectId, automation.id, { limit: 20 })
      .then((res) => {
        if (!active) return;
        setRuns(Array.isArray(res.runs) ? res.runs : []);
        setNextBefore(res.nextBefore ?? null);
        setError('');
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : '读取运行历史失败');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [api, automation.id, projectId, refreshToken]);

  const togglePrecheckOutput = async (run: AutomationRunRecord) => {
    const isOpen = expandedPrecheck.has(run.id);
    setExpandedPrecheck((prev) => {
      const next = new Set(prev);
      if (isOpen) next.delete(run.id);
      else next.add(run.id);
      return next;
    });
    if (isOpen) return;
    const existing = detailByRunId[run.id] ?? run;
    if (existing.precheckOutput !== undefined && existing.precheckOutput !== null) return;
    if (!api.getRun || loadingDetailIds.has(run.id)) return;
    setLoadingDetailIds((prev) => new Set(prev).add(run.id));
    try {
      const res = await api.getRun(projectId, automation.id, run.id);
      if (res?.run) {
        setDetailByRunId((prev) => ({ ...prev, [run.id]: res.run }));
      }
    } catch (err) {
      onNotify(
        `读取预检输出失败：${err instanceof Error ? err.message : '未知错误'}`,
        'error',
      );
    } finally {
      setLoadingDetailIds((prev) => {
        const next = new Set(prev);
        next.delete(run.id);
        return next;
      });
    }
  };

  const handleCopyPath = async (workspacePath: string) => {
    try {
      await navigator.clipboard.writeText(workspacePath);
      onNotify('已复制工作区路径', 'success');
    } catch {
      onNotify('复制失败，请手动复制', 'error');
    }
  };

  return (
    <div
      className={cn(
        'mt-3 border-t border-border/60 pt-3',
        isNewUi ? 'space-y-2' : 'space-y-2.5',
      )}
      data-testid={`automation-runs-${automation.id}`}
    >
      {error && (
        <p className="text-xs text-destructive" role="alert">
          读取运行历史失败：{error}
        </p>
      )}

      {loading && runs === null ? (
        <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
          <Loader2 className="size-3.5 animate-spin" />
          <span>正在读取运行历史…</span>
        </div>
      ) : !runs?.length ? (
        <p className="py-1 text-xs text-muted-foreground">
          还没有运行记录。点击「立即运行」可手动触发一次。
        </p>
      ) : (
        <ul className="space-y-2">
          {runs.map((run) => {
            const detail = detailByRunId[run.id] ?? run;
            const hasPrecheck =
              (run.precheckExitCode !== null && run.precheckExitCode !== undefined) ||
              Boolean(run.precheckTimedOut) ||
              Boolean(run.precheckOutput);
            const precheckOpen = expandedPrecheck.has(run.id);
            const precheckLoading = loadingDetailIds.has(run.id);
            const duration = formatRunDuration(run.startedAt, run.finishedAt);
            const startedAt = run.startedAt ?? run.createdAt;
            const workspacePath = run.taskFolderPath || run.worktreePath || '';

            return (
              <li
                key={run.id}
                className={cn(
                  'rounded-lg border border-border/60 bg-muted/20 px-3 py-2 text-xs',
                  isNewUi && 'bg-background/60',
                )}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="outline" className={cn('text-[11px] font-medium', statusBadgeClass(run.status))}>
                    {RUN_STATUS_LABELS[run.status] ?? run.status}
                  </Badge>
                  <Badge variant="secondary" className="text-[11px] font-normal">
                    {TRIGGER_SOURCE_LABELS[run.triggerSource] ?? run.triggerSource}
                  </Badge>
                  {run.skipPrecheck && (
                    <Badge variant="outline" className="text-[11px] font-normal text-muted-foreground">
                      已跳过预检
                    </Badge>
                  )}
                  {hasPrecheck && (
                    <Badge
                      variant="outline"
                      className={cn(
                        'font-mono text-[11px] font-normal',
                        run.precheckTimedOut || (run.precheckExitCode !== 0 && run.status === 'failed')
                          ? 'border-destructive/40 text-destructive'
                          : 'text-muted-foreground',
                      )}
                    >
                      {run.precheckTimedOut
                        ? '预检超时'
                        : `预检 exit=${run.precheckExitCode ?? '—'}${
                            run.precheckDurationMs ? ` (${formatRunDuration(null, null, run.precheckDurationMs)})` : ''
                          }`}
                    </Badge>
                  )}
                  <span className="text-muted-foreground">
                    {formatDateTime(startedAt)}
                    {startedAt ? `（${formatRelativeTime(startedAt)}）` : ''}
                    {duration ? ` · 耗时 ${duration}` : ''}
                  </span>

                  <div className="ml-auto flex flex-wrap items-center gap-1.5">
                    {hasPrecheck && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-6 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
                        onClick={() => void togglePrecheckOutput(run)}
                      >
                        <Terminal className="size-3" />
                        {precheckOpen ? (
                          <>
                            <ChevronDown className="size-3" />
                            <span>收起预检输出</span>
                          </>
                        ) : (
                          <>
                            <ChevronRight className="size-3" />
                            <span>查看预检输出</span>
                          </>
                        )}
                      </Button>
                    )}
                    {workspacePath && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-6 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
                        title={workspacePath}
                        onClick={() => void handleCopyPath(workspacePath)}
                      >
                        <Copy className="size-3" />
                        <span>复制路径</span>
                      </Button>
                    )}
                    {run.sessionId && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-6 gap-1 px-2 text-xs text-primary hover:text-primary"
                        onClick={() => onOpenSession(run.nodeId || automation.targetNodeId, run.sessionId!)}
                      >
                        <span>打开会话</span>
                        <ExternalLink className="size-3" />
                      </Button>
                    )}
                  </div>
                </div>

                {run.summary && (
                  <p className="mt-1.5 whitespace-pre-wrap break-words text-foreground/90">{run.summary}</p>
                )}
                {run.error && (
                  <p className="mt-1.5 whitespace-pre-wrap break-words text-destructive">{run.error}</p>
                )}

                {precheckOpen && (
                  <div className="mt-2">
                    {precheckLoading ? (
                      <div className="flex items-center gap-1.5 text-muted-foreground">
                        <Loader2 className="size-3 animate-spin" />
                        <span>正在加载完整预检输出…</span>
                      </div>
                    ) : (
                      <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border/60 bg-background px-2.5 py-2 font-mono text-[11px] leading-relaxed text-foreground">
                        {detail.precheckOutput || '（无预检输出）'}
                      </pre>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {nextBefore && (
        <div className="pt-1">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 text-xs"
            disabled={loading}
            onClick={() => void fetchRuns(nextBefore)}
          >
            {loading ? '加载中…' : '加载更多'}
          </Button>
        </div>
      )}
    </div>
  );
}

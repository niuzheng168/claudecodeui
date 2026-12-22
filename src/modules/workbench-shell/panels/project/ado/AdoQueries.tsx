import { useMemo, useRef, useState } from 'react';
import { ExternalLink, Loader2, Play, Plus, RefreshCw, Trash2 } from 'lucide-react';

import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import { adoRows } from '@/modules/workbench-shell/model';
import { INTAKE_STATUS_LABELS, MAX_RECEIVE, isDecided } from '@/modules/workbench-shell/panels/project/ado/adoIntake';
import type {
  AdoIntakeItem,
  AdoLinkEntry,
  AdoQueryColumn,
  AdoRunResult,
} from '@/modules/workbench-shell/panels/project/ado/adoIntake';
import { QueryDialog } from '@/modules/workbench-shell/panels/project/ado/AdoQueryDialogs';
import { errorMessage } from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import type { NotifyFn } from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import { useKeptState } from '@/modules/workbench-shell/panels/project/projectTabHelpers';
import type { WorkbenchProject } from '@/modules/workbench-shell/store';
import { Badge, Button } from '@/shared/ui';
import { cn } from '@/shared/utils';

const DEFAULT_COLUMNS: readonly AdoQueryColumn[] = [
  { referenceName: 'System.Id', name: 'ID' },
  { referenceName: 'System.Title', name: '标题' },
  { referenceName: 'System.WorkItemType', name: '类型' },
  { referenceName: 'System.State', name: '状态' },
  { referenceName: 'System.AssignedTo', name: '负责人' },
];

const QUERY_TYPES: Readonly<Record<string, string>> = Object.freeze({ tree: '树形查询', oneHop: '关联查询' });

export type AdoQueriesProps = {
  project: WorkbenchProject;
  portalApi: PortalApiClient;
  /** Null until read. */
  links: readonly AdoLinkEntry[] | null;
  loading: boolean;
  error: string;
  /** The received items by ID. */
  received: ReadonlyMap<string, AdoIntakeItem>;
  onReload: () => void;
  /** Puts a saved link in the list; null takes it out. */
  onLinkChange: (id: string, link: AdoLinkEntry | null) => void;
  /** Shows received items at once and reads the list again. */
  onReceived: (items: readonly AdoIntakeItem[]) => void;
  /** Runs the automatic queries now. */
  onCheckNow: () => void;
  onNotify?: NotifyFn;
};

/** The saved ADO queries, and the result of the one run last, from which items are received. */
export function AdoQueries({
  project,
  portalApi,
  links,
  loading,
  error,
  received,
  onReload,
  onLinkChange,
  onReceived,
  onCheckNow,
  onNotify,
}: AdoQueriesProps) {
  // The result shown is always that of the selected query: receiving names both.
  const [selected, setSelected] = useKeptState<{ linkId: string; result: AdoRunResult | null }>(
    `ado-query:${project.id}`,
    () => ({ linkId: '', result: null }),
  );
  const [runningId, setRunningId] = useState('');
  const [runError, setRunError] = useState('');
  const [receiving, setReceiving] = useState(false);
  const [receiveNote, setReceiveNote] = useState('');
  const [autoBusyId, setAutoBusyId] = useState('');
  const [dialog, setDialog] = useState<{ existing: AdoLinkEntry | null } | null>(null);
  const sequenceRef = useRef(0);

  const result = selected.result;

  const run = async (link: AdoLinkEntry) => {
    const sequence = ++sequenceRef.current;
    setSelected((prev) => ({ linkId: link.id, result: prev.linkId === link.id ? prev.result : null }));
    setRunningId(link.id);
    setRunError('');
    setReceiveNote('');
    try {
      const answer = (await portalApi.request<AdoRunResult>(
        `/api/workbench/projects/${encodeURIComponent(project.id)}/ado/links/${encodeURIComponent(link.id)}/run`,
        { method: 'POST', body: {}, timeoutMs: 90_000 },
      ));
      if (sequence === sequenceRef.current) {
        setSelected({ linkId: link.id, result: { ...answer, items: Array.isArray(answer?.items) ? answer.items : [] } });
      }
    } catch (err) {
      if (sequence === sequenceRef.current) setRunError(errorMessage(err, '执行 Query 失败'));
    } finally {
      if (sequence === sequenceRef.current) setRunningId('');
    }
  };

  const receive = async (ids: number[]) => {
    if (!selected.linkId || !ids.length || receiving) return;
    setReceiving(true);
    setReceiveNote('');
    let items: AdoIntakeItem[] = [];
    try {
      const answer = await portalApi.ado.intake(project.id, '/receive', {
        method: 'POST',
        body: { linkId: selected.linkId, ids },
        timeoutMs: 90_000,
      });
      items = Array.isArray(answer?.items) ? (answer.items as AdoIntakeItem[]) : [];
      const skipped = Array.isArray(answer?.skipped) ? (answer.skipped as Array<{ id: number; reason: string }>) : [];
      if (items.length) onNotify?.(`已接收 ${items.length} 个工单`, 'success');
      if (skipped.length) {
        const shown = skipped.slice(0, 5).map((entry) => `#${entry.id} ${entry.reason}`);
        setReceiveNote(`${skipped.length} 个没有接收：${shown.join('；')}${skipped.length > 5 ? '…' : ''}`);
      }
    } catch (err) {
      setReceiveNote(errorMessage(err, '接收工单失败'));
    } finally {
      setReceiving(false);
      onReceived(items);
    }
  };

  const save = async (payload: Record<string, unknown>) => {
    const existing = dialog?.existing ?? null;
    const answer = existing
      ? await portalApi.ado.updateLink(project.id, existing.id, payload)
      : await portalApi.ado.createLink(project.id, payload);
    const link = answer.link as AdoLinkEntry;
    onLinkChange(link.id, link);
    if (existing) return;
    void run(link);
    if (link.auto) onCheckNow();
  };

  const toggleAuto = async (link: AdoLinkEntry) => {
    setAutoBusyId(link.id);
    try {
      const answer = await portalApi.ado.updateLink(project.id, link.id, { auto: !link.auto });
      const saved = answer.link as AdoLinkEntry;
      onLinkChange(saved.id, saved);
      if (saved.auto) onCheckNow();
    } catch (err) {
      onNotify?.(errorMessage(err, '更新 Query 失败'), 'error');
    } finally {
      setAutoBusyId('');
    }
  };

  const remove = async (link: AdoLinkEntry) => {
    if (!window.confirm(`移除 Query「${link.name}」？不会删除或修改 ADO 内容，已接收的工单保留。`)) return;
    try {
      await portalApi.ado.deleteLink(project.id, link.id);
      onLinkChange(link.id, null);
      if (selected.linkId === link.id) {
        sequenceRef.current += 1;
        setSelected({ linkId: '', result: null });
        setRunningId('');
        setRunError('');
      }
    } catch (err) {
      onNotify?.(errorMessage(err, '移除 Query 失败'), 'error');
    }
  };

  const unreceived = useMemo(
    () => (result?.items ?? []).filter((item) => !received.has(String(item.id))).map((item) => Number(item.id)),
    [received, result],
  );
  const rows = useMemo(() => adoRows(result), [result]);
  const columns = result?.columns?.length ? result.columns : DEFAULT_COLUMNS;
  const relations = result?.queryType === 'oneHop' ? (result.relations ?? []).filter((edge) => edge.sourceId) : [];

  return (
    <section className="space-y-3" aria-label="ADO Query">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-foreground">Query</h2>
          <p className="text-xs text-muted-foreground">
            保存 ADO 的 Query，通过 main 节点的 Azure 登录执行。开启自动接收后定时执行，查到的未关闭工单自动接收；没开启的可以手动执行，再从结果里挑工单接收。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button type="button" variant="outline" size="sm" className="h-8 gap-1.5 text-xs" onClick={() => setDialog({ existing: null })}>
            <Plus className="size-3.5" />
            添加 Query
          </Button>
          <Button type="button" variant="ghost" size="sm" className="h-8 gap-1.5 text-xs" disabled={loading} onClick={onReload}>
            <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />
            刷新列表
          </Button>
        </div>
      </div>

      {error && (
        <p role="alert" className="text-xs text-destructive">
          {links ? `刷新失败，显示上次保存的 Query：${error}` : error}
        </p>
      )}

      {!links ? (
        <p className="text-xs text-muted-foreground">{loading ? '正在读取 Query…' : '暂无数据'}</p>
      ) : links.length === 0 ? (
        <p className="rounded-lg border border-dashed border-border bg-muted/20 px-4 py-6 text-center text-xs text-muted-foreground">
          还没有 Query。粘贴 ADO 里保存的 Query 链接。
        </p>
      ) : (
        <div className="grid gap-2.5 sm:grid-cols-2">
          {links.map((link) => (
            <article
              key={link.id}
              className={cn(
                'flex flex-col justify-between gap-2 rounded-lg border bg-card p-3.5',
                selected.linkId === link.id ? 'border-primary/60' : 'border-border',
              )}
            >
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  {link.auto && (
                    <Badge
                      variant="outline"
                      className="border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0 text-[10px] text-emerald-700 dark:text-emerald-300"
                    >
                      自动接收
                    </Badge>
                  )}
                  <h3 className="min-w-0 break-words text-sm font-medium text-foreground">{link.name}</h3>
                </div>
                {link.auto
                  && (link.auto.error ? (
                    <p role="alert" className="text-xs text-destructive">
                      上次自动执行失败：{link.auto.error}
                    </p>
                  ) : (
                    <p className="text-xs text-muted-foreground">
                      {link.auto.polledAt
                        ? `自动接收 · ${new Date(link.auto.polledAt).toLocaleString('zh-CN')} 执行`
                        : '自动接收 · 等待首次执行'}
                    </p>
                  ))}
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
                    disabled={Boolean(runningId)}
                    onClick={() => void run(link)}
                  >
                    {runningId === link.id ? <Loader2 className="size-3 animate-spin" /> : <Play className="size-3" />}
                    {runningId === link.id ? '执行中…' : '执行'}
                  </Button>
                  {link.auto !== undefined && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2 text-xs"
                      disabled={autoBusyId === link.id}
                      onClick={() => void toggleAuto(link)}
                    >
                      {link.auto ? '关闭自动接收' : '开启自动接收'}
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 text-xs"
                    onClick={() => setDialog({ existing: link })}
                  >
                    改名
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-7 text-muted-foreground hover:text-destructive"
                    aria-label={`移除 Query ${link.name}`}
                    title="移除"
                    onClick={() => void remove(link)}
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                </div>
              </div>
            </article>
          ))}
        </div>
      )}

      {runError && (
        <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {result ? `刷新失败，以下仍是上次读取的结果：${runError}` : runError}
        </p>
      )}

      {result && (
        <div className="space-y-2.5 rounded-lg border border-border bg-card p-3.5" data-testid="ado-query-result">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-foreground">{result.title || 'Query 结果'}</h3>
              <p className="text-xs text-muted-foreground">
                {result.items.length} 个工单 · {QUERY_TYPES[result.queryType ?? ''] ?? '列表查询'}
                {result.fetchedAt ? ` · ${new Date(result.fetchedAt).toLocaleString('zh-CN')} 读取` : ''}
              </p>
            </div>
            {unreceived.length > 0 && (
              <Button
                type="button"
                size="sm"
                className="h-7 text-xs"
                disabled={receiving}
                onClick={() => void receive(unreceived.slice(0, MAX_RECEIVE))}
              >
                {receiving
                  ? '接收中…'
                  : unreceived.length > MAX_RECEIVE
                    ? `接收前 ${MAX_RECEIVE} 个未接收的`
                    : `接收全部未接收的（${unreceived.length}）`}
              </Button>
            )}
          </div>

          {result.truncated && (
            <p className="text-xs text-destructive">
              结果达到读取上限（最多 1000 个不同工单），请缩小 Query 范围；这不是完整结果。
            </p>
          )}
          {Boolean(result.missingIds?.length) && (
            <p className="text-xs text-destructive">{result.missingIds?.length} 个工单无法读取，可能已删除或无权限。</p>
          )}
          {receiveNote && (
            <p role="alert" className="text-xs text-destructive">
              {receiveNote}
            </p>
          )}

          {rows.length === 0 ? (
            <p className="py-4 text-center text-xs text-muted-foreground">查询成功，没有匹配的工单。</p>
          ) : (
            <div className="overflow-x-auto" tabIndex={0} role="region" aria-label="Work Items 查询结果">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-border text-muted-foreground">
                    {columns.map((column) => (
                      <th key={column.referenceName} scope="col" className="px-2.5 py-2 font-medium">
                        {column.name}
                      </th>
                    ))}
                    <th scope="col" className="px-2.5 py-2 text-right font-medium">
                      接收
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/60">
                  {rows.map(({ item, depth }) => {
                    const existing = received.get(String(item.id));
                    const known: Record<string, string | undefined> = {
                      'System.Id': String(item.id),
                      'System.Title': item.title,
                      'System.WorkItemType': item.type,
                      'System.State': item.state,
                      'System.AssignedTo': item.assignedTo,
                    };
                    const itemLink = (text: string) => (
                      <a href={item.url} target="_blank" rel="noopener noreferrer" className="text-foreground hover:text-primary hover:underline">
                        {text}
                      </a>
                    );
                    return (
                      <tr key={String(item.id)} className="hover:bg-muted/30">
                        {columns.map(({ referenceName }) => {
                          const value = item.values?.[referenceName] ?? known[referenceName] ?? '';
                          return (
                            <td
                              key={referenceName}
                              className={cn('px-2.5 py-2', referenceName !== 'System.Title' && 'whitespace-nowrap text-muted-foreground')}
                            >
                              {referenceName === 'System.Title' ? (
                                <span style={{ paddingLeft: `${depth * 14}px` }}>
                                  {depth > 0 ? '↳ ' : ''}
                                  {itemLink(value || `#${item.id}`)}
                                </span>
                              ) : referenceName === 'System.Id' ? (
                                itemLink(`#${item.id}`)
                              ) : (
                                value || '—'
                              )}
                            </td>
                          );
                        })}
                        <td className="whitespace-nowrap px-2.5 py-2 text-right">
                          <span className="inline-flex items-center gap-1.5">
                            {existing && (
                              <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
                                {INTAKE_STATUS_LABELS[existing.status] ?? existing.status}
                              </Badge>
                            )}
                            {(!existing || isDecided(existing.status)) && (
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                className="h-6 px-2 text-[11px]"
                                disabled={receiving}
                                onClick={() => void receive([Number(item.id)])}
                              >
                                {existing ? '重新接收' : '接收'}
                              </Button>
                            )}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {relations.length > 0 && (
            <details className="text-xs text-muted-foreground">
              <summary className="cursor-pointer">工单关联关系</summary>
              <ul className="mt-1 space-y-0.5">
                {relations.map((edge) => (
                  <li key={`${edge.sourceId}-${edge.targetId}-${edge.rel}`}>
                    #{edge.sourceId} → #{edge.targetId} · {edge.rel}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}

      {dialog && <QueryDialog existing={dialog.existing} onSave={save} onClose={() => setDialog(null)} />}
    </section>
  );
}

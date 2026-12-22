import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';

import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import {
  MEMORY_KIND_LABELS,
  MEMORY_MODE_LABELS,
  MEMORY_STATE_LABELS,
  memoryMode,
  memorySource,
} from '@/modules/workbench-shell/model';
import type { ProjectMemoryEntry } from '@/modules/workbench-shell/panels/project/MemoryNoteDialog';
import { errorMessage } from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import { Button, Dialog, DialogContent, DialogTitle } from '@/shared/ui';

type MemoryVersion = {
  version: number;
  kind: string;
  state: string;
  mode?: 'manual' | 'auto' | null;
  changedBy: string;
  changedAt: number | string;
  body: string;
};

/** A page of versions, newest first; `revision` keeps the older pages of the same history. */
type Page = { cursor: number; revision?: number };

export type MemoryHistoryDialogProps = {
  projectId: string;
  entry: ProjectMemoryEntry;
  portalApi: PortalApiClient;
  onClose: () => void;
};

/** Every version of one memory entry, a page at a time. */
export function MemoryHistoryDialog({ projectId, entry, portalApi, onClose }: MemoryHistoryDialogProps) {
  const [page, setPage] = useState<Page>({ cursor: 0 });
  const [state, setState] = useState<{
    page: Page | null;
    history: MemoryVersion[];
    nextCursor: number | null;
    revision?: number;
    error: string;
  }>({ page: null, history: [], nextCursor: null, error: '' });
  const loading = state.page !== page;

  useEffect(() => {
    const controller = new AbortController();
    portalApi.projects.data.get(projectId, 'memory', entry.id, { ...page }, controller.signal).then(
      (answer) => {
        if (controller.signal.aborted) return;
        setState({
          page,
          history: Array.isArray(answer?.history) ? (answer.history as MemoryVersion[]) : [],
          nextCursor: typeof answer?.nextCursor === 'number' ? answer.nextCursor : null,
          revision: typeof answer?.revision === 'number' ? answer.revision : undefined,
          error: '',
        });
      },
      (err: unknown) => {
        if (controller.signal.aborted) return;
        setState({ page, history: [], nextCursor: null, error: `没有读到改动历史：${errorMessage(err)}` });
      },
    );
    return () => controller.abort();
  }, [entry.id, page, portalApi, projectId]);

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="flex max-h-[88dvh] w-[calc(100%-2rem)] max-w-xl flex-col gap-3 p-5">
        <DialogTitle className="not-sr-only text-base font-semibold text-foreground">改动历史</DialogTitle>
        <div className="flex items-center gap-2">
          {page.cursor > 0 && (
            <Button type="button" variant="outline" size="sm" className="h-7 text-xs" onClick={() => setPage({ cursor: 0 })}>
              最新版本
            </Button>
          )}
          {!loading && state.nextCursor !== null && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 text-xs"
              onClick={() => setPage({ cursor: state.nextCursor ?? 0, revision: state.revision })}
            >
              较早版本
            </Button>
          )}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {loading ? (
            <p className="flex items-center gap-2 py-6 text-xs text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              正在读取改动历史…
            </p>
          ) : state.error ? (
            <p role="alert" className="text-xs text-destructive">
              {state.error}
            </p>
          ) : (
            <ol className="space-y-3">
              {state.history.map((version) => (
                <li key={version.version} className="space-y-1.5 text-xs">
                  <p className="text-muted-foreground">
                    {[
                      `第 ${version.version} 版`,
                      MEMORY_KIND_LABELS[version.kind] ?? version.kind,
                      (MEMORY_STATE_LABELS as Readonly<Record<string, string>>)[version.state] ?? version.state,
                      MEMORY_MODE_LABELS[memoryMode(version)],
                      version.changedBy === 'user' ? '你' : memorySource(version.changedBy).label,
                      new Date(version.changedAt).toLocaleString('zh-CN'),
                    ].join(' · ')}
                  </p>
                  <p className="whitespace-pre-wrap break-words rounded-md bg-muted/40 p-3 text-foreground">{version.body}</p>
                </li>
              ))}
            </ol>
          )}
        </div>
        <div className="flex justify-end">
          <Button type="button" variant="outline" size="sm" onClick={onClose}>
            关闭
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

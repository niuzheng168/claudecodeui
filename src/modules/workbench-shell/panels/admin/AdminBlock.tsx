import type { ReactNode } from 'react';
import { RefreshCw } from 'lucide-react';

import type { AdminResource } from '@/modules/workbench-shell/panels/admin/useAdminResource';
import { Button } from '@/shared/ui';
import { cn } from '@/shared/utils';

type AdminBlockProps = {
  title: string;
  /** What is being read, in the line shown before the first answer. */
  subject: string;
  resource: Pick<AdminResource<unknown>, 'data' | 'loading' | 'error' | 'reload'>;
  actions?: ReactNode;
  children?: ReactNode;
  testId: string;
};

/** Used by the blocks of AdminPanel: title, 刷新, and what became of reading the block's data. */
export function AdminBlock({ title, subject, resource, actions, children, testId }: AdminBlockProps) {
  const { data, loading, error, reload } = resource;
  return (
    <section className="rounded-xl border border-border bg-card p-5 shadow-sm" aria-label={title} data-testid={testId}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-semibold text-foreground">{title}</h2>
        <div className="flex flex-wrap items-center gap-2">
          {actions}
          <Button type="button" variant="outline" size="sm" disabled={loading} onClick={reload}>
            <RefreshCw className={cn('mr-1.5 size-3.5', loading && 'animate-spin')} aria-hidden="true" />
            {loading ? '正在读取…' : '刷新'}
          </Button>
        </div>
      </div>
      {error && (
        <p className="mt-3 text-xs text-destructive" role="alert">
          {data === null ? `读取失败：${error}` : `刷新失败，显示的是上次读到的：${error}`}
        </p>
      )}
      {data === null && !error && <p className="mt-3 text-sm text-muted-foreground">正在读取{subject}…</p>}
      {data !== null && <div className="mt-4 space-y-3">{children}</div>}
    </section>
  );
}

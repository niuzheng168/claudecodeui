import { useCallback, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { Check, Inbox, Send, X } from 'lucide-react';

import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import { useWorkbenchKey } from '@/modules/workbench-shell/store';
import { Button, Dialog, DialogContent, DialogTitle } from '@/shared/ui';

export type CreateProjectDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreate: (input: { name: string; description: string }) => Promise<void>;
};

export function CreateProjectDialog({
  open,
  onOpenChange,
  onCreate,
}: CreateProjectDialogProps) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleClose = useCallback(() => {
    if (submitting) return;
    setError(null);
    onOpenChange(false);
  }, [onOpenChange, submitting]);

  const handleSubmit = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      const trimmedName = name.trim();
      if (!trimmedName) {
        setError('请输入项目名称');
        return;
      }
      setSubmitting(true);
      setError(null);
      try {
        await onCreate({ name: trimmedName, description: description.trim() });
        setName('');
        setDescription('');
        onOpenChange(false);
      } catch (err) {
        setError(err instanceof Error ? err.message : '创建项目失败');
      } finally {
        setSubmitting(false);
      }
    },
    [description, name, onCreate, onOpenChange],
  );

  return (
    <Dialog open={open} onOpenChange={(next) => (!next ? handleClose() : onOpenChange(true))}>
      <DialogContent className="max-w-md">
        <DialogTitle>新建项目</DialogTitle>
        <form onSubmit={(e) => void handleSubmit(e)} className="mt-3 space-y-3">
          <div>
            <label htmlFor="wb-new-project-name" className="mb-1 block text-xs font-medium text-muted-foreground">
              项目名称
            </label>
            <input
              id="wb-new-project-name"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如：Codey Portal"
              className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground outline-none focus:ring-2 focus:ring-ring"
              autoFocus
            />
          </div>
          <div>
            <label htmlFor="wb-new-project-desc" className="mb-1 block text-xs font-medium text-muted-foreground">
              说明（可选）
            </label>
            <textarea
              id="wb-new-project-desc"
              rows={2}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="用于归组跨机器代码目录、记忆与自动化任务"
              className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground outline-none focus:ring-2 focus:ring-ring"
            />
          </div>
          {error && <p className="text-xs text-destructive">{error}</p>}
          <div className="flex justify-end gap-2 pt-1">
            <Button type="button" variant="ghost" size="sm" onClick={handleClose} disabled={submitting}>
              取消
            </Button>
            <Button type="submit" size="sm" disabled={submitting || !name.trim()}>
              {submitting ? '创建中…' : '创建项目'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export type WorkbenchMessagesViewProps = {
  portalApi: PortalApiClient;
  onDecideMessage: (messageId: string, action: 'approve' | 'reject') => Promise<void>;
  onRefresh: () => Promise<void>;
  onNotify: (message: string, tone?: 'info' | 'success' | 'error') => void;
};

export function WorkbenchMessagesView({
  portalApi,
  onDecideMessage,
  onRefresh,
  onNotify,
}: WorkbenchMessagesViewProps) {
  const inboxById = useWorkbenchKey('inboxMessagesById');
  const [recipient, setRecipient] = useState('');
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);

  const messages = useMemo(() => {
    return Object.values(inboxById).sort((a, b) => {
      const ta = typeof a.createdAt === 'number' ? a.createdAt : Date.parse(String(a.createdAt ?? '')) || 0;
      const tb = typeof b.createdAt === 'number' ? b.createdAt : Date.parse(String(b.createdAt ?? '')) || 0;
      return tb - ta;
    });
  }, [inboxById]);

  const handleSend = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      const to = recipient.trim();
      const body = text.trim();
      if (!to || !body) return;
      setSending(true);
      try {
        await portalApi.messages.send({ to, text: body });
        setText('');
        onNotify('消息已发送', 'success');
        await onRefresh();
      } catch (err) {
        onNotify(err instanceof Error ? err.message : '发送消息失败', 'error');
      } finally {
        setSending(false);
      }
    },
    [onNotify, onRefresh, portalApi, recipient, text],
  );

  return (
    <section className="wb-panel mx-auto flex h-full w-full max-w-4xl flex-col gap-5 overflow-y-auto px-6 py-6" data-testid="workbench-messages-view">
      <header className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <Inbox className="h-5 w-5 text-muted-foreground" aria-hidden />
          <div>
            <h1 className="text-lg font-semibold text-foreground">跨用户消息</h1>
            <p className="text-xs text-muted-foreground">审批待处理协作消息，或直接向其他用户会话发送协作请求</p>
          </div>
        </div>
        <Button type="button" variant="outline" size="sm" onClick={() => void onRefresh()}>
          刷新
        </Button>
      </header>

      <form onSubmit={(e) => void handleSend(e)} className="space-y-3 rounded-lg border border-border bg-card p-4">
        <div className="grid gap-3 sm:grid-cols-3">
          <input
            type="text"
            value={recipient}
            onChange={(e) => setRecipient(e.target.value)}
            placeholder="收件人地址或用户名"
            className="rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground outline-none focus:ring-2 focus:ring-ring"
          />
          <input
            type="text"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="输入要发送的消息内容…"
            className="rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground outline-none focus:ring-2 focus:ring-ring sm:col-span-2"
          />
        </div>
        <div className="flex justify-end">
          <Button type="submit" size="sm" disabled={sending || !recipient.trim() || !text.trim()}>
            <Send className="mr-1.5 h-3.5 w-3.5" aria-hidden />
            {sending ? '发送中…' : '发送消息'}
          </Button>
        </div>
      </form>

      <div className="space-y-2.5">
        {messages.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border px-6 py-10 text-center text-sm text-muted-foreground">
            暂无跨用户消息
          </div>
        ) : (
          messages.map((msg) => {
            const isPending = msg.status === 'pending' || msg.status === 'awaiting_approval';
            return (
              <div
                key={msg.id}
                className="flex flex-col gap-2 rounded-lg border border-border bg-card px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    <span className="font-medium text-foreground">{msg.from || '未知发送者'}</span>
                    {msg.to && <span>→ {msg.to}</span>}
                    {msg.status && (
                      <span className="rounded bg-muted px-1.5 py-0.5 text-[11px]">{msg.status}</span>
                    )}
                  </div>
                  <p className="break-words text-sm text-foreground">{msg.text || ''}</p>
                </div>
                {isPending && (
                  <div className="flex shrink-0 items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="default"
                      onClick={() => void onDecideMessage(msg.id, 'approve')}
                    >
                      <Check className="mr-1 h-3.5 w-3.5" aria-hidden />
                      交给 agent
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => void onDecideMessage(msg.id, 'reject')}
                    >
                      <X className="mr-1 h-3.5 w-3.5" aria-hidden />
                      拒绝
                    </Button>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}
